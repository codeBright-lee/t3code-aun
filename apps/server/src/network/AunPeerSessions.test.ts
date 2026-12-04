import { AuthSessionId } from "@t3tools/contracts";
import { it, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AunPeerSessions from "./AunPeerSessions.ts";

it.effect(
  "binds only captured SDK peers, keeps independent sessions and persists revocation membership",
  () =>
    Effect.gen(function* () {
      let saved: Uint8Array | undefined;
      let writable = true;
      const secrets = ServerSecretStore.ServerSecretStore.of({
        get: () => Effect.sync(() => Option.fromUndefinedOr(saved)),
        set: (_name, value) =>
          writable
            ? Effect.sync(() => {
                saved = value;
              })
            : Effect.fail(
                new ServerSecretStore.SecretStorePersistError({
                  resource: "test",
                  cause: "read-only device storage",
                }),
              ),
        create: () => Effect.void,
        remove: () => Effect.void,
        getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
      });
      const test = Effect.gen(function* () {
        const peers = yield* AunPeerSessions.AunPeerSessions;
        const settings = { enabled: true, aid: "linux.aun", allowedPeers: ["phone.aun"] };
        yield* peers.reconcile(settings);
        peers.connection({
          peerAid: "phone.aun",
          peerDeviceId: "device",
          localPort: 12345,
          closed: false,
        });
        const request = {
          source: { socket: { remoteAddress: "127.0.0.1", remotePort: 12345 } },
        } as Parameters<typeof peers.capture>[0];
        const peer = peers.capture(request);
        expect(peer?.aid).toBe("phone.aun");
        yield* peers.bind(peer, AuthSessionId.make("bound"));
        writable = false;
        yield* peers.reconcile(settings);
        expect(peers.permits(peer, AuthSessionId.make("bound"))).toBe(true);
        expect(peers.permits(undefined, AuthSessionId.make("bound"))).toBe(true);
        expect(peers.permits(undefined, AuthSessionId.make("lan"))).toBe(true);
        peers.connection({
          peerAid: "phone.aun",
          peerDeviceId: "device",
          localPort: 12345,
          closed: true,
        });
        expect(peers.capture(request)).toBe(peer);
        const reused = {
          source: { socket: { remoteAddress: "127.0.0.1", remotePort: 12345 } },
        } as Parameters<typeof peers.capture>[0];
        expect(peers.capture(reused)).toBeUndefined();
        expect(peers.permits(peer, AuthSessionId.make("bound"))).toBe(false);
        expect(yield* peers.reconcile({ ...settings, allowedPeers: [] })).toEqual(["bound"]);
        expect(
          yield* peers.bind(peer, AuthSessionId.make("late")).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure" });
      }).pipe(
        Effect.provide(AunPeerSessions.layer),
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      );
      yield* test;
      expect(saved).toBeDefined();
      yield* Effect.gen(function* () {
        const peers = yield* AunPeerSessions.AunPeerSessions;
        expect(
          yield* peers.reconcile({ enabled: true, aid: "linux.aun", allowedPeers: [] }),
        ).toEqual(["bound"]);
      }).pipe(
        Effect.provide(AunPeerSessions.layer),
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      );
    }),
);
