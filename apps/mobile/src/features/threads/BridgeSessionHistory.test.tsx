import { EnvironmentId, ProjectId, ThreadId, type ServerConfig } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { BridgeSessionHistory } from "./BridgeSessionHistory";

const state = vi.hoisted(() => ({
  list: vi.fn(),
  importSession: vi.fn(),
  allowed: true,
  appState: "active",
  change: (_state: string) => {},
}));
const environmentId = EnvironmentId.make("desktop-246");
const config = {
  environment: { label: ".246" },
  settings: {
    providerInstances: Object.fromEntries(
      ["doubao", "workbuddy"].map((name) => [
        name,
        {
          driver: "acpRegistry",
          displayName: name === "doubao" ? "豆包" : "WorkBuddy",
          config: {
            source: "local",
            commandArgs: ["/bridge/desktop-acp.js", "--peer", `${name}.agentid.cn`],
          },
        },
      ]),
    ),
  },
  providers: ["doubao", "workbuddy"].map((instanceId) => ({
    instanceId,
    nativeSessions: { canList: true },
  })),
} as unknown as ServerConfig;
const projects = [
  { environmentId, id: ProjectId.make("project"), title: "AuN" },
] as unknown as EnvironmentProject[];
const session = {
  sessionId: "native-session",
  title: "昨天的讨论",
  cwd: "/project",
  additionalDirectories: [],
  updatedAt: null,
  importedThreadId: null,
};

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress: () => void;
    accessibilityLabel?: string;
    accessibilityState?: { expanded: boolean };
  }) => (
    <button
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  AppState: {
    get currentState() {
      return state.appState;
    },
    addEventListener: (_event: string, callback: (value: string) => void) => {
      state.change = callback;
      return {
        remove: () => {
          state.change = () => {};
        },
      };
    },
  },
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    loading,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    loading?: boolean;
    disabled?: boolean;
  }) => (
    <button disabled={disabled || loading} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../layout/workspace/ListFilterMenu", () => ({ ListFilterMenu: () => null }));
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => new Map([[environmentId, config]]),
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => state.allowed }));
vi.mock("../../state/server", () => ({
  serverEnvironment: { listAcpRegistrySessions: "list", importAcpRegistrySession: "import" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "list" ? state.list : state.importSession),
}));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  state.allowed = true;
  state.appState = "active";
  state.list
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { sessions: [session], nextCursor: null } });
  state.importSession.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { threadId: ThreadId.make("imported"), imported: true },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fixture() {
  const container = document.createElement("div");
  const root = createRoot(container);
  const open = vi.fn();
  const render = (visible = true) =>
    act(() =>
      root.render(
        <BridgeSessionHistory
          projects={projects}
          environmentIds={[environmentId]}
          visible={visible}
          onOpenThread={open}
        />,
      ),
    );
  const click = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find(
      (button) =>
        button.textContent?.includes(label) || button.getAttribute("aria-label") === label,
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  return { container, open, render, click, close: () => act(() => root.unmount()) };
}

it("shows two agent groups, imports into the selected environment/project, then reopens without importing twice", async () => {
  const f = fixture();
  try {
    f.render();
    expect(f.container.textContent).toContain(".246");
    expect(f.container.textContent).not.toContain("豆包");
    expect(f.container.textContent).not.toContain("WorkBuddy");
    await f.click(".246");
    expect(f.container.textContent).toContain("豆包");
    expect(f.container.textContent).toContain("WorkBuddy");
    expect(state.list).not.toHaveBeenCalled();
    await f.click("豆包");
    expect(state.list.mock.calls[0]![0]).toEqual({
      environmentId,
      input: { instanceId: "doubao", projectId: "project" },
    });
    expect(f.container.textContent).toContain("昨天的讨论");
    await f.click("昨天的讨论");
    expect(state.importSession.mock.calls[0]![0]).toEqual({
      environmentId,
      input: {
        instanceId: "doubao",
        projectId: "project",
        sessionId: "native-session",
        title: "昨天的讨论",
      },
    });
    expect(f.open).toHaveBeenCalledWith({ environmentId, threadId: "imported" });
    await f.click("昨天的讨论");
    expect(state.importSession).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});

it("refreshes only an expanded foreground group, stops hidden polling, and follows the next-page cursor", async () => {
  const f = fixture();
  try {
    state.list.mockResolvedValueOnce({
      _tag: "Success",
      value: { sessions: [session], nextCursor: "page2" },
    });
    f.render();
    await f.click(".246");
    await f.click("豆包");
    state.list.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        sessions: [{ ...session, sessionId: "second", title: "更早的讨论" }],
        nextCursor: null,
      },
    });
    await f.click("Next page");
    expect(state.list.mock.calls[1]![0].input.cursor).toBe("page2");
    expect(f.container.textContent).toContain("更早的讨论");
    expect(f.container.textContent).not.toContain("昨天的讨论");
    state.appState = "background";
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(state.list).toHaveBeenCalledTimes(2);
    state.appState = "active";
    await act(async () => {
      state.change("active");
    });
    expect(state.list).toHaveBeenCalledTimes(3);
    await f.click(".246");
    expect(f.container.textContent).not.toContain("豆包");
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(state.list).toHaveBeenCalledTimes(3);
    await f.click(".246");
    expect(f.container.textContent).toContain("豆包");
    expect(f.container.textContent).not.toContain("更早的讨论");
    await f.click("WorkBuddy");
    expect(state.list).toHaveBeenCalledTimes(4);
    f.render(false);
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(state.list).toHaveBeenCalledTimes(4);
  } finally {
    f.close();
  }
});

it("does not expose history without read access and does not open a pending-history import as complete", async () => {
  const f = fixture();
  try {
    state.allowed = false;
    f.render();
    expect(f.container.textContent).toBe("");
    state.allowed = true;
    state.list.mockResolvedValue({
      _tag: "Success",
      value: {
        sessions: [{ ...session, importedThreadId: "partial", nativeHistoryPending: true }],
        nextCursor: null,
      },
    });
    f.render();
    await f.click(".246");
    await f.click("WorkBuddy");
    await f.click("昨天的讨论");
    expect(state.importSession).toHaveBeenCalledTimes(1);
    expect(f.open).toHaveBeenCalledWith({ environmentId, threadId: "imported" });
  } finally {
    f.close();
  }
});
