// @effect-diagnostics nodeBuiltinImport:off -- The AUN SDK owns filesystem access and cleanup at this adapter boundary.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { AUNClient } from "@agentunion/fastaun";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";

const Aid = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{2,63}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/),
);
const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/));
const Route = {
  to: Aid,
  threadId: Id,
  requestId: Id,
  waitSeconds: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 120 })),
};
export const AunRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("directory") }),
  Schema.Struct({ action: Schema.Literal("profile"), aid: Aid }),
  Schema.Struct({
    action: Schema.Literal("send"),
    ...Route,
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64_000)),
  }),
  Schema.Struct({ action: Schema.Literal("receive"), ...Route }),
]);
export type AunRequest = typeof AunRequest.Type;
export const AunAgentBridgeConfig = Schema.Struct({
  aid: Aid,
  aunPath: Schema.optionalKey(Schema.String),
  encryptionSeed: Schema.optionalKey(Schema.String),
});
type CallerOptions = { aid: string; aunPath: string; encryptionSeed: string };
export function resolveAunAgentBridgeConfig(
  caller: typeof AunAgentBridgeConfig.Type,
  home = NodeOS.homedir(),
): CallerOptions {
  return {
    aid: caller.aid,
    aunPath: caller.aunPath ?? NodePath.join(home, ".evolcore"),
    encryptionSeed: caller.encryptionSeed ?? "evol",
  };
}
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function runAunOperation(
  options: CallerOptions,
  request: AunRequest,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const { AIDStore, AUNClient } = await import("@agentunion/fastaun");
  const rootCaPath = NodePath.join(options.aunPath, "CA/root/root.crt");
  const store = new AIDStore({
    ...options,
    slotId: "t3-agent",
    verifySsl: true,
    ...(NodeFS.existsSync(rootCaPath) ? { rootCaPath } : {}),
  });
  let client: AUNClient | undefined;
  let subscription: { unsubscribe(): void } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finish: (() => void) | undefined;
  const abort = () => finish?.();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const loaded = await store.loadAsync(options.aid);
    if (!loaded.ok) throw new Error(loaded.error.message);
    client = new AUNClient(loaded.data.aid);
    const messages: unknown[] = [];
    const receive = (message: unknown) => {
      if (request.action !== "send" && request.action !== "receive") return;
      if (
        !object(message) ||
        message.from !== request.to ||
        message.encrypted !== true ||
        (message.to !== undefined && message.to !== options.aid) ||
        message.direction === "outbound_sync"
      )
        return;
      const payload = message.payload;
      if (
        !object(payload) ||
        payload.thread_id !== request.threadId ||
        payload.request_id !== request.requestId ||
        payload.role !== "reply" ||
        !["text", "image", "file", "video"].includes(String(payload.type))
      )
        return;
      messages.push(message);
      finish?.();
    };
    subscription = client.on("message.received", receive);
    // Short connections do not receive administrator push replies on the current gateway.
    await client.connect({ auto_reconnect: false, background_sync: true, udp_standby: false });
    signal?.throwIfAborted();
    if (request.action === "directory") {
      const ownership = await client.checkOwnershipConsensus(undefined, true);
      if (ownership.status !== "consensus" || !ownership.owner_aid)
        throw new Error("AUN caller needs confirmed Owner ownership.");
      const bytes = await client.storage.readBytes("/data/directories/v2/contacts.json", {
        owner: ownership.owner_aid,
        bucket: "default",
        noCache: true,
      });
      if (bytes.byteLength > 1_048_576) throw new Error("AUN directory exceeds 1 MiB.");
      return JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
    }
    if (request.action === "profile") {
      const profile = await store.downloadAgentMd(request.aid);
      if (!profile.ok) throw new Error(profile.error.message);
      if (profile.data.verification?.status !== "verified")
        throw new Error("AUN agent profile signature is not verified.");
      return {
        aid: request.aid,
        content: profile.data.content,
        verification: profile.data.verification,
      };
    }
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    // @effect-diagnostics-next-line globalTimers:off -- Bounds the SDK callback wait outside the Effect runtime.
    timer = setTimeout(() => finish?.(), request.waitSeconds * 1000);
    let delivery: unknown;
    if (request.action === "send") {
      delivery = await client.call(
        "message.send",
        {
          to: request.to,
          encrypt: true,
          payload: {
            type: "text",
            text: request.text,
            thread_id: request.threadId,
            request_id: request.requestId,
          },
        },
        signal === undefined ? {} : { signal },
      );
    } else {
      // shortcut: searches the latest 200 peer messages; paginate if older requests need recovery.
      const history = await client.message.history({
        sender_aid: request.to,
        before_seq: Number.MAX_SAFE_INTEGER,
        limit: 200,
      });
      if (object(history) && Array.isArray(history.messages))
        for (const message of history.messages) receive(message);
    }
    if (messages.length === 0) await waiting;
    signal?.throwIfAborted();
    return {
      requestId: request.requestId,
      threadId: request.threadId,
      ...(delivery === undefined ? {} : { delivery }),
      messages,
      timedOut: messages.length === 0,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "AUN operation failed";
    throw new Error(
      `${detail}${"requestId" in request ? ` (requestId: ${request.requestId}; receive this request, do not resend.)` : ""}`,
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    try {
      await client?.close();
    } finally {
      subscription?.unsubscribe();
      store.close();
    }
  }
}

export class AunAgentError extends Schema.TaggedError<AunAgentError>()("AunAgentError", {
  message: Schema.String,
}) {}
export class AunAgent extends Context.Service<
  AunAgent,
  { readonly execute: (request: AunRequest) => Effect.Effect<unknown, AunAgentError> }
>()("t3/network/AunAgent") {}
export const layer = Layer.effect(
  AunAgent,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const lock = yield* Semaphore.make(1);
    return AunAgent.of({
      execute: Effect.fn("AunAgent.execute")(function* (request) {
        return yield* Effect.tryPromise({
          try: () => NodeFSP.readFile(NodePath.join(config.baseDir, "agent-bridge.json"), "utf8"),
          catch: (error) =>
            new AunAgentError({
              message: `Could not read agent-bridge.json: ${error instanceof Error ? error.message : "read failed"}`,
            }),
        }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(AunAgentBridgeConfig))),
          Effect.flatMap((caller) =>
            Effect.tryPromise({
              try: (signal) =>
                runAunOperation(resolveAunAgentBridgeConfig(caller), request, signal),
              catch: (error) =>
                new AunAgentError({
                  message: error instanceof Error ? error.message : "AUN operation failed",
                }),
            }),
          ),
          Effect.mapError(
            (error) =>
              new AunAgentError({
                message:
                  error instanceof Error
                    ? error.message
                    : "Configure agent-bridge.json with a dedicated AUN caller identity.",
              }),
          ),
        );
      }, lock.withPermits(1)),
    });
  }),
);
