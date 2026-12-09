import type { AunOwnerEnrollmentMessage } from "@t3tools/contracts";
import type { Peer } from "./tunnel.ts";

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type OwnerPairing = {
  readonly ownershipId: string;
  readonly expiresAt: number;
  readonly hostDeviceId: string;
};

export function createOwnerEnrollment(deps: {
  hostAid: string;
  getHostDeviceId: () => string | undefined;
  now: () => number;
  accept: (operationId: string) => Promise<void>;
  checkOwner: (subAid: string) => Promise<boolean>;
  authorize: (subAid: string) => Promise<void>;
  send: (peer: Peer, payload: AunOwnerEnrollmentMessage) => Promise<void>;
}) {
  let pairing:
    | (OwnerPairing & {
        peer?: Peer;
        request?: { subAid: string; operationId: string };
        approved?: boolean;
        peerAuthorization?: boolean;
      })
    | undefined;
  let processing: Promise<void> | undefined;
  const complete = async () => {
    const current = pairing;
    if (
      !current?.peer ||
      (current.request && current.request.subAid !== current.peer.aid) ||
      current.expiresAt <= deps.now()
    )
      return;
    if (processing) {
      await processing.catch(() => undefined);
      if (pairing !== current) return;
      return complete();
    }
    const assertCurrent = () => {
      if (pairing !== current || current.expiresAt <= deps.now())
        throw new Error("AUN owner pairing expired or was replaced");
    };
    processing = (async () => {
      if (!current.approved) {
        const request = current.request;
        if (request) {
          await deps.accept(request.operationId);
          assertCurrent();
        }
        if (!current.peerAuthorization && !(await deps.checkOwner(current.peer!.aid))) {
          if (!request) return;
          throw new Error("AUN owner consensus is not confirmed");
        }
        assertCurrent();
        await deps.authorize(current.peer!.aid);
        assertCurrent();
        current.approved = true;
      }
      await deps.send(current.peer!, {
        type: "t3.aun.enroll.v1",
        action: "ready",
        ownershipId: current.ownershipId,
      });
    })().finally(() => {
      processing = undefined;
    });
    return processing;
  };
  return {
    set: (next?: OwnerPairing) => {
      pairing = next ? { ...next } : undefined;
    },
    request: async (peer: Peer, payload: unknown) => {
      if (
        !pairing ||
        pairing.expiresAt <= deps.now() ||
        !object(payload) ||
        payload.action !== "request" ||
        payload.ownershipId !== pairing.ownershipId ||
        peer.aid === deps.hostAid ||
        (pairing.peer &&
          (pairing.peer.aid !== peer.aid || pairing.peer.deviceId !== peer.deviceId)) ||
        (pairing.request && pairing.request.subAid !== peer.aid) ||
        pairing.hostDeviceId !== deps.getHostDeviceId()
      )
        return;
      if (payload.peerAuthorization === true) pairing.peerAuthorization = true;
      else if (pairing.peerAuthorization === true) return;
      pairing.peer = peer;
      await complete();
    },
    ownership: async (value: unknown) => {
      if (
        !pairing ||
        pairing.expiresAt <= deps.now() ||
        !object(value) ||
        value.operation !== "bind" ||
        value.action !== "bind.request" ||
        value.owner_aid !== deps.hostAid ||
        value.sub_aid === deps.hostAid ||
        typeof value.sub_aid !== "string" ||
        value.requester_aid !== value.sub_aid ||
        value.batch_id !== pairing.ownershipId ||
        typeof value.operation_id !== "string" ||
        (pairing.peer && pairing.peer.aid !== value.sub_aid) ||
        (pairing.request &&
          (pairing.request.subAid !== value.sub_aid ||
            pairing.request.operationId !== value.operation_id))
      )
        return;
      pairing.request = { subAid: value.sub_aid, operationId: value.operation_id };
      await complete();
    },
  };
}
