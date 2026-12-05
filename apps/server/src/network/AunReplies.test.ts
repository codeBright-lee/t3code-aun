import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as AunReplies from "./AunReplies.ts";

const projectId = ProjectId.make("project:aun-reply");
const threadId = ThreadId.make("thread:aun-reply");
const runId = RunId.make("run:aun-reply");

it.effect("waits for the task and sends only its final assistant text", () =>
  Effect.gen(function* () {
    const waiting = yield* Deferred.make<void>();
    const completed = yield* Deferred.make<void>();
    const sent: string[] = [];
    const replies = AunReplies.layer.pipe(
      Layer.provide(
        Layer.mock(Threads.ThreadManagementService)({
          waitForThread: (input) => {
            expect(input).toMatchObject({
              projectId,
              threadId,
              runId,
              untilDelegatedWorkSettled: true,
            });
            return Deferred.succeed(waiting, undefined).pipe(
              Effect.andThen(Deferred.await(completed)),
              Effect.as({
                threadId,
                run: { id: runId, status: "completed" } as OrchestrationV2Run,
                timedOut: false,
              }),
            );
          },
          getProjectThreadRecords: (_input, _fields, filter) => {
            expect(filter).toMatchObject({ messageRoles: ["assistant"], messageRunIds: [runId] });
            return Effect.succeed({
              messages: [
                { role: "assistant", text: "working", streaming: false },
                { role: "assistant", text: "final answer", streaming: false },
              ],
            } as unknown as OrchestrationV2ThreadProjection);
          },
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* AunReplies.AunReplies;
      const fiber = yield* service
        .forward({
          projectId,
          threadId,
          runId,
          reply: async (text) => {
            sent.push(text);
          },
        })
        .pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(waiting), Fiber.join(fiber));
      expect(sent).toEqual([]);
      yield* Deferred.succeed(completed, undefined);
      yield* Fiber.join(fiber);
      expect(sent).toEqual(["final answer"]);
    }).pipe(Effect.provide(replies));
  }),
);

it.effect.each(["failed", "timed-out", "empty"] as const)(
  "returns visible feedback for %s tasks",
  (status) =>
    Effect.gen(function* () {
      const sent: string[] = [];
      const service = yield* AunReplies.AunReplies;
      yield* service.forward({
        projectId,
        threadId,
        runId,
        reply: async (text) => {
          sent.push(text);
        },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(/T3 Code/u);
    }).pipe(
      Effect.provide(
        AunReplies.layer.pipe(
          Layer.provide(
            Layer.mock(Threads.ThreadManagementService)({
              waitForThread: () =>
                Effect.succeed({
                  threadId,
                  run: {
                    id: runId,
                    status: status === "failed" ? "failed" : "completed",
                  } as OrchestrationV2Run,
                  timedOut: status === "timed-out",
                }),
              getProjectThreadRecords: () =>
                Effect.succeed({ messages: [] } as unknown as OrchestrationV2ThreadProjection),
            }),
          ),
        ),
      ),
    ),
);
