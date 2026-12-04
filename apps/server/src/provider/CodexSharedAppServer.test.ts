import { assert, it } from "@effect/vitest";
import * as NodeWS from "@effect/platform-node/NodeWS";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture exercises a real ws Unix socket.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- ws upgrades a real Node HTTP server.
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Paths belong to the Node socket fixture.
import * as NodePath from "node:path";
import { CodexSettings, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as CodexAdapterV2 from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as PortScanner from "../preview/PortScanner.ts";

const settings = Schema.decodeSync(CodexSettings)({});

it.effect("shares the existing Codex writer and closes only its own connection", () => {
  let trackedAgents = 0;
  return Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-codex-"))),
      (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
    );
    const server = NodeHttp.createServer();
    const hub = new NodeWS.WebSocketServer({ server });
    yield* Effect.addFinalizer(() =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of hub.clients) client.terminate();
            hub.close();
            server.close(() => resolve());
          }),
      ),
    );
    const socketPath = NodePath.join(directory, "server.sock");
    yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(socketPath, resolve)));
    hub.on("connection", (socket) =>
      socket.on("message", (data) => {
        const frame = JSON.parse(data.toString());
        if (frame.id === undefined) return;
        if (frame.method === "test/disconnect") {
          socket.close();
          return;
        }
        socket.send(JSON.stringify({ id: frame.id, result: { thread: { id: "shared-thread" } } }));
        socket.send(JSON.stringify({ method: "test/stream", params: { text: "流式消息" } }));
      }),
    );
    const factory = yield* CodexAdapterV2.CodexAppServerClientFactory;
    const input = {
      instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
      threadId: ThreadId.make("shared-thread"),
      providerSessionId: ProviderSessionId.make("shared-session"),
      runtimePolicy: {
        cwd: directory,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      },
      settings,
      environment: { T3CODE_CODEX_APP_SERVER_SOCKET: socketPath },
    };
    const open = factory.open(input);
    const client = yield* open;
    assert.equal(trackedAgents, 1);
    const stream = Promise.withResolvers<unknown>();
    yield* client.handleUnknownServerNotification((method, params) =>
      Effect.sync(() => {
        if (method === "test/stream") stream.resolve(params);
      }),
    );
    assert.deepStrictEqual(
      yield* client.raw.request("thread/resume", { threadId: "shared-thread" }),
      {
        thread: { id: "shared-thread" },
      },
    );
    assert.deepStrictEqual(yield* Effect.promise(() => stream.promise), { text: "流式消息" });
    const anotherScope = yield* Scope.make();
    const another = yield* open.pipe(Scope.provide(anotherScope));
    assert.equal(trackedAgents, 2);
    yield* another.raw.request("thread/resume", { threadId: "shared-thread" });
    yield* Scope.close(anotherScope, Exit.void);
    assert.equal(trackedAgents, 1);
    assert.deepStrictEqual(
      yield* client.raw.request("thread/read", { threadId: "shared-thread" }),
      {
        thread: { id: "shared-thread" },
      },
    );
    assert.isTrue(Exit.isFailure(yield* Effect.exit(client.raw.request("test/disconnect", {}))));
    const unavailable = yield* Effect.exit(
      Effect.scoped(
        factory
          .open({
            ...input,
            environment: {
              T3CODE_CODEX_APP_SERVER_SOCKET: NodePath.join(directory, "missing.sock"),
            },
          })
          .pipe(Effect.flatMap((missing) => missing.raw.request("thread/read", {}))),
      ),
    );
    assert.isTrue(Exit.isFailure(unavailable));
  }).pipe(
    Effect.provide(
      CodexAdapterV2.layerAppServerClientFactory.pipe(
        Layer.provide(
          Layer.mock(PortScanner.PortDiscovery)({
            trackAgent: () => {
              trackedAgents += 1;
              return () => {
                trackedAgents -= 1;
              };
            },
          }),
        ),
        Layer.provide(
          Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
            native: undefined,
            canonical: undefined,
          }),
        ),
        Layer.provide(
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.die("Shared backend must not spawn another writer"),
            ),
          ),
        ),
      ),
    ),
    Effect.scoped,
    Effect.tap(() => Effect.sync(() => assert.equal(trackedAgents, 0))),
  );
});
