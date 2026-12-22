import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  deriveGroupMemberMessageId,
} from "@t3tools/contracts";

const mocks = vi.hoisted(() => ({
  details: new Map<string, object>(),
  copy: vi.fn(async (_text: string) => {}),
  share: vi.fn(async (_content: { message: string }) => ({})),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    disabled,
  }: {
    children?: ReactNode;
    onPress: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  Share: { share: mocks.share },
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: mocks.copy }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: vi.fn(async () => {}),
  selectionAsync: vi.fn(async () => {}),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../lib/clock", () => ({ useDeadlinePassed: () => false }));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ buttonSize: 48, smallIconSize: 16 }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: (value: unknown) => value }));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    threadAtom: ({ threadId }: { threadId: string }) => mocks.details.get(threadId),
    pendingRequestsAtom: () => ({ approvals: [], userInputs: [] }),
  },
  threadEnvironment: { interruptTurn: {}, cancelQueuedRun: {} },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => false,
  readEnvironmentScope: () => false,
}));
vi.mock("./PendingApprovalCard", () => ({ PendingApprovalCard: () => null }));
vi.mock("./BridgeGroupMemberInput", () => ({ BridgeGroupMemberInput: () => null }));

import { BridgeAgentReplyCards } from "./BridgeAgentReplyCards";
import { BridgeThreadGroupCards } from "./BridgeThreadGroupCards";

it.each(["legacy", "group"] as const)(
  "copies and shares only the selected %s card's current answer",
  async (layout) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.copy.mockClear();
    mocks.share.mockClear();
    mocks.details.clear();
    const container = document.createElement("div");
    const root = createRoot(container);
    const agents = ["豆包", "Workbuddy", "Waiting"].map((label, index) => ({
      aid: `agent-${index}.agentid.cn`,
      label,
      instanceId: ProviderInstanceId.make(`bridge_${index}`),
    }));
    const members = agents.map((agent) => ({
      threadId: ThreadId.make(agent.aid),
      label: agent.label,
      modelSelection: { instanceId: agent.instanceId, model: "default" },
    }));
    const messageId = MessageId.make("broadcast");
    const render = (texts: ReadonlyArray<string>) => {
      for (const [index, member] of members.entries()) {
        mocks.details.set(member.threadId, {
          projection: {
            runs: [
              {
                id: `run-${index}`,
                userMessageId: deriveGroupMemberMessageId(messageId, member.threadId),
                status: "running",
              },
            ],
            turnItems: [
              {
                type: "assistant_message",
                runId: `run-${index}`,
                text: texts[index],
                streaming: true,
              },
            ],
          },
        });
      }
      return layout === "legacy" ? (
        <BridgeAgentReplyCards
          agents={agents}
          replies={agents.map((agent, index) => ({
            ...agent,
            text: texts[index]!,
            status: "received",
          }))}
          active
          renderReply={(text) => <p>{text}</p>}
        />
      ) : (
        <BridgeThreadGroupCards
          environmentId={EnvironmentId.make("environment")}
          threadId={ThreadId.make("group")}
          messageId={messageId}
          members={members}
          targets={members.map((member) => member.threadId)}
          renderReply={(text) => <p>{text}</p>}
        />
      );
    };
    try {
      await act(async () => root.render(render(["**豆包回答**\n第一段", "Workbuddy 回答", "  "])));
      expect(container.querySelectorAll('button[aria-label="Copy message"]')).toHaveLength(2);
      expect(container.querySelectorAll('button[aria-label="Share response"]')).toHaveLength(2);
      await act(async () =>
        (
          container.querySelectorAll('button[aria-label="Copy message"]')[1] as HTMLButtonElement
        ).click(),
      );
      expect(mocks.copy).toHaveBeenLastCalledWith("Workbuddy 回答");
      await act(async () =>
        (
          container.querySelectorAll('button[aria-label="Share response"]')[0] as HTMLButtonElement
        ).click(),
      );
      expect(mocks.share).toHaveBeenLastCalledWith({ message: "**豆包回答**\n第一段" });
      await act(async () =>
        root.render(render(["**豆包回答**\n第一段\n第二段", "Workbuddy 回答", ""])),
      );
      await act(async () =>
        (
          container.querySelector('button[aria-label="Share response"]') as HTMLButtonElement
        ).click(),
      );
      expect(mocks.share).toHaveBeenLastCalledWith({ message: "**豆包回答**\n第一段\n第二段" });
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);
