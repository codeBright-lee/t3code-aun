import {
  AuthStandardClientScopes,
  type AunEnrollmentCreateInput,
  type AunEnrollmentCreateResult,
} from "@t3tools/contracts";
import { createAunEnrollmentQr } from "@t3tools/shared/aunEnrollment";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as Settings from "../serverSettings.ts";
import * as AunSharing from "./AunSharing.ts";

export class AunEnrollmentUnavailableError extends Schema.TaggedError<AunEnrollmentUnavailableError>()(
  "AunEnrollmentUnavailableError",
  { reason: Schema.Literals(["sharing_unavailable", "capacity"]) },
) {
  override get message() {
    return "AUN pairing is unavailable. Check Sharing & access and create a new QR code.";
  }
}

export class AunEnrollmentInternalError extends Schema.TaggedError<AunEnrollmentInternalError>()(
  "AunEnrollmentInternalError",
  {
    operation: Schema.Literals(["settings", "pairing", "revocation"]),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return "AUN pairing could not be completed.";
  }
}

export class AunEnrollment extends Context.Service<
  AunEnrollment,
  {
    readonly create: (
      input: AunEnrollmentCreateInput,
    ) => Effect.Effect<
      AunEnrollmentCreateResult,
      AunEnrollmentUnavailableError | AunEnrollmentInternalError
    >;
  }
>()("t3/network/AunEnrollment") {}

const TTL = Duration.minutes(5);
const make = Effect.gen(function* () {
  const sharing = yield* AunSharing.AunSharing;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* Settings.ServerSettingsService;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const creation = yield* Semaphore.make(1);
  let pending: { readonly pairingId: string } | undefined;

  const current = Effect.fn("AunEnrollment.current")(function* () {
    const network = (yield* settings.getSettings.pipe(
      Effect.mapError((cause) => new AunEnrollmentInternalError({ operation: "settings", cause })),
    )).aunNetwork;
    const status = yield* sharing.current;
    if (
      !ManagedLimits.allowsRemoteClients(policy) ||
      !network.enabled ||
      status.state !== "ready" ||
      !status.deviceId ||
      status.aid !== network.aid
    ) {
      return yield* new AunEnrollmentUnavailableError({ reason: "sharing_unavailable" });
    }
    if (network.allowedPeers.length >= 32)
      return yield* new AunEnrollmentUnavailableError({ reason: "capacity" });
    return { network, status };
  });
  const revoke = Effect.fn("AunEnrollment.revoke")(function* (id: string) {
    yield* auth
      .revokePairingLink(id)
      .pipe(
        Effect.mapError(
          (cause) => new AunEnrollmentInternalError({ operation: "revocation", cause }),
        ),
      );
  });

  const create: AunEnrollment["Service"]["create"] = Effect.fn("AunEnrollment.create")(function* (
    _input,
  ) {
    const initial = yield* current();
    const now = yield* Clock.currentTimeMillis;
    yield* sharing.setPairing();
    if (pending) {
      yield* revoke(pending.pairingId);
      pending = undefined;
    }
    const ownershipId = yield* random.uuidV4();
    const expiresAt = now + Duration.toMillis(TTL);
    return yield* Effect.acquireUseRelease(
      auth
        .createPairingLink({
          ttl: TTL,
          scopes: AuthStandardClientScopes,
          subject: "one-time-token",
        })
        .pipe(
          Effect.mapError(
            (cause) => new AunEnrollmentInternalError({ operation: "pairing", cause }),
          ),
        ),
      (issued) =>
        Effect.gen(function* () {
          yield* sharing.setPairing({
            ownershipId,
            expiresAt,
            hostDeviceId: initial.status.deviceId!,
          });
          return yield* Effect.try({
            try: () => {
              const qrUrl = createAunEnrollmentQr({
                ownershipId,
                hostAid: initial.status.aid,
                hostDeviceId: initial.status.deviceId!,
                pairingCode: issued.credential,
                expiresAt,
              });
              pending = { pairingId: issued.id };
              return { qrUrl, expiresAt };
            },
            catch: (cause) => new AunEnrollmentInternalError({ operation: "pairing", cause }),
          });
        }),
      (issued, exit) =>
        Exit.isFailure(exit)
          ? sharing.setPairing().pipe(Effect.andThen(revoke(issued.id)), Effect.ignore)
          : Effect.void,
    );
  }, creation.withPermits(1));

  return AunEnrollment.of({ create });
});

export const layer = Layer.effect(AunEnrollment, make);
