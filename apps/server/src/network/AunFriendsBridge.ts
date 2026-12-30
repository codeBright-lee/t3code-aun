// @effect-diagnostics nodeBuiltinImport:off -- 此适配器只启动桌面安装时登记的固定 CLI，不接受手机提供的程序或参数。
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import {
  AunFriendRequest,
  isAunFriendHistory,
  type AunFriendCommand,
  type AunFriendResponse,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export const DesktopFriendBridgeConfig = Schema.Struct({
  node: Schema.String,
  entry: Schema.String,
  installRoot: Schema.String,
  state: Schema.String,
  home: Schema.String,
  local: Schema.String,
});
type Config = typeof DesktopFriendBridgeConfig.Type;
const Request = Schema.Struct({
  id: Schema.String,
  peer: Schema.String,
  state: Schema.String,
  revision: Schema.optionalKey(Schema.String),
  introduction: Schema.optionalKey(Schema.String),
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
});
const Listing = Schema.Struct({
  agents: Schema.Array(
    Schema.Struct({
      aid: Schema.String,
      label: Schema.optionalKey(Schema.String),
      ownerAid: Schema.optionalKey(Schema.String),
      canApprove: Schema.Boolean,
      error: Schema.optionalKey(Schema.String),
      requests: Schema.Array(Request),
    }),
  ),
});
const Reply = Schema.Struct({
  protocolVersion: Schema.Literal(1),
  ok: Schema.Literal(true),
  data: Schema.Unknown,
});

const decodeReply = Schema.decodeUnknownSync(Reply);
const decodeListing = Schema.decodeUnknownSync(Listing);
const decodeRequest = Schema.decodeUnknownSync(AunFriendRequest);
const decodeDecision = Schema.decodeUnknownSync(
  Schema.Struct({ state: Schema.Literals(["approved", "rejected", "processing"]) }),
);

export async function runDesktopFriendOperation(
  config: Config | undefined,
  command: AunFriendCommand,
  now: number,
  signal?: AbortSignal,
): Promise<AunFriendResponse> {
  if (!config || Object.values(config).some((value) => !NodePath.isAbsolute(value)))
    throw new Error("桌面好友接口尚未配置");
  const { type, v, id } = command;
  const operation = command.kind === "sync" ? "friends-status" : "friends-mobile-decide";
  const input =
    command.kind === "sync"
      ? {}
      : {
          aid: command.aid,
          requestId: command.requestId,
          ownerAid: command.ownerAid,
          peerAid: command.peerAid,
          revision: command.revision,
          decision: command.decision,
        };
  const data = await new Promise<unknown>((resolve, reject) => {
    const child = NodeChildProcess.spawn(config.node, [config.entry, "desktop", operation], {
      cwd: config.installRoot,
      shell: false,
      windowsHide: true,
      signal,
      env: {
        ...process.env,
        USERPROFILE: config.home,
        LOCALAPPDATA: config.local,
        AGENT_BRIDGE_STATE_DIR: config.state,
      },
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 30000,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) {
        child.kill();
        reject(new Error("桌面好友响应超过限制"));
      } else chunks.push(chunk);
    });
    child.stderr.resume();
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.once("close", (code) => {
      try {
        if (code !== 0) throw new Error("桌面好友操作尚未确认");
        resolve(decodeReply(JSON.parse(Buffer.concat(chunks).toString("utf8"))).data);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
  if (command.kind === "decide") {
    const result = decodeDecision(data);
    return { type, v, id, kind: "result", state: result.state };
  }
  const listing = decodeListing(data);
  const records = listing.agents.flatMap((agent) =>
    !agent.error && agent.canApprove && agent.ownerAid
      ? agent.requests
          .filter(
            (request) =>
              request.state === "processing" ||
              (request.state === "pending" &&
                (request.expiresAt > now || command.includeHistory)) ||
              (command.includeHistory &&
                ["approved", "rejected", "expired", "invalidated"].includes(request.state)),
          )
          .map((request) =>
            decodeRequest({
              state:
                request.state === "pending" && request.expiresAt <= now ? "expired" : request.state,
              aid: agent.aid,
              label: (agent.label ?? agent.aid).slice(0, 256),
              ownerAid: agent.ownerAid,
              requestId: request.id,
              peerAid: request.peer,
              revision: request.revision ?? "legacy",
              introduction: (request.introduction ?? "").slice(0, 4096),
              createdAt: request.createdAt,
              expiresAt: request.expiresAt,
            }),
          )
      : [],
  );
  const requests = records.filter((request) => !isAunFriendHistory(request));
  if (requests.length > 256) throw new Error("桌面待处理好友申请超过手机显示上限");
  const response = { type, v, id, kind: "snapshot" as const, requests };
  const bytes = Buffer.byteLength(JSON.stringify(response));
  if (bytes > 120000) throw new Error("桌面好友列表超过共享消息上限，请在桌面处理部分申请后再同步");
  if (!command.includeHistory) return response;
  const history = records.filter(isAunFriendHistory).sort((a, b) => b.createdAt - a.createdAt);
  // Keep the full pending list; older history yields when the shared message reaches its limit.
  let available = 120000 - bytes - Buffer.byteLength(',"history":[]');
  if (available < 0) return response;
  let limit = 0;
  for (const request of history.slice(0, 256)) {
    available -= Buffer.byteLength(JSON.stringify(request)) + (limit === 0 ? 0 : 1);
    if (available < 0) break;
    limit++;
  }
  return { ...response, history: history.slice(0, limit) };
}

class DesktopFriendOperationError extends Schema.TaggedError<
  DesktopFriendOperationError,
  { readonly brand: unique symbol }
>()("DesktopFriendOperationError", { cause: Schema.Defect() }) {}

export class AunFriendsBridge extends Context.Service<
  AunFriendsBridge,
  {
    readonly execute: (
      command: AunFriendCommand,
      isAuthorized: () => boolean,
    ) => Effect.Effect<AunFriendResponse>;
  }
>()("t3/network/AunFriendsBridge") {}
export const layer = Layer.effect(
  AunFriendsBridge,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    let busy = false;
    const decode = Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Struct({ desktopFriends: DesktopFriendBridgeConfig })),
    );
    return AunFriendsBridge.of({
      execute: Effect.fn("AunFriendsBridge.execute")(function* (command, isAuthorized) {
        const failure: AunFriendResponse = {
          type: "t3.aun.friends.v1",
          v: 1,
          id: command.id,
          kind: "result",
          state: "error",
        };
        if (busy || !isAuthorized()) return failure;
        busy = true;
        const now = yield* Clock.currentTimeMillis;
        return yield* fs.readFileString(path.join(config.baseDir, "agent-bridge.json")).pipe(
          Effect.flatMap(decode),
          Effect.flatMap((value) =>
            Effect.tryPromise({
              try: (signal) => {
                if (!isAuthorized()) throw new Error("好友共享连接已断开或撤销");
                return runDesktopFriendOperation(value.desktopFriends, command, now, signal);
              },
              catch: (cause) => new DesktopFriendOperationError({ cause }),
            }),
          ),
          Effect.orElseSucceed(() => failure),
          Effect.ensuring(
            Effect.sync(() => {
              busy = false;
            }),
          ),
        );
      }),
    });
  }),
);
