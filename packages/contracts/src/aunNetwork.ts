import * as Schema from "effect/Schema";

const Aid = Schema.String.check(Schema.isPattern(/^[a-z0-9_][a-z0-9_.@-]{0,253}$/));

export const AunPairingQr = Schema.Struct({
  ownershipId: Schema.String.check(
    Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  ),
  hostAid: Aid,
  hostDeviceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  pairingCode: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  expiresAt: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
});
export type AunPairingQr = typeof AunPairingQr.Type;

export const AunNetworkSettings = Schema.Struct({
  enabled: Schema.Boolean,
  aid: Schema.Union([Schema.Literal(""), Aid]),
  allowedPeers: Schema.Array(Aid).check(Schema.isMaxLength(32)),
});
export type AunNetworkSettings = typeof AunNetworkSettings.Type;

export const AunNetworkStatus = Schema.Struct({
  state: Schema.Literals(["disabled", "connecting", "ready", "error"]),
  aid: Schema.String,
  deviceId: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});
export type AunNetworkStatus = typeof AunNetworkStatus.Type;

export const AunEnrollmentCreateInput = Schema.Struct({});
export type AunEnrollmentCreateInput = typeof AunEnrollmentCreateInput.Type;

export const AunEnrollmentCreateResult = Schema.Struct({
  qrUrl: Schema.String,
  expiresAt: Schema.Number,
});
export type AunEnrollmentCreateResult = typeof AunEnrollmentCreateResult.Type;

export type AunOwnerEnrollmentMessage = {
  readonly type: "t3.aun.enroll.v1";
  readonly action: "request" | "ready";
  readonly ownershipId: string;
  readonly peerAuthorization?: boolean;
};
