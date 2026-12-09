import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Clock from "effect/Clock";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import type { ServerSettings } from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as Settings from "../serverSettings.ts";
import * as AunPeerSessions from "./AunPeerSessions.ts";
import * as AunSharing from "./AunSharing.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const host = vi.hoisted(() => ({
  start: vi.fn(),
  close: vi.fn(),
  setAllowedPeers: vi.fn(),
  setPairing: vi.fn(),
}));
vi.mock("@t3tools/network-aun/server", () => ({ startAunHost: host.start }));

const settingsLayer = Layer.effect(
  Settings.ServerSettingsService,
  Effect.gen(function* () {
    const base = yield* Settings.ServerSettingsService;
    const changes = yield* PubSub.unbounded<ServerSettings>();
    return Settings.ServerSettingsService.of({
      ...base,
      updateSettings: (patch) =>
        base.updateSettings(patch).pipe(Effect.tap((value) => PubSub.publish(changes, value))),
      authorizeAunPeer: (hostAid, peerAid) =>
        base
          .authorizeAunPeer(hostAid, peerAid)
          .pipe(Effect.tap((value) => PubSub.publish(changes, value))),
      subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    });
  }),
).pipe(
  Layer.provide(
    Settings.ServerSettingsService.layerTest({
      aunNetwork: { enabled: false, aid: "linux.aun", allowedPeers: ["phone.aun"] },
    }),
  ),
);

