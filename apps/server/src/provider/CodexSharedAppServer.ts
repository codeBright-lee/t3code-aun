import * as NodeWS from "@effect/platform-node/NodeWS";
import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";
import * as CodexClient from "effect-codex-app-server/client";

export const makeSharedCodexAppServerClient = Effect.fn("makeSharedCodexAppServerClient")(
  function* (socketPath: string, options: CodexClient.CodexAppServerClientOptions) {
    const socket = yield* Socket.fromWebSocket(
      Effect.acquireRelease(
        Effect.sync(() => {
          const ws = new NodeWS.WebSocket("ws://localhost/", {
            createConnection: () => NodeNet.createConnection(socketPath),
          });
          // ws can emit an error after cancellation removes the socket reader's listeners.
          ws.on("error", () => undefined);
          return ws;
        }),
        (ws) => Effect.sync(() => ws.close()),
      ),
      { openTimeout: "10 seconds", disableReconnects: true },
    );
    const ioError = (cause: Socket.SocketError) =>
      PlatformError.systemError({
        _tag: "Unknown",
        module: "CodexSharedAppServer",
        method: "transport",
        cause,
      });
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    return yield* CodexClient.make(
      Stdio.make({
        args: Effect.succeed([]),
        // WebSocket messages have boundaries; the existing protocol consumes JSON lines.
        stdin: Socket.toStream(socket).pipe(
          Stream.map((frame) => encoder.encode(`${decoder.decode(frame)}\n`)),
          Stream.mapError(ioError),
        ),
        stdout: () =>
          Sink.unwrap(
            Effect.map(socket.writer, (writer) =>
              Sink.forEach((frame: string | Uint8Array) =>
                writer.write(typeof frame === "string" ? frame : decoder.decode(frame)),
              ),
            ),
          ).pipe(Sink.mapError(ioError)),
        stderr: () => Sink.drain,
      }),
      options,
    );
  },
);
