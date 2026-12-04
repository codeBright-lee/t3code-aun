import { describe, expect, it } from "vite-plus/test";

import { createAunEnrollmentQr, parseAunEnrollmentQr } from "./aunEnrollment.ts";

const pairing = {
  ownershipId: "3a3fc8fb-7b18-4aa9-a7ce-84c568c4321e",
  hostAid: "desktop.alice.agentid.cn",
  hostDeviceId: "linux-device-239",
  pairingCode: "A1B2-C3D4-E5F6",
  expiresAt: 300_000,
};

describe("AUN pairing QR", () => {
  it("shares the host and a one-time owner proof without choosing the phone identity", () => {
    const qr = createAunEnrollmentQr(pairing);

    expect(parseAunEnrollmentQr(qr)).toEqual(pairing);
    expect(qr).not.toContain("phoneAid");
    expect(qr).toContain(pairing.ownershipId);
    expect(qr).toContain("desktop.alice.agentid.cn");
    expect(qr).not.toMatch(/https?:|192\.168|private_key|identity/i);
  });

  it("rejects malformed, duplicate, unknown, and expired QR fields at their boundary", () => {
    const qr = createAunEnrollmentQr(pairing);
    expect(parseAunEnrollmentQr(qr, pairing.expiresAt - 1)).toEqual(pairing);
    expect(() => parseAunEnrollmentQr(qr, pairing.expiresAt)).toThrow(/expired/i);
    for (const value of [
      `${qr}&ownershipId=3a3fc8fb-7b18-4aa9-a7ce-84c568c4321e`,
      `${qr}&phoneAid=attacker.agentid.cn`,
      `${qr}&extra=value`,
      qr.replace("expiresAt=300000", "expiresAt=no"),
      qr.replace("hostDeviceId=linux-device-239", "hostDeviceId="),
    ]) {
      expect(() => parseAunEnrollmentQr(value), value).toThrow();
    }

    expect(() => parseAunEnrollmentQr("t3code://aun-pair")).toThrow();
    expect(() => createAunEnrollmentQr({ ...pairing, ownershipId: "not-a-uuid" })).toThrow();
    expect(parseAunEnrollmentQr("t3code://other:bad/aun-pair")).toBeNull();
    expect(() => createAunEnrollmentQr({ ...pairing, hostAid: "not an AID" })).toThrow();
    expect(() =>
      createAunEnrollmentQr({ ...pairing, expiresAt: Number.POSITIVE_INFINITY }),
    ).toThrow();
    expect(() => parseAunEnrollmentQr(qr.replace("t3code://", "t3code:/"))).toThrow();
  });

  it("returns null for ordinary T3 pairing links", () => {
    expect(parseAunEnrollmentQr("http://192.168.1.2:3773/pair#token=ordinary-code")).toBeNull();
  });
});
