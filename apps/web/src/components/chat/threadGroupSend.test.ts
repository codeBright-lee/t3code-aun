import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { snapshotThreadGroupSend } from "./threadGroupSend";

const members = [
  {
    threadId: ThreadId.make("group:workbuddy"),
    label: "Workbuddy",
    modelSelection: { instanceId: ProviderInstanceId.make("bridge_workbuddy"), model: "default" },
  },
  {
    threadId: ThreadId.make("group:doubao"),
    label: "豆包",
    modelSelection: { instanceId: ProviderInstanceId.make("bridge_doubao"), model: "default" },
  },
];

describe("thread group sends", () => {
  it("captures only the selected members before an upload or a selection change", () => {
    const selected = [members[0]!.threadId];
    const snapshot = snapshotThreadGroupSend(members, selected);
    selected[0] = members[1]!.threadId;
    expect(snapshot.targets).toEqual([members[0]!.threadId]);
    expect(snapshot.members).toEqual(members);
  });

  it("refuses empty, duplicate and foreign targets", () => {
    for (const targets of [
      [],
      [members[0]!.threadId, members[0]!.threadId],
      [ThreadId.make("other")],
    ]) {
      expect(() => snapshotThreadGroupSend(members, targets)).toThrow();
    }
    expect(snapshotThreadGroupSend(members, null).targets).toEqual(
      members.map((member) => member.threadId),
    );
  });
});
