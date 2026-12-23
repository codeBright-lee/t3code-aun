import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const groupId = ThreadId.make("thread:group");
const members = ["one", "two"].map((name) => ({
  threadId: ThreadId.make(`thread:group:${name}`),
  label: name,
  modelSelection: { instanceId: ProviderInstanceId.make(name), model: "test" },
}));
const adapters = members.map(({ modelSelection }) => ({
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for fan-out planning"),
})) as ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "thread-groups" },
  ProviderAdapterRegistry.layerFromAdapters(adapters),
  { runEffectWorker: false },
);

const createGroup = {
  type: "thread.create",
  commandId: CommandId.make("create-group"),
  threadId: groupId,
  projectId: ProjectId.make("project:groups"),
  title: "Agents",
  modelSelection: members[0]!.modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  groupMembers: members,
  createdBy: "user",
  creationSource: "web",
} as const;

const send = (id: string, targets: ReadonlyArray<ThreadId>) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${id}`),
    threadId: groupId,
    messageId: MessageId.make(`message:${id}`),
    text: id,
    attachments: [],
    groupTargets: targets,
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: "web",
  }) as const;

it.effect("persists group members and independently queues fan-out without a parent run", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(createGroup);
    const command = send("first", [members[0]!.threadId]);
    const first = yield* orchestrator.dispatch(command);
    const replay = yield* orchestrator.dispatch(command);
    assert.equal(replay.sequence, first.sequence);

    yield* orchestrator.dispatch(
      send(
        "second",
        members.map((member) => member.threadId),
      ),
    );
    const group = yield* orchestrator.getThreadProjection(groupId);
    assert.lengthOf(group.runs, 0);
    assert.deepEqual(
      group.messages.map((message) => message.text),
      ["first", "second"],
    );
    assert.deepInclude(group.thread, { groupMembers: members });
    assert.deepInclude(group.messages[0], { groupTargets: [members[0]!.threadId] });
    const one = yield* orchestrator.getThreadProjection(members[0]!.threadId);
    const two = yield* orchestrator.getThreadProjection(members[1]!.threadId);
    assert.equal(one.thread.lineage.relationshipToParent, "group_member");
    assert.equal(one.thread.lineage.parentThreadId, groupId);
    assert.deepEqual(
      one.messages.map((message) => message.text),
      ["first", "second"],
    );
    assert.lengthOf(one.runs, 2);
    assert.equal(one.runs[1]!.status, "queued");
    assert.lengthOf(two.runs, 1);
    assert.equal(two.runs[0]!.status, "starting");
    assert.deepEqual(
      two.messages.map((message) => message.text),
      ["second"],
    );
    const shell = yield* orchestrator.getThreadShell(groupId);
    assert.deepInclude(shell, { groupMembers: members });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("dispatches the initial group message after creating its members", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const message = send(
      "initial",
      members.map((member) => member.threadId),
    );
    yield* orchestrator.dispatch({
      ...createGroup,
      initialMessage: {
        messageId: message.messageId,
        text: message.text,
        attachments: [],
        groupTargets: message.groupTargets,
        workspaceStrategy: { type: "root" },
      },
    });
    const group = yield* orchestrator.getThreadProjection(groupId);
    assert.lengthOf(group.runs, 0);
    assert.deepEqual(
      group.messages[0]?.groupDeliveries?.map((delivery) => delivery.status),
      ["accepted", "accepted"],
    );
    for (const member of members) {
      assert.lengthOf((yield* orchestrator.getThreadProjection(member.threadId)).runs, 1);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("preserves explicit steering to selected members while ordinary group sends queue", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(createGroup);
    yield* orchestrator.dispatch(
      send(
        "first",
        members.map((member) => member.threadId),
      ),
    );
    const selected = members[0]!.threadId;
    const steer = { ...send("steer", [selected]), deliveryIntent: "steer" as const };
    yield* orchestrator.dispatch(steer);
    yield* orchestrator.dispatch(steer);
    yield* orchestrator.dispatch(send("queued", [selected]));

    const one = yield* orchestrator.getThreadProjection(selected);
    assert.lengthOf(one.runs, 3);
    assert.equal(one.runs[1]?.steerWhenReadyRunId, one.runs[0]?.id);
    assert.equal(one.runs[2]?.status, "queued");
    assert.isUndefined(one.runs[2]?.steerWhenReadyRunId);
    const two = yield* orchestrator.getThreadProjection(members[1]!.threadId);
    assert.deepEqual(
      two.messages.map((message) => message.text),
      ["first"],
    );
    assert.lengthOf(two.runs, 1);
    const group = yield* orchestrator.getThreadProjection(groupId);
    assert.lengthOf(group.runs, 0);
    assert.deepEqual(
      group.messages[1]?.groupDeliveries?.map((delivery) => delivery.status),
      ["accepted"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stops one member independently and stops every member from the group", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* orchestrator.dispatch(createGroup);
    yield* orchestrator.dispatch(
      send(
        "first",
        members.map((member) => member.threadId),
      ),
    );
    yield* orchestrator.dispatch(
      send(
        "second",
        members.map((member) => member.threadId),
      ),
    );
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-one"),
      threadId: members[0]!.threadId,
    });
    assert.equal(
      (yield* orchestrator.getThreadProjection(members[0]!.threadId)).runs[0]?.status,
      "interrupted",
    );
    assert.equal(
      (yield* orchestrator.getThreadProjection(members[1]!.threadId)).runs[0]?.status,
      "starting",
    );
    const stop = {
      type: "thread.stop",
      commandId: CommandId.make("stop-group"),
      threadId: groupId,
    } as const;
    yield* orchestrator.dispatch(stop);
    yield* orchestrator.dispatch(stop);
    for (const member of members) {
      const projection = yield* orchestrator.getThreadProjection(member.threadId);
      assert.equal(projection.runs[0]?.status, "interrupted");
      assert.isTrue(projection.runs[1]?.queueHeld);
    }
    const starts = yield* outbox.listByCommandId(send("first", []).commandId);
    assert.lengthOf(starts, 2);
    assert.isTrue(starts.every((effect) => effect.status === "cancelled"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "cascades group archive, restore and deletion without restoring an already archived member",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch(createGroup);
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-one"),
        threadId: members[0]!.threadId,
      });
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-group"),
        threadId: groupId,
      });
      for (const member of members)
        assert.isNotNull(
          (yield* orchestrator.getThreadProjection(member.threadId)).thread.archivedAt,
        );
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("restore-group"),
        threadId: groupId,
      });
      assert.isNull((yield* orchestrator.getThreadProjection(groupId)).thread.archivedAt);
      assert.isNotNull(
        (yield* orchestrator.getThreadProjection(members[0]!.threadId)).thread.archivedAt,
      );
      assert.isNull(
        (yield* orchestrator.getThreadProjection(members[1]!.threadId)).thread.archivedAt,
      );
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-one"),
        threadId: members[0]!.threadId,
      });
      yield* orchestrator.dispatch(
        send(
          "partial",
          members.map((member) => member.threadId),
        ),
      );
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(groupId)).messages[0]?.groupDeliveries?.map(
          (delivery) => delivery.status,
        ),
        ["failed", "accepted"],
      );
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-group"),
        threadId: groupId,
      });
      assert.isNotNull((yield* orchestrator.getThreadProjection(groupId)).thread.deletedAt);
      for (const member of members)
        assert.isNotNull(
          (yield* orchestrator.getThreadProjection(member.threadId)).thread.deletedAt,
        );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("answers a member's live request while the group queue lock is held", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* orchestrator.dispatch(createGroup);
    yield* orchestrator.dispatch(
      send(
        "first",
        members.map((member) => member.threadId),
      ),
    );
    yield* orchestrator.dispatch(
      send(
        "second",
        members.map((member) => member.threadId),
      ),
    );
    const threadId = members[0]!.threadId;
    const requestId = RuntimeRequestId.make("credits-confirmation");
    const sessionId = ProviderSessionId.make("session:credits");
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:credits:session"),
          type: "provider-session.attached",
          threadId,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: members[0]!.modelSelection.instanceId,
            status: "waiting",
            cwd: "/workspace",
            model: "test",
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        },
        {
          id: EventId.make("event:credits:request"),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: NodeId.make("node:credits"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "live", providerSessionId: sessionId },
            createdAt: now,
            resolvedAt: null,
          },
        },
      ],
    });
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const blocker = yield* executor
      .withLock(
        groupId,
        Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(held);
    const answered = yield* orchestrator
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-credits"),
        threadId,
        requestId,
        decision: "accept",
      })
      .pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    yield* Fiber.join(blocker);
    assert.equal(
      answered.storedEvents.find(({ event }) => event.type === "runtime-request.updated")?.event
        .threadId,
      threadId,
    );
    const one = yield* orchestrator.getThreadProjection(threadId);
    const two = yield* orchestrator.getThreadProjection(members[1]!.threadId);
    assert.equal(one.runtimeRequests[0]?.status, "resolved");
    assert.lengthOf(one.runs, 2);
    assert.lengthOf(two.runs, 2);
    assert.lengthOf((yield* orchestrator.getThreadProjection(groupId)).messages, 2);
    const response = yield* outbox.listByCommandId(CommandId.make("answer-credits"));
    assert.lengthOf(response, 1);
    assert.deepInclude(response[0], {
      threadId,
      request: {
        type: "runtime-request.respond",
        providerSessionId: sessionId,
        requestId,
        decision: "accept",
      },
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("sends to a selected member without waiting for an unselected member's write lock", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    yield* orchestrator.dispatch(createGroup);
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const blocker = yield* executor
      .withLock(
        members[1]!.threadId,
        Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(held);
    yield* orchestrator
      .dispatch(send("selected", [members[0]!.threadId]))
      .pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    yield* Fiber.join(blocker);
    assert.lengthOf((yield* orchestrator.getThreadProjection(members[0]!.threadId)).runs, 1);
    assert.lengthOf((yield* orchestrator.getThreadProjection(members[1]!.threadId)).runs, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects foreign or duplicate targets before any member receives a message", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(createGroup);
    for (const targets of [
      [],
      [members[0]!.threadId, ThreadId.make("thread:foreign")],
      [members[0]!.threadId, members[0]!.threadId],
    ]) {
      yield* Effect.flip(orchestrator.dispatch(send(`invalid:${targets.join(",")}`, targets)));
    }
    assert.lengthOf((yield* orchestrator.getThreadProjection(groupId)).messages, 0);
    for (const member of members) {
      assert.lengthOf((yield* orchestrator.getThreadProjection(member.threadId)).messages, 0);
    }
  }).pipe(Effect.provide(layerTest)),
);
