import { describe, expect, it } from "vite-plus/test";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts";

import { groupMembersCanSteer } from "./group-member-steering";

const shell = (status: OrchestrationV2RunStatus | "idle", latestRunStopRequested = false) => ({
  runtime: { status },
  source: { latestRunStopRequested },
});

describe("groupMembersCanSteer", () => {
  it.each(["preparing", "starting", "running"] as const)("allows %s members", (status) => {
    expect(groupMembersCanSteer([shell("running"), shell(status)])).toBe(true);
  });

  it.each(["queued", "waiting", "idle", "completed"] as const)("rejects %s members", (status) => {
    expect(groupMembersCanSteer([shell(status)])).toBe(false);
    expect(groupMembersCanSteer([shell("running"), shell(status)])).toBe(false);
  });

  it("rejects a running member once Stop was requested", () => {
    expect(groupMembersCanSteer([shell("running"), shell("running", true)])).toBe(false);
  });

  it("requires every selected member to be available", () => {
    expect(groupMembersCanSteer([])).toBe(false);
    expect(groupMembersCanSteer([shell("running"), null])).toBe(false);
  });
});
