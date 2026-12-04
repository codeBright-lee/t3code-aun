import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthStandardClientScopes, type AunNetworkStatus } from "@t3tools/contracts";
import { parseAunEnrollmentQr } from "@t3tools/shared/aunEnrollment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Settings from "../serverSettings.ts";
import * as AunEnrollment from "./AunEnrollment.ts";
import * as AunSharing from "./AunSharing.ts";

const phones = Array.from({ length: 18 }, (_, index) => `phone${index}.agentid.cn`);
const network = { enabled: true, aid: "linux.agentid.cn", allowedPeers: phones };
const ready: AunNetworkStatus = { state: "ready", aid: network.aid, deviceId: "linux-device-239" };
const input = {};

const fixture = Effect.fn("AunEnrollmentTest.fixture")(function* (
  document?: Parameters<typeof ManagedPolicy.layerTest>[0],
) {
  const status = yield* Ref.make(ready);
  const dependencies = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(AunSharing.AunSharing, {
        current: Ref.get(status),
        changes: Stream.empty,
        run: () => Effect.void,
        setPairing: () => Effect.void,
      }),
    ),
    Layer.provideMerge(Settings.ServerSettingsService.layerTest({ aunNetwork: network })),
    Layer.provideMerge(ManagedPolicy.layerTest(document)),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-aun-enroll-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { status, layer: AunEnrollment.layer.pipe(Layer.provideMerge(dependencies)) };
});

it.effect("creates a self-contained AID QR with a one-time T3 pairing code", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture();
    yield* Effect.gen(function* () {
      const enrollment = yield* AunEnrollment.AunEnrollment;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const created = yield* enrollment.create(input);
      const qr = parseAunEnrollmentQr(created.qrUrl);
      expect(qr).toMatchObject({
        ownershipId: expect.any(String),
        hostAid: ready.aid,
        hostDeviceId: ready.deviceId,
        pairingCode: expect.any(String),
        expiresAt: created.expiresAt,
      });
      expect(created.qrUrl).not.toMatch(/https?:|192\.168|private_key|identity/i);
      expect(created.expiresAt).toBeGreaterThan(0);
      const grant = yield* auth.createBrowserSession(qr!.pairingCode, { deviceType: "mobile" });
      expect(grant.response.permissions).toEqual(AuthStandardClientScopes);
      expect(
        yield* auth
          .createBrowserSession(qr!.pairingCode, { deviceType: "mobile" })
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure" });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("replaces previous QRs for the same phone and expires the current code", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture();
    yield* Effect.gen(function* () {
      const enrollment = yield* AunEnrollment.AunEnrollment;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const first = parseAunEnrollmentQr((yield* enrollment.create(input)).qrUrl)!;
      const second = parseAunEnrollmentQr((yield* enrollment.create(input)).qrUrl)!;
      expect(
        yield* auth
          .createBrowserSession(first.pairingCode, { deviceType: "mobile" })
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure" });
      expect(
        yield* auth.createBrowserSession(second.pairingCode, { deviceType: "mobile" }),
      ).toBeDefined();
      const third = parseAunEnrollmentQr((yield* enrollment.create(input)).qrUrl)!;
      yield* TestClock.adjust("5 minutes");
      expect(
        yield* auth
          .createBrowserSession(third.pairingCode, { deviceType: "mobile" })
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure" });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("creates a QR without knowing the phone AID and requires an online host", () =>
  Effect.gen(function* () {
    const { status, layer } = yield* fixture();
    yield* Effect.gen(function* () {
      const enrollment = yield* AunEnrollment.AunEnrollment;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      expect(yield* enrollment.create(input).pipe(Effect.result)).toMatchObject({
        _tag: "Success",
      });
      expect(yield* auth.listPairingLinks()).toHaveLength(1);
      yield* Ref.set(status, { state: "connecting", aid: ready.aid });
      expect(yield* enrollment.create(input).pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
        failure: { reason: "sharing_unavailable" },
      });
      expect(yield* Ref.get(status)).toEqual({ state: "connecting", aid: ready.aid });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses enrollment when managed policy only permits local clients", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture({
      schemaVersion: 1,
      organization: "Test",
      limits: { clients: ["local-browser"] },
    });
    yield* Effect.gen(function* () {
      const enrollment = yield* AunEnrollment.AunEnrollment;
      expect(yield* enrollment.create(input).pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
        failure: { reason: "sharing_unavailable" },
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps only the newest QR and owner proof active", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture();
    yield* Effect.gen(function* () {
      const enrollment = yield* AunEnrollment.AunEnrollment;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const first = parseAunEnrollmentQr((yield* enrollment.create({})).qrUrl)!;
      const second = parseAunEnrollmentQr((yield* enrollment.create({})).qrUrl)!;
      expect(first.ownershipId).not.toBe(second.ownershipId);
      expect(yield* auth.listPairingLinks()).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  }),
);
