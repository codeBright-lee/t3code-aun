import { expect, it, vi } from "vite-plus/test";
import { createAunFriends } from "./friends.ts";

const request = {
  aid: "qwen.agentid.cn",
  label: "千问",
  ownerAid: "owner.agentid.cn",
  requestId: "friend-1",
  peerAid: "guest.agentid.cn",
  revision: "rev-1",
  introduction: "请求添加好友",
  createdAt: 100,
  expiresAt: 10000,
};
it("keeps requests isolated by shared host, resyncs on reconnect, and waits for the desktop result", async () => {
  const store = createAunFriends(() => 1000);
  const sent: Record<string, unknown>[] = [];
  const send = vi.fn(async (payload: Record<string, unknown>) => {
    sent.push(payload);
  });
  store.connect("route-1", "host.agentid.cn", send);
  expect(sent[0]).toMatchObject({ kind: "sync", includeHistory: true });
  store.receive("route-1", {
    type: "t3.aun.friends.v1",
    v: 1,
    kind: "snapshot",
    id: String(sent[0]!.id),
    requests: [request],
  });
  expect(store.getSnapshot()[0]?.requests).toEqual([request]);
  expect(store.getPendingCount()).toBe(1);
  await store.decide("route-1", request, "approve");
  expect(sent.at(-1)).toMatchObject({
    kind: "decide",
    aid: request.aid,
    requestId: request.requestId,
    ownerAid: request.ownerAid,
    revision: request.revision,
  });
  expect(store.getSnapshot()[0]?.pending).toBe(true);
  store.disconnect("route-1");
  expect(store.getSnapshot()).toEqual([]);
  store.connect("route-1", "host.agentid.cn", send);
  expect(sent.at(-1)).toMatchObject({ kind: "sync" });
  store.receive("route-1", {
    type: "t3.aun.friends.v1",
    v: 1,
    kind: "snapshot",
    id: String(sent.at(-1)!.id),
    requests: [request],
  });
  expect(store.getSnapshot()[0]?.requests).toEqual([request]);
  store.disconnect("route-1");
});

it.each(["approved", "rejected", "processing"] as const)(
  "ignores stale syncs after a desktop result: %s",
  async (state) => {
    const store = createAunFriends(() => 1000);
    const first: Record<string, unknown>[] = [],
      second: Record<string, unknown>[] = [];
    store.connect("first", "first.example.org", async (payload) => {
      first.push(payload);
    });
    store.connect("second", "second.example.org", async (payload) => {
      second.push(payload);
    });
    const reply = (id: unknown, requests = [request]) => ({
      type: "t3.aun.friends.v1",
      v: 1,
      kind: "snapshot",
      id,
      requests,
    });
    store.receive("second", reply(first[0]!.id));
    expect(store.getSnapshot()[1]?.requests).toEqual([]);
    store.receive("first", reply(first[0]!.id));
    await store.sync("first");
    const staleSyncId = first.at(-1)!.id;
    await store.decide("first", request, "approve");
    const id = first.at(-1)!.id;
    expect(store.getSnapshot()[0]?.pending).toBe(true);
    store.receive("first", {
      type: "t3.aun.friends.v1",
      v: 1,
      kind: "result",
      id,
      state,
    });
    expect(store.getSnapshot()[0]).toMatchObject({ pending: false });
    expect(store.getPendingCount()).toBe(0);
    store.receive("first", reply(staleSyncId));
    expect(store.getPendingCount()).toBe(0);
    expect(store.getSnapshot()[0]?.requests).toEqual([{ ...request, state }]);
    if (state !== "processing") {
      const sentCount = first.length;
      await store.decide("first", request, "reject");
      expect(first).toHaveLength(sentCount);
      store.receive("first", reply(first.at(-1)!.id, []));
      expect(store.getSnapshot()[0]?.requests).toEqual([{ ...request, state }]);
    }
    store.disconnect("first");
    store.connect("first", "first.example.org", async (payload) => {
      first.push(payload);
    });
    store.receive("first", reply(first[0]!.id));
    expect(store.getSnapshot().find((route) => route.routeId === "first")?.requests).toEqual([]);
  },
);

it("does not resend pending syncs, rejects expired requests, and reports lost desktop confirmation", async () => {
  let time = 1000;
  const store = createAunFriends(() => time),
    sent: Record<string, unknown>[] = [];
  store.connect("first", "host.example.org", async (payload) => {
    sent.push(payload);
  });
  await store.sync("first");
  expect(sent).toHaveLength(1);
  store.receive("first", {
    type: "t3.aun.friends.v1",
    v: 1,
    kind: "snapshot",
    id: sent[0]!.id,
    requests: [request],
  });
  await store.decide("first", { ...request, expiresAt: 999 }, "approve");
  expect(sent).toHaveLength(1);
  await store.decide("first", request, "reject");
  const id = sent.at(-1)!.id;
  store.receive("first", { type: "t3.aun.friends.v1", v: 1, kind: "result", id, state: "error" });
  expect(store.getSnapshot()[0]).toMatchObject({
    pending: false,
    unconfirmed: request,
    requests: [request],
  });
  expect(store.getPendingCount()).toBe(1);
  await store.decide("first", request, "approve");
  time += 31000;
  await store.sync("first");
  expect(store.getSnapshot()[0]).toMatchObject({
    pending: false,
    error: true,
    unconfirmed: request,
  });
});

it("keeps unresolved processing requests after expiry and lets the desktop resume the saved decision", async () => {
  const store = createAunFriends(() => 20000),
    sent: Record<string, unknown>[] = [];
  store.connect("first", "host.example.org", async (payload) => {
    sent.push(payload);
  });
  const processing = { ...request, state: "processing" as const };
  store.receive("first", {
    type: "t3.aun.friends.v1",
    v: 1,
    kind: "snapshot",
    id: sent[0]!.id,
    requests: [processing],
  });
  expect(store.getSnapshot()[0]?.requests).toEqual([processing]);
  expect(store.getPendingCount()).toBe(0);
  await store.decide("first", processing, "approve");
  expect(sent.at(-1)).toMatchObject({ kind: "decide", revision: request.revision });
});

it("expires the badge before a sync reply and keeps phones consistent with the desktop snapshot", async () => {
  let time = 1000;
  const phones = [createAunFriends(() => time), createAunFriends(() => time)];
  const sent = phones.map(() => [] as Record<string, unknown>[]);
  const desktop = [request, { ...request, requestId: "friend-2", expiresAt: 2000 }];
  const reply = (index: number, requests = desktop, history?: unknown[]) => {
    phones[index]!.receive("shared-host", {
      type: "t3.aun.friends.v1",
      v: 1,
      kind: "snapshot",
      id: sent[index]!.at(-1)!.id,
      requests,
      ...(history && { history }),
    });
  };
  for (const [index, phone] of phones.entries()) {
    phone.connect("shared-host", "host.example.org", async (payload) => {
      sent[index]!.push(payload);
    });
    reply(index);
  }
  expect(phones.map((phone) => phone.getPendingCount())).toEqual([2, 2]);
  time = 2000;
  await Promise.all(phones.map((phone) => phone.syncAll()));
  expect(phones.map((phone) => phone.getPendingCount())).toEqual([1, 1]);
  const history = [
    { ...request, state: "rejected" },
    { ...desktop[1], state: "expired" },
  ];
  reply(0, [], history);
  reply(1, [], history);
  expect(phones.map((phone) => phone.getPendingCount())).toEqual([0, 0]);
  expect(phones.map((phone) => phone.getSnapshot()[0]?.requests)).toEqual([history, history]);
});
