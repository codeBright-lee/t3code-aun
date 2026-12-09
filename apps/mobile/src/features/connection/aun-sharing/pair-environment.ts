import type { EnvironmentId } from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";

import { connectPairingUrl } from "../../../connection/onboarding";
import { appAtomRegistry } from "../../../state/atom-registry";
import { buildPairingUrl, parsePairingUrl } from "../pairing";
import { aunRoutes, phoneIdentities } from "./service";

export async function connectAunEnvironment(input: {
  readonly phoneAid?: string;
  readonly ownershipId?: string;
  readonly hostAid: string;
  readonly hostDeviceId: string;
  readonly pairingInput: string;
  readonly routeFor: EnvironmentId | undefined;
  readonly missingCodeMessage: string;
  readonly signal?: AbortSignal;
}) {
  if (input.signal?.aborted) throw new Error("AUN enrollment cancelled");
  const parsed = parsePairingUrl(input.pairingInput);
  const code = parsed.code || (input.pairingInput.includes("://") ? "" : input.pairingInput.trim());
  if (!code) throw new Error(input.missingCodeMessage);
  const fallbackAid = await aunRoutes.phoneAid();
  const phoneIdentity = input.ownershipId
    ? await phoneIdentities.get(input.hostAid, fallbackAid)
    : undefined;
  const phoneAid = phoneIdentity?.aid ?? input.phoneAid;
  if (!phoneAid) throw new Error("AUN phone identity is required");
  if (input.signal?.aborted) throw new Error("AUN enrollment cancelled");
  const origin = await aunRoutes.connect({
    ...input,
    phoneAid,
    ...(phoneIdentity === undefined ? {} : { createPhoneIdentity: !phoneIdentity.existing }),
  });
  if (input.signal?.aborted) throw new Error("AUN enrollment cancelled");
  const result = await runAtomCommand(
    appAtomRegistry,
    connectPairingUrl,
    {
      pairingUrl: buildPairingUrl(origin, code),
      ...(input.routeFor === undefined ? {} : { expectedEnvironmentId: input.routeFor }),
    },
    { reportFailure: false, signal: input.signal },
  );
  if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
  if (input.signal?.aborted) throw new Error("AUN enrollment cancelled");
  await aunRoutes.bindOrigin(origin, result.value);
}
