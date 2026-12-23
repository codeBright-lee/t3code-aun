import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

type GroupMemberShell = {
  readonly runtime: Pick<NonNullable<EnvironmentThreadShell["runtime"]>, "status"> | null;
  readonly source: Pick<EnvironmentThreadShell["source"], "latestRunStopRequested">;
};

export function groupMembersCanSteer(shells: ReadonlyArray<GroupMemberShell | null>): boolean {
  return (
    shells.length > 0 &&
    shells.every((shell) => {
      const status = shell?.runtime?.status;
      return (
        (status === "preparing" || status === "starting" || status === "running") &&
        shell?.source.latestRunStopRequested !== true
      );
    })
  );
}
