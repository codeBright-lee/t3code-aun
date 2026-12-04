import { AuthSessionId, type AunNetworkSettings } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

interface Peer {
  readonly aid: string;
  readonly deviceId: string;
  readonly localPort: number;
  active: boolean;
}

export class AunSessionBindingError extends Schema.TaggedError<AunSessionBindingError>()(
  "AunSessionBindingError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Failed to bind the AUN device session.";
  }
}

export class AunPeerSessions extends Context.Service<
  AunPeerSessions,
  {
    readonly capture: (request: HttpServerRequest.HttpServerRequest) => Peer | undefined;
    readonly permits: (peer: Peer | undefined, sessionId: AuthSessionId) => boolean;
    readonly bind: (
      peer: Peer | undefined,
      sessionId: AuthSessionId,
    ) => Effect.Effect<void, AunSessionBindingError>;
    readonly reconcile: (
      settings: AunNetworkSettings,
    ) => Effect.Effect<ReadonlyArray<AuthSessionId>, AunSessionBindingError>;
    readonly connection: (event: {
      readonly peerAid: string;
      readonly peerDeviceId: string;
      readonly localPort: number;
      readonly closed: boolean;
    }) => void;
    readonly available: boolean;
  }
>()("t3/network/AunPeerSessions") {}

const Membership = Schema.Record(AuthSessionId, Schema.String);
const decodeMembership = Schema.decodeEffect(Schema.fromJsonString(Membership));
const SECRET = "aun-session-bindings";

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const lock = yield* Semaphore.make(1);
  const loaded = yield* secrets.get(SECRET).pipe(
    Effect.flatMap((saved) =>
      Option.isSome(saved)
        ? decodeMembership(new TextDecoder().decode(saved.value))
        : Effect.succeed({} as typeof Membership.Type),
    ),
    Effect.result,
  );
  const available = loaded._tag === "Success";
  const memberships: Record<AuthSessionId, string> = available ? { ...loaded.success } : {};
  const peers = new Map<number, Peer>();
  const captured = new WeakMap<object, Peer>();
  const closedPeer: Peer = { aid: "", deviceId: "", localPort: 0, active: false };
  let settings: AunNetworkSettings = { enabled: false, aid: "", allowedPeers: [] };
  const live = (peer: Peer) =>
    peer.active &&
    settings.enabled &&
    settings.allowedPeers.includes(peer.aid) &&
    peers.get(peer.localPort) === peer;
  const persist = () =>
    secrets
      .set(SECRET, new TextEncoder().encode(JSON.stringify(memberships)))
      .pipe(Effect.mapError((cause) => new AunSessionBindingError({ cause })));
  return AunPeerSessions.of({
    available,
    capture: (request) => {
      const source = request.source as
        | { socket?: { remoteAddress?: string; remotePort?: number; destroyed?: boolean } }
        | undefined;
      const socket = source?.socket;
      if (socket && captured.has(socket)) return captured.get(socket);
      if (socket?.destroyed) return closedPeer;
      if (!socket || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socket.remoteAddress ?? ""))
        return undefined;
      const peer = socket.remotePort === undefined ? undefined : peers.get(socket.remotePort);
      if (peer) captured.set(socket, peer);
      return peer;
    },
    permits: (peer, sessionId) =>
      peer === undefined ||
      (live(peer) && (memberships[sessionId] === undefined || memberships[sessionId] === peer.aid)),
    bind: Effect.fn("AunPeerSessions.bind")((peer, sessionId) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          if (peer === undefined) return;
          if (!available || !live(peer))
            return yield* new AunSessionBindingError({ cause: "AUN connection closed or revoked" });
          if (memberships[sessionId] !== undefined && memberships[sessionId] !== peer.aid) {
            return yield* new AunSessionBindingError({
              cause: "AUN session belongs to another device",
            });
          }
          memberships[sessionId] = peer.aid;
          yield* persist();
        }),
      ),
    ),
    reconcile: Effect.fn("AunPeerSessions.reconcile")((next) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          if (!available)
            return yield* new AunSessionBindingError({ cause: "AUN binding storage unavailable" });
          settings = next;
          const revoke = Object.entries(memberships)
            .filter(([, aid]) => !next.enabled || !next.allowedPeers.includes(aid))
            .map(([id]) => AuthSessionId.make(id));
          return revoke;
        }),
      ),
    ),
    connection: (event) => {
      if (event.closed) {
        const peer = peers.get(event.localPort);
        if (peer?.aid === event.peerAid && peer.deviceId === event.peerDeviceId) {
          peer.active = false;
          peers.delete(event.localPort);
        }
      } else
        peers.set(event.localPort, {
          aid: event.peerAid,
          deviceId: event.peerDeviceId,
          localPort: event.localPort,
          active: true,
        });
    },
  });
});

export const layer = Layer.effect(AunPeerSessions, make);

export const layerCaptureRequest = Layer.unwrap(
  Effect.gen(function* () {
    const peers = yield* AunPeerSessions;
    return HttpRouter.middleware(
      (httpEffect) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          peers.capture(request);
          return httpEffect;
        }),
      { global: true },
    );
  }),
);
