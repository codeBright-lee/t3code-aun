import { type AunNetworkSettings, type AunNetworkStatus } from "@t3tools/contracts";
import {
  startAunHost,
  type AunTextMessage,
  type AunFriendMessage,
} from "@t3tools/network-aun/server";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Base64 from "effect/encoding/Base64";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as AunPeerSessions from "./AunPeerSessions.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import { AunAgentBridgeConfig, resolveAunAgentBridgeConfig } from "./AunAgent.ts";

class AunSharingStartError extends Schema.TaggedError<AunSharingStartError>()(
  "AunSharingStartError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "AUN sharing could not start.";
  }
}

export class AunSharing extends Context.Service<
  AunSharing,
  {
    readonly setPairing: (pairing?: {
      readonly ownershipId: string;
      readonly expiresAt: number;
      readonly hostDeviceId: string;
    }) => Effect.Effect<void>;
    readonly current: Effect.Effect<AunNetworkStatus>;
    readonly changes: Stream.Stream<AunNetworkStatus>;
    readonly run: (backend: {
      readonly host: string;
      readonly port: number;
      readonly onMessage?: (message: AunTextMessage) => void | Promise<void>;
      readonly onFriends?: (message: AunFriendMessage) => void | Promise<void>;
    }) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/network/AunSharing") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const sessions = yield* SessionStore.SessionStore;
  const peers = yield* AunPeerSessions.AunPeerSessions;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const status = yield* SubscriptionRef.make<AunNetworkStatus>({ state: "disabled", aid: "" });
  let activeAid: string | undefined;
  let activeHost: Awaited<ReturnType<typeof startAunHost>> | undefined;
  let pairing:
    | { readonly ownershipId: string; readonly expiresAt: number; readonly hostDeviceId: string }
    | undefined;
  const authorizations = yield* Queue.make<{
    aid: string;
    hostAid: string;
    pairing: typeof pairing;
    resolve: () => void;
    reject: (reason: unknown) => void;
  }>({ capacity: 8, strategy: "dropping" });
  const reconcile = Effect.fn("AunSharing.reconcile")(function* (network: AunNetworkSettings) {
    const revoked = yield* peers.reconcile(
      ManagedLimits.allowsRemoteClients(policy) ? network : { ...network, enabled: false },
    );
    yield* Effect.forEach(revoked, (sessionId) => sessions.revoke(sessionId), { discard: true });
  });
  const run: AunSharing["Service"]["run"] = Effect.fn("AunSharing.run")(function* (backend) {
    const changes = yield* settings.subscribeChanges;
    yield* Stream.fromQueue(authorizations).pipe(
      Stream.runForEach((request) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (
            !request.pairing ||
            pairing !== request.pairing ||
            request.pairing.expiresAt <= now ||
            !ManagedLimits.allowsRemoteClients(policy)
          )
            return yield* Effect.die(new Error("AUN owner pairing expired"));
          const updated = yield* settings.authorizeAunPeer(request.hostAid, request.aid);
          yield* reconcile(updated.aunNetwork);
          activeHost?.setAllowedPeers(updated.aunNetwork.allowedPeers);
        }).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (exit._tag === "Success") request.resolve();
              else request.reject(new Error("AUN peer could not be authorized"));
            }),
          ),
          Effect.ignoreCause,
        ),
      ),
      Effect.forkScoped,
    );
    const start = Effect.fn("AunSharing.start")(
      function* (network: AunNetworkSettings) {
        if (network.enabled && !ManagedLimits.allowsRemoteClients(policy)) {
          yield* SubscriptionRef.set(status, {
            state: "error",
            aid: network.aid,
            error: "Managed policy does not allow remote clients through AUN.",
          });
          return yield* Effect.never;
        }
        if (!network.enabled) {
          yield* SubscriptionRef.set(status, { state: "disabled", aid: network.aid });
          return yield* Effect.never;
        }
        if (!network.aid || !peers.available) {
          yield* SubscriptionRef.set(status, {
            state: "error",
            aid: network.aid,
            error: "An AUN identity and readable device storage are required.",
          });
          return yield* Effect.never;
        }
        pairing = undefined;
        const updates = yield* Queue.make<AunNetworkStatus>({ capacity: 8, strategy: "sliding" });
        yield* SubscriptionRef.set(status, { state: "connecting", aid: network.aid });
        const caller = yield* fs
          .readFileString(path.join(config.baseDir, "agent-bridge.json"))
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(AunAgentBridgeConfig))),
            Effect.catchIf(
              (error) => "reason" in error && error.reason._tag === "NotFound",
              () => Effect.undefined,
            ),
          );
        const identity =
          caller?.aid === network.aid
            ? resolveAunAgentBridgeConfig(caller)
            : {
                aunPath: path.join(config.stateDir, "aun"),
                encryptionSeed: Base64.encode(
                  yield* secrets.getOrCreateRandom("aun-storage-seed", 32),
                ),
              };
        const host = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: (signal) =>
              startAunHost({
                aid: network.aid,
                ...identity,
                ...backend,
                allowedPeers: network.allowedPeers,
                signal,
                onStatus: (value) => {
                  Queue.offerUnsafe(updates, { ...value, aid: network.aid });
                },
                onConnection: peers.connection,
                onAuthorizePeer: (aid) =>
                  new Promise<void>((resolve, reject) => {
                    if (
                      !Queue.offerUnsafe(authorizations, {
                        aid,
                        hostAid: network.aid,
                        pairing,
                        resolve,
                        reject,
                      })
                    )
                      reject(new Error("AUN enrollment queue is full"));
                  }),
              }),
            catch: (cause) => new AunSharingStartError({ cause }),
          }),
          (host) =>
            Effect.promise(async () => {
              if (activeHost === host) {
                activeHost = undefined;
                activeAid = undefined;
                pairing = undefined;
              }
              await host.close();
            }).pipe(Effect.ignoreCause),
          { interruptible: true },
        );
        activeHost = host;
        activeAid = network.aid;
        yield* Stream.fromQueue(updates).pipe(
          Stream.runForEach((value) => SubscriptionRef.set(status, value)),
        );
      },
      Effect.scoped,
      (effect, network) =>
        Effect.catchCause(effect, (cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : SubscriptionRef.set(status, {
                state: "error",
                aid: network.aid,
                error:
                  "AUN sharing could not connect. Check the identity and Gateway, then switch sharing off and on.",
              }).pipe(Effect.andThen(Effect.never)),
        ),
    );
    yield* Stream.concat(Stream.fromEffect(settings.getSettings), changes).pipe(
      Stream.map((value) => value.aunNetwork),
      Stream.tap((network) =>
        reconcile(network).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (activeHost && network.enabled && activeAid === network.aid)
                activeHost.setAllowedPeers(network.allowedPeers);
              else {
                pairing = undefined;
                activeHost?.setPairing();
              }
            }),
          ),
        ),
      ),
      Stream.changesWith(
        (previous, next) => previous.enabled === next.enabled && previous.aid === next.aid,
      ),
      Stream.switchMap((network) => Stream.fromEffect(start(network))),
      Stream.runDrain,
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : SubscriptionRef.set(status, {
              state: "error",
              aid: "",
              error: "AUN settings are unavailable.",
            }),
      ),
    );
  });
  return AunSharing.of({
    setPairing: Effect.fn("AunSharing.setPairing")((next) =>
      Effect.sync(() => {
        pairing = next;
        activeHost?.setPairing(next);
      }),
    ),
    current: SubscriptionRef.get(status),
    changes: SubscriptionRef.changes(status),
    run,
  });
});

export const layer = Layer.effect(AunSharing, make);
