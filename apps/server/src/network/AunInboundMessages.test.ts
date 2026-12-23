import { expect, it, vi } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type { AunTextMessage } from "@t3tools/network-aun/server";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AunInboundMessages from "./AunInboundMessages.ts";
import * as AunReplies from "./AunReplies.ts";

const projectId = ProjectId.make("project:aun-inbound");
const threadId = ThreadId.make("thread:aun-inbound");
const runId = RunId.make("run:aun-inbound");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };

function makeHarness(
  options: {
    settings?: Parameters<typeof ServerSettings.layerTest>[0];
    resumed?: boolean;
    launch?: ThreadLaunch.ThreadLaunchService["Service"]["launch"];
  } = {},
) {
  const message: AunTextMessage = {
    peerAid: "agent:peer/a",
    messageId: "message:inbound/1",
    text: "  First line  \nMore details",
    reply: vi.fn(async (_text: string) => {}),
  };
  const launch = vi.fn(
    options.launch ??
      (() =>
        Effect.succeed({
          threadId,
          resumed: options.resumed ?? false,
          projection: {
            runs: [{ id: runId, userMessageId: message.messageId }],
          } as unknown as OrchestrationV2ThreadProjection,
        })),
  );
  const forward = vi.fn(
    (_input: Parameters<AunReplies.AunReplies["Service"]["forward"]>[0]) => Effect.void,
  );
  const layer = AunInboundMessages.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          ensureScratchProject: Effect.succeed({ projectId }),
          namedProjectsRoot: "/test/projects",
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        ProviderRegistryMock.layer(),
        ServerSettings.layerTest(
          options.settings ?? {
            defaultModelSelection: modelSelection,
            defaultRuntimeMode: "approval-required",
          },
        ),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({ launch }),
        Layer.succeed(AunReplies.AunReplies, {
          forward,
          send: (reply, text) =>
            Effect.tryPromise({
              try: () => reply(text),
              catch: (cause) => new AunReplies.AunReplyError({ cause }),
            }),
        }),
      ),
    ),
  );
  return { message, launch, forward, layer };
}

it.effect("replies without launching when no default model is configured", () => {
  const { message, launch, forward, layer } = makeHarness({
    settings: { defaultModelSelection: null },
  });
  return Effect.gen(function* () {
    yield* (yield* AunInboundMessages.AunInboundMessages).handle(message);
    expect(launch).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      "T3 Code 尚未配置可用的默认模型，任务未启动。",
    );
  }).pipe(Effect.provide(layer));
});

it.effect("launches the inbound message once and forwards its accepted run", () => {
  const { message, launch, forward, layer } = makeHarness();
  return Effect.gen(function* () {
    yield* (yield* AunInboundMessages.AunInboundMessages).handle(message);
    expect(launch).toHaveBeenCalledExactlyOnceWith({
      commandId: CommandId.make("aun:inbound:agent%3Apeer%2Fa:message%3Ainbound%2F1"),
      projectId,
      title: "AUN agent:peer/a: First line",
      titleRenamed: true,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: MessageId.make(message.messageId),
        text: `AUN message from ${message.peerAid}:\n\n${message.text}`,
        attachments: [],
      },
      createdBy: "system",
      creationSource: "server",
    });
    expect(forward).toHaveBeenCalledExactlyOnceWith({
      projectId,
      threadId,
      runId,
      reply: message.reply,
    });
  }).pipe(Effect.provide(layer));
});

it.effect("does not forward a duplicate reply when a launch was already accepted", () => {
  const { message, launch, forward, layer } = makeHarness({ resumed: true });
  return Effect.gen(function* () {
    yield* (yield* AunInboundMessages.AunInboundMessages).handle(message);
    expect(launch).toHaveBeenCalledOnce();
    expect(forward).not.toHaveBeenCalled();
    expect(message.reply).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect("reports a failed launch to the sender", () => {
  const { message, forward, layer } = makeHarness({
    launch: () => Effect.die("launch unavailable"),
  });
  return Effect.gen(function* () {
    yield* (yield* AunInboundMessages.AunInboundMessages).handle(message);
    expect(forward).not.toHaveBeenCalled();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      "T3 Code 未能启动任务，请在 T3 Code 中查看。",
    );
  }).pipe(Effect.provide(layer));
});

it.effect("preserves interruption without sending a failure reply", () => {
  const { message, layer } = makeHarness({ launch: () => Effect.interrupt });
  return Effect.gen(function* () {
    const service = yield* AunInboundMessages.AunInboundMessages;
    const exit = yield* Effect.exit(service.handle(message));
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(message.reply).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});
