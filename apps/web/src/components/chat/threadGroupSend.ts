import type { OrchestrationV2ThreadGroupMembers, ThreadId } from "@t3tools/contracts";

export interface ThreadGroupSendSnapshot {
  readonly members: OrchestrationV2ThreadGroupMembers;
  readonly targets: ReadonlyArray<ThreadId>;
}

export function snapshotThreadGroupSend(
  members: OrchestrationV2ThreadGroupMembers,
  targets: ReadonlyArray<ThreadId> | null,
): ThreadGroupSendSnapshot {
  const memberSnapshot = members.map((member) => ({
    ...member,
    modelSelection: { ...member.modelSelection },
  }));
  const selected =
    targets === null ? memberSnapshot.map((member) => member.threadId) : [...targets];
  if (
    selected.length === 0 ||
    new Set(selected).size !== selected.length ||
    selected.some((id) => !memberSnapshot.some((member) => member.threadId === id))
  ) {
    throw new Error("Choose at least one Agent in this group.");
  }
  return { members: memberSnapshot, targets: selected };
}
