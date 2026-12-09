import { expect, it, vi } from "vite-plus/test";
import { createOwnerEnrollment } from "./enrollment.ts";

const ownershipId = "3a3fc8fb-7b18-4aa9-a7ce-84c568c4321e";
const peer = { aid: "phone.agentid.cn", deviceId: "phone-device" };
const pairing = { ownershipId, expiresAt: 1000, hostDeviceId: "linux-device" };
const request = {
  operation: "bind",
  action: "bind.request",
  owner_aid: "linux.agentid.cn",
  sub_aid: peer.aid,
  requester_aid: peer.aid,
  batch_id: ownershipId,
  operation_id: "operation-1",
};
function setup() {
  let now = 0;
  let bound = false;
  const accept = vi.fn(async () => {
    bound = true;
  });
  const authorize = vi.fn(async () => {});
  const send = vi.fn(async () => {});
  const enrollment = createOwnerEnrollment({
    hostAid: "linux.agentid.cn",
    getHostDeviceId: () => "linux-device",
    now: () => now,
    accept,
    authorize,
    send,
    checkOwner: async () => bound,
  });
  enrollment.set(pairing);
  return {
    enrollment,
    accept,
    authorize,
    send,
    expire: () => {
      now = 1000;
    },
  };
}
it("accepts only a QR-matched authenticated phone, then authorizes and acknowledges the bound device", async () => {
  const { enrollment, accept, authorize, send } = setup();
  await enrollment.request(peer, { ownershipId, action: "request" });
  expect(authorize).not.toHaveBeenCalled();
  await enrollment.ownership(request);
  expect(accept).toHaveBeenCalledWith("operation-1");
  expect(authorize).toHaveBeenCalledWith(peer.aid);
  expect(send).toHaveBeenCalledWith(peer, {
    type: "t3.aun.enroll.v1",
    action: "ready",
    ownershipId,
  });
  await enrollment.request(
    { aid: "stranger.agentid.cn", deviceId: "evil" },
    { ownershipId, action: "request" },
  );
  expect(authorize).toHaveBeenCalledTimes(1);
  await enrollment.request(peer, { ownershipId, action: "request" });
  expect(send).toHaveBeenCalledTimes(2);
});
it("rejects unsolicited, forged, expired and replaced QR ownership requests", async () => {
  const { enrollment, accept, authorize, expire } = setup();
  for (const value of [
    { ...request, batch_id: "unknown" },
    { ...request, requester_aid: "forged.agentid.cn" },
    { ...request, owner_aid: "wrong.agentid.cn" },
    { ...request, operation: "transfer" },
  ])
    await enrollment.ownership(value);
  expect(accept).not.toHaveBeenCalled();
  await enrollment.request(peer, { ownershipId, action: "request" });
  expire();
  await enrollment.ownership(request);
  expect(accept).not.toHaveBeenCalled();
  enrollment.set({ ...pairing, ownershipId: "new-proof", expiresAt: 2000 });
  await enrollment.ownership(request);
  expect(authorize).not.toHaveBeenCalled();
});
it("does not authorize without confirmed owner consensus and handles a request arriving before hello", async () => {
  const authorize = vi.fn(async () => {});
  const enrollment = createOwnerEnrollment({
    hostAid: "linux.agentid.cn",
    getHostDeviceId: () => "linux-device",
    now: () => 0,
    accept: async () => {},
    authorize,
    send: async () => {},
    checkOwner: async () => false,
  });
  enrollment.set(pairing);
  await enrollment.ownership(request);
  expect(authorize).not.toHaveBeenCalled();
  await expect(enrollment.request(peer, { ownershipId, action: "request" })).rejects.toThrow(
    /consensus/i,
  );
  expect(authorize).not.toHaveBeenCalled();
});
it("does not lose the binding request when it arrives during the initial owner check", async () => {
  let finish!: (value: boolean) => void;
  let checked!: () => void;
  const checking = new Promise<void>((resolve) => {
    checked = resolve;
  });
  let bound = false;
  const authorize = vi.fn(async () => {});
  let first = true;
  const enrollment = createOwnerEnrollment({
    hostAid: "linux.agentid.cn",
    getHostDeviceId: () => "linux-device",
    now: () => 0,
    accept: async () => {
      bound = true;
    },
    authorize,
    send: async () => {},
    checkOwner: async () => {
      if (first) {
        first = false;
        checked();
        return new Promise<boolean>((resolve) => {
          finish = resolve;
        });
      }
      return bound;
    },
  });
  enrollment.set(pairing);
  const hello = enrollment.request(peer, { ownershipId, action: "request" });
  await checking;
  const binding = enrollment.ownership(request);
  finish(false);
  await Promise.allSettled([hello, binding]);
  expect(authorize).toHaveBeenCalledWith(peer.aid);
});

it("authorizes a QR-proven peer without transferring the phone AID owner", async () => {
  const { enrollment, accept, authorize, send } = setup();
  await enrollment.request(peer, {
    ownershipId,
    action: "request",
    peerAuthorization: true,
  });
  expect(accept).not.toHaveBeenCalled();
  expect(authorize).toHaveBeenCalledExactlyOnceWith(peer.aid);
  expect(send).toHaveBeenCalledWith(peer, {
    type: "t3.aun.enroll.v1",
    action: "ready",
    ownershipId,
  });
  await enrollment.request(
    { aid: "other-phone.agentid.cn", deviceId: "other-phone" },
    { ownershipId, action: "request", peerAuthorization: true },
  );
  expect(authorize).toHaveBeenCalledTimes(1);
});
