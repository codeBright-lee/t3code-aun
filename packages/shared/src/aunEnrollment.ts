import type { AunPairingQr } from "@t3tools/contracts";

const QR_ORIGIN = "t3code://aun-pair";
const isAid = (value: string) => /^[a-z0-9_][a-z0-9_.@-]{0,253}$/u.test(value);

function validate(input: AunPairingQr): void {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      input.ownershipId,
    ) ||
    !isAid(input.hostAid) ||
    input.hostDeviceId.length === 0 ||
    input.hostDeviceId.length > 256 ||
    input.pairingCode.length === 0 ||
    input.pairingCode.length > 512 ||
    !Number.isSafeInteger(input.expiresAt) ||
    input.expiresAt <= 0
  ) {
    throw new Error("Invalid AUN pairing QR code.");
  }
}

export function createAunEnrollmentQr(input: AunPairingQr): string {
  validate(input);
  const qr = new URL(QR_ORIGIN);
  qr.hash = new URLSearchParams({
    ownershipId: input.ownershipId,
    hostAid: input.hostAid,
    hostDeviceId: input.hostDeviceId,
    pairingCode: input.pairingCode,
    expiresAt: String(input.expiresAt),
  }).toString();
  return qr.toString();
}

export function parseAunEnrollmentQr(value: string, now?: number): AunPairingQr | null {
  if (!/^t3code:\/*(?:[^/?#]*@)?aun-pair(?=[:/?#]|$)/iu.test(value.trimStart())) return null;
  if (value.length > 2048 || !value.startsWith(`${QR_ORIGIN}#`)) {
    throw new Error("Invalid AUN pairing QR code.");
  }
  let qr: URL;
  try {
    qr = new URL(value);
  } catch {
    throw new Error("Invalid AUN pairing QR code.");
  }
  if (value !== qr.href) throw new Error("Invalid AUN pairing QR code.");
  const entries = [...new URLSearchParams(qr.hash.slice(1))];
  if (
    entries.length !== 5 ||
    new Set(entries.map(([name]) => name)).size !== 5 ||
    entries.some(
      ([name]) =>
        !["ownershipId", "hostAid", "hostDeviceId", "pairingCode", "expiresAt"].includes(name),
    )
  ) {
    throw new Error("Invalid AUN pairing QR parameters.");
  }
  const values = Object.fromEntries(entries);
  const input = {
    ownershipId: values.ownershipId ?? "",
    hostAid: values.hostAid ?? "",
    hostDeviceId: values.hostDeviceId ?? "",
    pairingCode: values.pairingCode ?? "",
    expiresAt: Number(values.expiresAt),
  };
  validate(input);
  if (createAunEnrollmentQr(input) !== value) throw new Error("Invalid AUN pairing QR code.");
  if (now !== undefined && input.expiresAt <= now)
    throw new Error("AUN pairing QR code has expired.");
  return input;
}
