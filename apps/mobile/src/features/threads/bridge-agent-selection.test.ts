import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  readBridgeAgentCatalog,
  readBridgeAgents,
  bridgeAgentPrompt,
  readBridgeAgentPrompt,
  splitBridgeAgentReplies,
  selectedBridgeAgentAids,
  bridgeAgentSelectionBadge,
} from "./bridge-agent-selection";

import {
  bridgeAgentGroup,
  bridgeGroupTargets,
  prepareBridgeGroupMessage,
} from "./bridge-agent-group";

const peers = ["doubao246.agentid.cn", "qw246.agentid.cn"];
const instance = (args: string[], displayName: string) => ({
  driver: ProviderDriverKind.make("acpRegistry"),
  enabled: true,
  displayName,
  config: {
    source: "local",
    commandPath: "node.exe",
    commandArgs: ["C:\\bridge\\node\\desktop-acp.js", ...args],
  },
});
const settings = {
  providerInstances: {
    bridge_all: instance(["--peers", peers.join(",")], "全部桌面 Agent"),
    bridge_doubao: instance(["--peer", peers[0]!], "豆包"),
    bridge_qwen: instance(["--peer", peers[1]!], "千问办公"),
  },
};
const selection = { instanceId: ProviderInstanceId.make("bridge_all"), model: "default" };

