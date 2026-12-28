import { ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";

export interface BridgeAgent {
  readonly aid: string;
  readonly label: string;
  readonly instanceId: ProviderInstanceId;
}
export interface BridgeAgentCatalog {
  readonly instanceId: ProviderInstanceId;
  readonly agents: ReadonlyArray<BridgeAgent>;
}

export function bridgeAgentSelectionBadge(
  catalog: BridgeAgentCatalog,
  aids: ReadonlyArray<string> | undefined,
): "多" | "全" {
  const selected = new Set(aids);
  return aids?.length === catalog.agents.length &&
    selected.size === catalog.agents.length &&
    catalog.agents.every((agent) => selected.has(agent.aid))
    ? "全"
    : "多";
}

const aidPattern = /^[a-z0-9][a-z0-9._-]*\.agentid\.cn$/;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function bridgeArgs(value: unknown): ReadonlyArray<string> | null {
  if (!record(value) || value.source !== "local" || !Array.isArray(value.commandArgs)) return null;
  const args = value.commandArgs;
  if (
    args.length !== 3 ||
    !args.every((arg): arg is string => typeof arg === "string") ||
    !/(?:^|[\\/])desktop-acp\.js$/.test(args[0]!)
  )
    return null;
  return args;
}

export function readBridgeAgentCatalog(
  settings:
    | {
        readonly providerInstances: Readonly<
          Record<
            string,
            {
              readonly driver: string;
              readonly enabled?: boolean | undefined;
              readonly displayName?: string | undefined;
              readonly config?: unknown;
            }
          >
        >;
      }
    | undefined,
): BridgeAgentCatalog | null {
  const instances = settings?.providerInstances;
  const group = instances?.bridge_all;
  const args = bridgeArgs(group?.config);
  if (
    !instances ||
    group?.driver !== "acpRegistry" ||
    group.enabled === false ||
    args?.[1] !== "--peers"
  )
    return null;
  const aids = args[2]!.split(",");
  if (
    aids.length < 2 ||
    aids.length > 32 ||
    aids.some((aid) => !aidPattern.test(aid)) ||
    new Set(aids).size !== aids.length
  )
    return null;
  const agents: BridgeAgent[] = [];
  for (const aid of aids) {
    const matches = Object.entries(instances).filter(([, instance]) => {
      const peerArgs = bridgeArgs(instance.config);
      return (
        instance.driver === "acpRegistry" &&
        instance.enabled !== false &&
        peerArgs?.[1] === "--peer" &&
        peerArgs[2] === aid
      );
    });
    if (matches.length !== 1) return null;
    const [id, instance] = matches[0]!;
    agents.push({
      aid,
      instanceId: ProviderInstanceId.make(id),
      label: instance.displayName ?? aid,
    });
  }
  return { instanceId: ProviderInstanceId.make("bridge_all"), agents };
}

export function readBridgeAgents(
  settings: Parameters<typeof readBridgeAgentCatalog>[0],
): ReadonlyArray<BridgeAgent> {
  const candidates = Object.entries(settings?.providerInstances ?? {}).flatMap(([id, instance]) => {
    const args = bridgeArgs(instance.config);
    return instance.driver === "acpRegistry" &&
      instance.enabled !== false &&
      args?.[1] === "--peer" &&
      aidPattern.test(args[2]!)
      ? [
          {
            aid: args[2]!,
            instanceId: ProviderInstanceId.make(id),
            label: instance.displayName ?? args[2]!,
          },
        ]
      : [];
  });
  return candidates.filter(
    (agent) => candidates.filter((other) => other.aid === agent.aid).length === 1,
  );
}

export function readBridgeAgentPrompt(text: string, agents?: ReadonlyArray<BridgeAgent>) {
  const match = /^\/to[ \t]+([^\r\n]+)\r?\n/.exec(text);
  if (!match) return null;
  const aids = match[1]!.split(",").map((aid) => aid.trim());
  if (
    !aids.length ||
    new Set(aids).size !== aids.length ||
    aids.some(
      (aid) =>
        !aidPattern.test(aid) ||
        (agents !== undefined && !agents.some((agent) => agent.aid === aid)),
    )
  )
    return null;
  return { aids, text: text.slice(match[0].length) };
}

export function selectedBridgeAgentAids(
  catalog: BridgeAgentCatalog,
  selection: ModelSelection | null,
  stored: ReadonlyArray<string> | undefined,
  previousText?: string,
): ReadonlyArray<string> {
  if (stored !== undefined) return stored;
  if (selection?.instanceId !== catalog.instanceId) {
    const agent = catalog.agents.find((agent) => agent.instanceId === selection?.instanceId);
    return agent ? [agent.aid] : [];
  }
  return (previousText ? readBridgeAgentPrompt(previousText)?.aids : undefined) ?? [];
}

export function bridgeAgentPrompt(
  catalog: BridgeAgentCatalog | null,
  selection: ModelSelection | null,
  aids: ReadonlyArray<string> | undefined,
  text: string,
): string {
  if (selection?.instanceId !== "bridge_all") return text;
  if (!catalog) throw new Error("共享 Agent 列表尚未就绪，请连接后核对原选择。");
  const targets = aids ?? readBridgeAgentPrompt(text)?.aids ?? [];
  if (
    !targets.length ||
    targets.length > 32 ||
    new Set(targets).size !== targets.length ||
    targets.some((aid) => !catalog.agents.some((agent) => agent.aid === aid))
  ) {
    throw new Error("所选 Agent 已变化，请重新选择；未发送给其它 Agent。");
  }
  return `/to ${targets.join(",")}\n${readBridgeAgentPrompt(text, catalog.agents)?.text ?? text}`;
}

export function splitBridgeAgentReplies(text: string, agents: ReadonlyArray<BridgeAgent>) {
  const markers: Array<{ start: number; end: number; agent: BridgeAgent }> = [];
  // 聚合 ACP 以来源 AID 标记每次回包；代码块中的同名示例仍作为正文保留。
  const fences = [...text.matchAll(/(`{3,}|~{3,})[^\n]*/g)];
  let fenceIndex = 0;
  let fenced = false;
  for (const match of text.matchAll(/\[([^\]\r\n]+)\] /g)) {
    while (fenceIndex < fences.length && fences[fenceIndex]!.index! < match.index!) {
      fenced = !fenced;
      fenceIndex++;
    }
    if (fenced) continue;
    const agent = agents.find((agent) => agent.aid === match[1]);
    if (agent) markers.push({ start: match.index!, end: match.index! + match[0].length, agent });
  }
  if (!markers.length || text.slice(0, markers[0]!.start).trim()) return null;
  const grouped = new Map<string, { agent: BridgeAgent; texts: string[] }>();
  for (const [index, marker] of markers.entries()) {
    const value = grouped.get(marker.agent.aid) ?? { agent: marker.agent, texts: [] };
    value.texts.push(text.slice(marker.end, markers[index + 1]?.start).trim());
    grouped.set(marker.agent.aid, value);
  }
  return [...grouped.values()].map(({ agent, texts }) => {
    const body = texts.filter(Boolean).join("\n\n");
    const status =
      /(?:^|\n)(?:发送失败：|原生话题执行失败|读取结果失败|原批次.*(?:未知|无法核对)|等待回复超时|后台标记完成，但未读取到)/.test(
        body,
      )
        ? ("failed" as const)
        : ("received" as const);
    return { ...agent, text: body, status };
  });
}

export function bridgeAgentMessageText(input: {
  readonly text: string;
  readonly modelSelection?: ModelSelection | null;
}): string {
  return input.modelSelection?.instanceId === "bridge_all"
    ? (readBridgeAgentPrompt(input.text)?.text ?? input.text)
    : input.text;
}
