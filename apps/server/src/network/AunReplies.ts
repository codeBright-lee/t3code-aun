import { type ProjectId, type RunId, type ThreadId } from "@t3tools/contracts";
import type { AunTextMessage } from "@t3tools/network-aun/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";

export class AunReplyError extends Schema.TaggedError<AunReplyError>()("AunReplyError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "AUN task reply could not be sent.";
  }
}

export class AunReplies extends Context.Service<
  AunReplies,
  {
    readonly send: (
      reply: AunTextMessage["reply"],
      text: string,
    ) => Effect.Effect<void, AunReplyError>;
    readonly forward: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly reply: AunTextMessage["reply"];
    }) => Effect.Effect<void, AunReplyError>;
  }
>()("t3/network/AunReplies") {}

const make = Effect.gen(function* () {
  const threads = yield* Threads.ThreadManagementService;
  const send = Effect.fn("AunReplies.send")((reply: AunTextMessage["reply"], text: string) =>
    Effect.tryPromise({ try: () => reply(text), catch: (cause) => new AunReplyError({ cause }) }),
  );
  return AunReplies.of({
    send,
    forward: Effect.fn("AunReplies.forward")(function* (input) {
      // shortcut: reply waits live in this process; use durable delivery if replies must survive server restarts.
      const text = yield* Effect.gen(function* () {
        const result = yield* threads.waitForThread({
          projectId: input.projectId,
          threadId: input.threadId,
          runId: input.runId,
          timeoutMs: 24 * 60 * 60 * 1000,
          untilDelegatedWorkSettled: true,
        });
        if (result.timedOut)
          return "T3 Code 任务仍未结束，已超过回复等待时间，请在 T3 Code 中查看。";
        const run = result.resultRun ?? result.run;
        if (run?.status !== "completed")
          return "T3 Code 任务未正常完成，请在 T3 Code 中查看任务状态。";
        const { messages } = yield* threads.getProjectThreadRecords(input, ["messages"], {
          messageRoles: ["assistant"],
          messageRunIds: [run.id],
        });
        return (
          messages.filter((message) => !message.streaming && message.text.trim()).at(-1)?.text ??
          "T3 Code 任务已完成，但没有可发送的文本回复，请在 T3 Code 中查看。"
        );
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("AUN task result could not be read", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as("T3 Code 无法读取任务结果，请在 T3 Code 中查看。")),
        ),
      );
      yield* send(input.reply, text);
    }),
  });
});

export const layer = Layer.effect(AunReplies, make);