describe("共享桌面多 Agent", () => {
  it("保存独立成员身份和发送目标，不把正文变成路由指令", () => {
    const catalog = readBridgeAgentCatalog(settings)!;
    const group = bridgeAgentGroup(catalog, selection, peers, ThreadId.make("group"), "正文");
    expect(group?.text).toBe("正文");
    expect(group?.groupMembers.map((member) => member.modelSelection.instanceId)).toEqual([
      "bridge_doubao",
      "bridge_qwen",
    ]);
    expect(group?.groupTargets).toEqual(group!.groupMembers.map((member) => member.threadId));
    expect(bridgeGroupTargets(group!.groupMembers, [group!.groupMembers[0]!.threadId])).toEqual([
      group!.groupMembers[0]!.threadId,
    ]);
    expect(() => bridgeGroupTargets(group!.groupMembers, [ThreadId.make("other")])).toThrow();
    expect(() => bridgeGroupTargets(group!.groupMembers, [])).toThrow();
    expect(() =>
      bridgeAgentGroup(catalog, selection, ["removed.agentid.cn"], ThreadId.make("group"), "正文"),
    ).toThrow();
  });
  it("只从真实 ACP 参数读取成员，不按显示名猜测路由", () => {
    expect(
      readBridgeAgentCatalog(settings)?.agents.map(({ aid, label }) => ({ aid, label })),
    ).toEqual([
      { aid: peers[0], label: "豆包" },
      { aid: peers[1], label: "千问办公" },
    ]);
    expect(
      readBridgeAgentCatalog({
        providerInstances: {
          ...settings.providerInstances,
          bridge_all: {
            ...settings.providerInstances.bridge_all,
            config: { commandArgs: ["other.js", "--peers", peers.join(",")] },
          },
        },
      }),
    ).toBeNull();
  });
  it("只发送选中的目标，失效目标不能退回全组广播", () => {
    const catalog = readBridgeAgentCatalog(settings)!;
    expect(bridgeAgentPrompt(catalog, selection, [peers[1]!], "正文")).toBe(
      `/to ${peers[1]}\n正文`,
    );
    expect(() => bridgeAgentPrompt(catalog, selection, [], "正文")).toThrow();
    expect(() => bridgeAgentPrompt(catalog, selection, ["unknown.agentid.cn"], "正文")).toThrow();
    expect(
      bridgeAgentPrompt(
        catalog,
        { ...selection, instanceId: ProviderInstanceId.make("bridge_qwen") },
        peers,
        "正文",
      ),
    ).toBe("正文");
    expect(bridgeAgentPrompt(catalog, selection, peers, `/to ${peers[0]}\n正文`)).toBe(
      `/to ${peers.join(",")}\n正文`,
    );
  });
  it("为群组保留原文并把无效收件人作为发送错误返回", () => {
    const catalog = readBridgeAgentCatalog(settings)!;
    const group = bridgeAgentGroup(catalog, selection, peers, ThreadId.make("group"), "正文");
    expect(
      prepareBridgeGroupMessage(catalog, selection, peers, "正文", group!.groupMembers, [
        group!.groupMembers[0]!.threadId,
      ]),
    ).toEqual({
      _tag: "Success",
      outgoingText: "正文",
      groupTargets: [group!.groupMembers[0]!.threadId],
    });
    expect(
      prepareBridgeGroupMessage(catalog, selection, peers, "正文", group!.groupMembers, [
        ThreadId.make("removed-member"),
      ])._tag,
    ).toBe("Failure");
  });
  it("重开会话时恢复上轮子集，不扩大为全部 Agent", () => {
    const catalog = readBridgeAgentCatalog(settings)!;
    expect(
      selectedBridgeAgentAids(catalog, selection, undefined, `/to ${peers[1]}\n上轮正文`),
    ).toEqual([peers[1]]);
    expect(
      selectedBridgeAgentAids(catalog, selection, [peers[0]!], `/to ${peers[1]}\n上轮正文`),
    ).toEqual([peers[0]]);
    expect(() => bridgeAgentPrompt(null, selection, [peers[0]!], "正文")).toThrow();
  });
  it("新草稿未选择目标时不默认发送给桌面全部成员", () => {
    const catalog = readBridgeAgentCatalog(settings)!;
    expect(selectedBridgeAgentAids(catalog, selection, undefined)).toEqual([]);
    expect(() => bridgeAgentPrompt(catalog, selection, undefined, "正文")).toThrow();
  });
  it("仅全部选中时显示全，部分选择显示多", () => {
    const catalog = readBridgeAgentCatalog(settings)!;
    expect(bridgeAgentSelectionBadge(catalog, [peers[0]!])).toBe("多");
    expect(bridgeAgentSelectionBadge(catalog, peers.toReversed())).toBe("全");
    expect(bridgeAgentSelectionBadge(catalog, [peers[0]!, peers[0]!])).toBe("多");
    expect(bridgeAgentSelectionBadge(catalog, [...peers, peers[0]!])).toBe("多");
    expect(bridgeAgentSelectionBadge(catalog, undefined)).toBe("多");
    expect(bridgeAgentSelectionBadge(catalog, [peers[0]!, "unknown.agentid.cn"])).toBe("多");
    const threeAgentCatalog = {
      ...catalog,
      agents: [
        ...catalog.agents,
        {
          aid: "third.agentid.cn",
          instanceId: ProviderInstanceId.make("bridge_third"),
          label: "第三个 Agent",
        },
      ],
    };
    expect(bridgeAgentSelectionBadge(threeAgentCatalog, peers)).toBe("多");
  });
  it("只隐藏合法组内定向指令，保留正文和未知命令", () => {
    const catalog = readBridgeAgentCatalog(settings)!;
    expect(readBridgeAgentPrompt(`/to ${peers.join(",")}\n第一行\n第二行`, catalog.agents)).toEqual(
      { aids: peers, text: "第一行\n第二行" },
    );
    expect(readBridgeAgentPrompt("/to external.agentid.cn\n正文", catalog.agents)).toBeNull();
  });
  it("交错回复按来源合并，单路错误保留成功结果", () => {
    const agents = readBridgeAgentCatalog(settings)!.agents;
    expect(
      splitBridgeAgentReplies(
        `[${peers[0]}] 第一段[${peers[1]}] 原生话题执行失败：未连接[${peers[0]}] 第二段[${peers[1]}] 发送失败：请核对此会话。`,
        agents,
      ),
    ).toEqual([
      { ...agents[0], text: "第一段\n\n第二段", status: "received" },
      {
        ...agents[1],
        text: "原生话题执行失败：未连接\n\n发送失败：请核对此会话。",
        status: "failed",
      },
    ]);
    expect(splitBridgeAgentReplies("普通回复 [demo] 内容", agents)).toBeNull();
    expect(
      splitBridgeAgentReplies(`[${peers[0]}] \`\`\`txt\n[${peers[1]}] 代码示例\n\`\`\``, agents),
    ).toHaveLength(1);
  });
});

it("独立共享 Agent 无需聚合模型也能列出历史分组", () => {
  expect(
    readBridgeAgents({
      providerInstances: { bridge_doubao: settings.providerInstances.bridge_doubao },
    }),
  ).toEqual([{ aid: peers[0], label: "豆包", instanceId: "bridge_doubao" }]);
  expect(readBridgeAgents(undefined)).toEqual([]);
  expect(
    readBridgeAgents({
      providerInstances: {
        disabled: { ...settings.providerInstances.bridge_doubao, enabled: false },
        invalid: instance(["--peer", "invalid"], "冒名豆包"),
        group: settings.providerInstances.bridge_all,
      },
    }),
  ).toEqual([]);
  expect(
    readBridgeAgents({
      providerInstances: {
        a: settings.providerInstances.bridge_doubao,
        b: settings.providerInstances.bridge_doubao,
      },
    }),
  ).toEqual([]);
});