const layer = (document?: Parameters<typeof ManagedPolicy.layerTest>[0]) =>
  AunSharing.layer.pipe(
    Layer.provideMerge(AunPeerSessions.layer),
    Layer.provideMerge(SessionStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(settingsLayer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ManagedPolicy.layerTest(document)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-aun-sharing-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.live(
  "updates peer authorization without restarting the host, revokes only AUN sessions, and closes on scope exit",
  () =>
    Effect.gen(function* () {
      host.start.mockReset();
      host.close.mockReset();
      host.close.mockResolvedValue(undefined);
      host.start.mockImplementation(
        async (options: {
          aid: string;
          onStatus: (status: { state: "ready"; aid: string; deviceId: string }) => void;
        }) => {
          options.onStatus({ state: "ready", aid: options.aid, deviceId: "host-device" });
          return {
            close: host.close,
            setAllowedPeers: host.setAllowedPeers,
            setPairing: host.setPairing,
          };
        },
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const sharing = yield* AunSharing.AunSharing;
          const settings = yield* Settings.ServerSettingsService;
          const peers = yield* AunPeerSessions.AunPeerSessions;
          const sessions = yield* SessionStore.SessionStore;
          const independent = yield* sessions.issue();
          const bound = yield* sessions.issue();
          yield* Effect.forkScoped(sharing.run({ host: "127.0.0.1", port: 54321 }));
          yield* sharing.changes.pipe(
            Stream.filter((status) => status.state === "disabled" && status.aid === "linux.aun"),
            Stream.runHead,
          );
          expect(host.start).not.toHaveBeenCalled();
          yield* settings.updateSettings({
            aunNetwork: { enabled: true, aid: "linux.aun", allowedPeers: ["phone.aun"] },
          });
          yield* sharing.changes.pipe(
            Stream.filter((status) => status.state === "ready"),
            Stream.runHead,
          );
          expect(host.start).toHaveBeenCalledWith(
            expect.objectContaining({ host: "127.0.0.1", port: 54321, aid: "linux.aun" }),
          );
          peers.connection({
            peerAid: "phone.aun",
            peerDeviceId: "phone-device",
            localPort: 34567,
            closed: false,
          });
          const request = {
            source: { socket: { remoteAddress: "127.0.0.1", remotePort: 34567 } },
          } as Parameters<typeof peers.capture>[0];
          yield* peers.bind(peers.capture(request), bound.sessionId);
          let changed!: () => void;
          const reconciled = new Promise<void>((resolve) => {
            changed = resolve;
          });
          host.setAllowedPeers.mockImplementation((peers: ReadonlyArray<string>) => {
            if (peers.length === 0) changed();
          });
          yield* settings.updateSettings({
            aunNetwork: { enabled: true, aid: "linux.aun", allowedPeers: [] },
          });
          yield* Effect.promise(() => reconciled);
          expect(host.close).not.toHaveBeenCalled();
          expect(yield* sessions.verify(bound.token).pipe(Effect.result)).toMatchObject({
            _tag: "Failure",
          });
          expect((yield* sessions.verify(independent.token)).sessionId).toBe(independent.sessionId);
          yield* settings.updateSettings({
            aunNetwork: { enabled: false, aid: "linux.aun", allowedPeers: [] },
          });
          yield* sharing.changes.pipe(
            Stream.filter((status) => status.state === "disabled"),
            Stream.runHead,
          );
          expect(host.close).toHaveBeenCalledTimes(1);
        }),
      );
    }).pipe(Effect.provide(layer())),
);

it.live("does not expose a locally managed installation through AUN", () =>
  Effect.gen(function* () {
    host.start.mockReset();
    const sharing = yield* AunSharing.AunSharing;
    const settings = yield* Settings.ServerSettingsService;
    yield* settings.updateSettings({
      aunNetwork: { enabled: true, aid: "linux.aun", allowedPeers: ["phone.aun"] },
    });
    yield* Effect.forkScoped(sharing.run({ host: "127.0.0.1", port: 54321 }));
    const result = yield* sharing.changes.pipe(
      Stream.filter((status) => status.state === "error"),
      Stream.runHead,
    );
    expect(result).toMatchObject({
      _tag: "Some",
      value: { error: "Managed policy does not allow remote clients through AUN." },
    });
    expect(host.start).not.toHaveBeenCalled();
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layer({ schemaVersion: 1, organization: "Test", limits: { clients: ["local-browser"] } }),
    ),
  ),
);

it.live("reuses the matching Bridge caller store and keeps other host identities independent", () =>
  Effect.gen(function* () {
    host.start.mockReset();
    host.close.mockResolvedValue(undefined);
    host.start.mockImplementation(async (options) => {
      options.onStatus({ state: "ready", aid: options.aid, deviceId: "host-device" });
      return {
        close: host.close,
        setAllowedPeers: host.setAllowedPeers,
        setPairing: host.setPairing,
      };
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.writeFileString(
      path.join(config.baseDir, "agent-bridge.json"),
      JSON.stringify({
        aid: "t3code246.agentid.cn",
        aunPath: "existing-identity-store",
        encryptionSeed: "existing-seed",
      }),
    );
    const sharing = yield* AunSharing.AunSharing;
    const settings = yield* Settings.ServerSettingsService;
    yield* settings.updateSettings({
      aunNetwork: { enabled: true, aid: "t3code246.agentid.cn", allowedPeers: [] },
    });
    yield* Effect.forkScoped(sharing.run({ host: "127.0.0.1", port: 54321 }));
    yield* sharing.changes.pipe(
      Stream.filter((status) => status.state === "ready"),
      Stream.runHead,
    );
    expect(host.start).toHaveBeenLastCalledWith(
      expect.objectContaining({
        aid: "t3code246.agentid.cn",
        aunPath: "existing-identity-store",
        encryptionSeed: "existing-seed",
      }),
    );
    yield* settings.updateSettings({
      aunNetwork: { enabled: true, aid: "other.agentid.cn", allowedPeers: [] },
    });
    yield* sharing.changes.pipe(
      Stream.filter((status) => status.state === "ready" && status.aid === "other.agentid.cn"),
      Stream.runHead,
    );
    expect(host.start).toHaveBeenLastCalledWith(
      expect.objectContaining({
        aid: "other.agentid.cn",
        aunPath: path.join(config.stateDir, "aun"),
        encryptionSeed: expect.not.stringMatching(/^existing-seed$/u),
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.live("persists a QR-approved peer through the running host without reconnecting it", () =>
  Effect.gen(function* () {
    host.start.mockReset();
    host.close.mockReset();
    host.close.mockResolvedValue(undefined);
    let authorize!: (aid: string) => Promise<void>;
    host.start.mockImplementation(
      async (options: {
        aid: string;
        onAuthorizePeer: (aid: string) => Promise<void>;
        onStatus: (status: { state: "ready"; aid: string; deviceId: string }) => void;
      }) => {
        authorize = options.onAuthorizePeer;
        options.onStatus({ state: "ready", aid: options.aid, deviceId: "host-device" });
        return {
          close: host.close,
          setAllowedPeers: host.setAllowedPeers,
          setPairing: host.setPairing,
        };
      },
    );
    const sharing = yield* AunSharing.AunSharing;
    const settings = yield* Settings.ServerSettingsService;
    yield* settings.updateSettings({
      aunNetwork: { enabled: true, aid: "linux.aun", allowedPeers: [] },
    });
    yield* Effect.forkScoped(sharing.run({ host: "127.0.0.1", port: 54321 }));
    yield* sharing.changes.pipe(
      Stream.filter((status) => status.state === "ready"),
      Stream.runHead,
    );
    yield* sharing.setPairing({
      ownershipId: "3a3fc8fb-7b18-4aa9-a7ce-84c568c4321e",
      expiresAt: (yield* Clock.currentTimeMillis) + 60_000,
      hostDeviceId: "host-device",
    });
    yield* Effect.promise(() => authorize("new-phone.aun"));
    expect((yield* settings.getSettings).aunNetwork.allowedPeers).toContain("new-phone.aun");
    expect(host.start).toHaveBeenCalledTimes(1);
    expect(host.close).not.toHaveBeenCalled();
    yield* sharing.setPairing();
    const rejected = yield* Effect.promise(() =>
      authorize("unsolicited.aun").then(
        () => false,
        () => true,
      ),
    );
    expect(rejected).toBe(true);
    expect((yield* settings.getSettings).aunNetwork.allowedPeers).not.toContain("unsolicited.aun");
  }).pipe(Effect.scoped, Effect.provide(layer())),
);
