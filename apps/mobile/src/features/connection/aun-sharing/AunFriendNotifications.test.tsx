import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { createAunFriends } from "@t3tools/network-aun/client/friends";
import type { AunFriendRequest } from "@t3tools/contracts";

const harness = vi.hoisted(() => ({
  friends: undefined as ReturnType<typeof createAunFriends> | undefined,
}));
vi.mock("./service", () => ({
  get aunFriends() {
    return harness.friends;
  },
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/Sheet", () => ({
  Sheet: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../../components/ui/ListSection", () => ({
  ListSection: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../../components/ui/ListRowLayout", () => ({
  ListRowLayout: ({ label }: { label: string }) => label,
}));
vi.mock("../../../components/ui/RowPressable", () => ({
  RowPressable: ({
    onPress,
    children,
    accessibilityLabel,
  }: {
    onPress: () => void;
    children: ReactNode;
    accessibilityLabel: string;
  }) => (
    <button onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button onClick={onPress} disabled={disabled}>
      {label}
    </button>
  ),
}));

import { AunFriendNotifications } from "./AunFriendNotifications";

it("shows pending requests newest first across desktops and keeps an expanded row through refresh", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = 1_800_000_000_000;
  const friends = createAunFriends(() => now);
  harness.friends = friends;
  const sent: Record<string, unknown>[] = [];
  const request = {
    aid: "target.example.org",
    label: "DSH",
    ownerAid: "owner.example.org",
    requestId: "request-1",
    peerAid: "guest.example.org",
    revision: "revision-1",
    introduction: "First request",
    createdAt: now - 3,
    expiresAt: now + 60000,
  };
  const other = {
    ...request,
    requestId: "request-2",
    peerAid: "other.example.org",
    introduction: "Second request",
    createdAt: now - 1,
  };
  const middle = {
    ...request,
    requestId: "request-3",
    peerAid: "middle.example.org",
    createdAt: now - 2,
  };
  const processing = {
    ...request,
    requestId: "request-4",
    peerAid: "processing.example.org",
    createdAt: now,
    state: "processing" as const,
  };
  const connect = (host: string) =>
    friends.connect(host, `${host}.example.org`, async (payload) => {
      sent.push({ ...payload, host });
    });
  const snapshot = (host: string, requests: AunFriendRequest[]) =>
    friends.receive(host, {
      type: "t3.aun.friends.v1",
      v: 1,
      kind: "snapshot",
      id: sent.findLast((message) => message.host === host && message.kind === "sync")!.id,
      requests,
    });
  connect("host");
  connect("other-host");
  snapshot("host", [request, processing, other]);
  snapshot("other-host", [middle]);
  const container = document.createElement("div");
  const root = createRoot(container);
  const buttons = () => [...container.querySelectorAll("button")];
  const click = async (label: string) => {
    const button = buttons().find((button) => button.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  try {
    await act(async () => root.render(<AunFriendNotifications onClose={() => {}} />));
    expect(
      buttons()
        .slice(0, 4)
        .map((button) => button.textContent),
    ).toEqual([other.peerAid, middle.peerAid, request.peerAid, processing.peerAid]);
    expect(container.textContent).not.toContain(request.introduction);
    await click(request.peerAid);
    expect(container.textContent).toContain(request.introduction);
    await act(async () => snapshot("host", [request, processing, other]));
    expect(container.textContent).toContain(request.introduction);
    await click(other.peerAid);
    expect(container.textContent).not.toContain(request.introduction);
    expect(container.textContent).toContain(other.introduction);
    await click("同意");
    expect(sent.at(-1)).toMatchObject({ kind: "decide", requestId: other.requestId });
    expect(buttons().find((button) => button.textContent === "同意")?.disabled).toBe(true);
    await act(async () =>
      friends.receive("host", {
        type: "t3.aun.friends.v1",
        v: 1,
        kind: "result",
        id: sent.at(-1)!.id,
        state: "approved",
      }),
    );
    expect(buttons().find((button) => button.textContent === other.peerAid)?.ariaLabel).toContain(
      "Approved",
    );
    expect(buttons().find((button) => button.textContent === "同意")).toBeUndefined();
    expect(buttons().find((button) => button.textContent === "拒绝")).toBeUndefined();
    expect(container.textContent).toContain(request.peerAid);
    expect(friends.getPendingCount()).toBe(2);
  } finally {
    await act(async () => root.unmount());
    friends.disconnect("host");
    friends.disconnect("other-host");
    vi.unstubAllGlobals();
  }
});
