import { CommandId, DEFAULT_PROVIDER_INTERACTION_MODE, MessageId } from "@t3tools/contracts";
import type { AunTextMessage } from "@t3tools/network-aun/server";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AunReplies from "./AunReplies.ts";

export class AunInboundMessages extends Context.Service<
  AunInboundMessages,
  { readonly handle: (message: AunTextMessage) => Effect.Effect<void> }
>()("t3/network/AunInboundMessages") {}

const make = Effect.gen(function* () {
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const replies = yield* AunReplies.AunReplies;
  const handle = Effect.fn("AunInboundMessages.handle")(
    function* (message: AunTextMessage) {
      const { projectId } = yield* folders.ensureScratchProject;
      const serverSettings = yield* settings.getSettings;
      const project = yield* projects.getById(projectId);
      const projectSettings = resolveProjectSettings(
        serverSettings,
        projectId,
        Option.getOrNull(project),
      ).settings;
      const modelSelection = resolveNewThreadModelSelection({
        defaultSelection: projectSettings.defaultModelSelection,
        fallbackSelection: projectSettings.fallbackModelSelection,
        providers: yield* providers.getProviders,
        settings: projectSettings,
        projectId,
        now: DateTime.toEpochMillis(yield* DateTime.now),
      }).selection;
      if (!modelSelection) {
        yield* Effect.logWarning(
          "AUN inbound message could not start a task without a default model",
          {
            peerAid: message.peerAid,
            messageId: message.messageId,
          },
        );
        yield* replies.send(message.reply, "T3 Code 尚未配置可用的默认模型，任务未启动。");
        return;
      }
      const firstLine = message.text.split(/\r?\n/u, 1)[0]?.trim().slice(0, 100);
      const launched = yield* launches.launch({
        commandId: CommandId.make(
          `aun:inbound:${encodeURIComponent(message.peerAid)}:${encodeURIComponent(message.messageId)}`,
        ),
        projectId,
        title: `AUN ${message.peerAid}: ${firstLine || "message"}`,
        titleRenamed: true,
        modelSelection,
        runtimeMode: projectSettings.defaultRuntimeMode,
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
      if (launched.resumed) return;
      const run = launched.projection.runs.find((run) => run.userMessageId === message.messageId);
      if (!run) return yield* Effect.die(new Error("AUN task has no accepted run"));
      yield* replies.forward({
        projectId,
        threadId: launched.threadId,
        runId: run.id,
        reply: message.reply,
      });
    },
    (effect, message) =>
      effect.pipe(
        Effect.catchTags({
          AunReplyError: (cause) =>
            Effect.logWarning("AUN task reply could not be sent", {
              peerAid: message.peerAid,
              messageId: message.messageId,
              cause,
            }),
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("AUN inbound message task could not start", {
                peerAid: message.peerAid,
                messageId: message.messageId,
                cause,
              }).pipe(
                Effect.andThen(
                  replies.send(message.reply, "T3 Code 未能启动任务，请在 T3 Code 中查看。"),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("AUN task error reply could not be sent", { cause }),
                ),
              ),
        ),
      ),
  );
  return AunInboundMessages.of({ handle });
});

export const layer = Layer.effect(AunInboundMessages, make);
