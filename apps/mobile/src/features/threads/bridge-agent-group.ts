import {
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadGroupMembers,
} from "@t3tools/contracts";
import {
  bridgeAgentPrompt,
  readBridgeAgentPrompt,
  type BridgeAgentCatalog,
} from "./bridge-agent-selection";

export function bridgeAgentGroup(
  catalog: BridgeAgentCatalog | null,
  selection: ModelSelection,
  aids: ReadonlyArray<string> | undefined,
  groupThreadId: ThreadId,
  text: string,
) {
  if (selection.instanceId !== "bridge_all") return null;
  const validated = readBridgeAgentPrompt(bridgeAgentPrompt(catalog, selection, aids, text))!;
  const selected = new Set(validated.aids);
  const groupMembers = catalog!.agents
    .filter((agent) => selected.has(agent.aid))
    .map((agent) => ({
      threadId: ThreadId.make(`${groupThreadId}:member:${agent.instanceId}`),
      label: agent.label,
      modelSelection: { instanceId: agent.instanceId, model: "default" },
    }));
  return {
    text: validated.text,
    groupMembers,
    groupTargets: groupMembers.map((member) => member.threadId),
  };
}

export function bridgeGroupTargets(
  members: OrchestrationV2ThreadGroupMembers,
  targets: ReadonlyArray<ThreadId> | undefined,
): ReadonlyArray<ThreadId> {
  const selected = targets ?? members.map((member) => member.threadId);
  if (
    !selected.length ||
    new Set(selected).size !== selected.length ||
    selected.some((id) => !members.some((member) => member.threadId === id))
  ) {
    throw new Error(
      "The selected Agent is no longer a member of this group. Choose the recipients again.",
    );
  }
  return [...selected];
}

export function prepareBridgeGroupMessage(
  catalog: BridgeAgentCatalog | null,
  selection: ModelSelection,
  aids: ReadonlyArray<string> | undefined,
  text: string,
  members: OrchestrationV2ThreadGroupMembers | undefined,
  targets: ReadonlyArray<ThreadId> | undefined,
) {
  try {
    const groupTargets = members === undefined ? undefined : bridgeGroupTargets(members, targets);
    return {
      _tag: "Success" as const,
      outgoingText:
        groupTargets === undefined ? bridgeAgentPrompt(catalog, selection, aids, text) : text,
      ...(groupTargets === undefined ? {} : { groupTargets }),
    };
  } catch (cause) {
    return { _tag: "Failure" as const, cause };
  }
}
