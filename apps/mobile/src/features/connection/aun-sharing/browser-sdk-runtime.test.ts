import { describe, expect, it, vi } from "vite-plus/test";

import { createBrowserAunRuntime } from "./browser-sdk-runtime";

function setup() {
  const identity = {
    aid: "phone.example.net",
    deviceId: "phone-device",
    isPrivateKeyValid: () => true,
  };
  const load = vi.fn(async () => ({ ok: true as const, data: { aid: identity } }));
  const register = vi.fn(async () => ({ ok: true as const, data: { registered: true as const } }));
  const handlers = new Map<string, (message: unknown) => void>();
  const sdk = {
    connect: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    call: vi.fn(async () => ({ storage: "volatile" })),
    bindOwneraid: vi.fn(async () => ({ status: "completed" })),
    checkOwnershipConsensus: vi.fn(async () => ({
      status: "consensus",
      owner_aid: "linux.example.net",
      sub_aid: identity.aid,
    })),
    on: (event: string, handler: (message: unknown) => void) => {
      handlers.set(event, handler);
      return {
        unsubscribe: () => {
          handlers.delete(event);
        },
      };
    },
  };
  const createClient = vi.fn(() => sdk);
  const post = vi.fn();
  const runtime = createBrowserAunRuntime({ store: { load, register }, createClient, post });
  return { runtime, load, register, handlers, sdk, createClient, post, identity };
}

describe("AUN browser SDK adapter", () => {
  it("connects the loaded private identity and sends the actual device binding", async () => {
    const { runtime, sdk, post, identity } = setup();
    await runtime.command({ id: 1, op: "connect", aid: identity.aid });
    expect(sdk.connect).toHaveBeenCalledWith({
      connect_mode: "immediate",
      auto_reconnect: true,
      connection_kind: "long",
    });
    expect(post).toHaveBeenLastCalledWith({
      type: "result",
      id: 1,
      value: { aid: identity.aid, deviceId: identity.deviceId },
    });
  });

  it("forwards only verified V2 sender context, independently of payload fields", async () => {
    const { runtime, handlers, post } = setup();
    await runtime.command({ id: 1, op: "connect", aid: "phone.example.net" });
    post.mockClear();
    const message = {
      from: "linux.example.net",
      sender_device_id: "linux-device",
      encrypted: true,
      e2ee: { version: "v2" },
      payload: { type: "t3.network.v1", from: "forged.example.net" },
    };
    const receive = handlers.get("message.received")!;
    receive({ ...message, encrypted: false });
    receive({ ...message, e2ee: { version: "v1" } });
    receive({ ...message, sender_device_id: "" });
    receive(message);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({
      type: "message",
      fromAid: "linux.example.net",
      fromDeviceId: "linux-device",
      payload: message.payload,
    });
  });

  it("requires encrypted volatile delivery to the selected peer device", async () => {
    const { runtime, sdk, post } = setup();
    await runtime.command({ id: 1, op: "connect", aid: "phone.example.net" });
    const payload = { type: "t3.network.v1", stream: "stream-one" };
    await runtime.command({
      id: 2,
      op: "send",
      toAid: "linux.example.net",
      toDeviceId: "linux-device",
      payload,
    });
    expect(sdk.call).toHaveBeenCalledWith(
      "message.send",
      {
        to: "linux.example.net",
        device_id: "linux-device",
        payload,
        encrypt: true,
        ttl: 30,
        need_render: false,
      },
      { p2pRoute: "gateway" },
    );
    expect(post).toHaveBeenLastCalledWith({ type: "result", id: 2 });
  });

  it("fails closed when the gateway does not confirm volatile delivery", async () => {
    const { runtime, sdk, post } = setup();
    await runtime.command({ id: 1, op: "connect", aid: "phone.example.net" });
    sdk.call.mockResolvedValueOnce({ storage: "persistent" });
    await runtime.command({
      id: 2,
      op: "send",
      toAid: "linux.example.net",
      payload: { type: "t3.network.v1" },
    });
    expect(post).toHaveBeenLastCalledWith({
      type: "result",
      id: 2,
      error: "AUN gateway did not confirm volatile delivery",
    });
  });

  it("never replaces corrupt identity material by registering another identity", async () => {
    const { runtime, load, register, createClient, post } = setup();
    load.mockResolvedValueOnce({
      ok: false,
      error: { code: "PRIVATE_KEY_PARSE_ERROR", message: "private key could not be loaded" },
    } as never);
    await runtime.command({ id: 1, op: "connect", aid: "phone.example.net", createIdentity: true });
    expect(register).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
    expect(post).toHaveBeenLastCalledWith({
      type: "result",
      id: 1,
      error: "private key could not be loaded",
    });
  });

  it("registers an explicitly requested missing identity, then reloads it", async () => {
    const { runtime, load, register, sdk } = setup();
    load.mockResolvedValueOnce({
      ok: false,
      error: { code: "CERT_NOT_FOUND", message: "missing" },
    } as never);
    await runtime.command({
      id: 1,
      op: "connect",
      aid: "phone.example.net",
      ownerAid: "linux.example.net",
      createIdentity: true,
    });
    expect(register).toHaveBeenCalledWith("phone.example.net", {
      type: "agent",
      owner: "linux.example.net",
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(sdk.connect).toHaveBeenCalledTimes(1);
  });

  it("invalidates an in-flight identity load when closed", async () => {
    const { runtime, load, createClient, identity } = setup();
    let finish!: (value: Awaited<ReturnType<typeof load>>) => void;
    let started!: () => void;
    const loading = new Promise<void>((resolve) => {
      started = resolve;
    });
    load.mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const connecting = runtime.command({ id: 1, op: "connect", aid: identity.aid });
    await loading;
    await runtime.command({ id: 2, op: "close" });
    finish({ ok: true, data: { aid: identity } });
    await connecting;
    expect(createClient).not.toHaveBeenCalled();
  });

  it("allows a new connection after closing a previous connection whose key load is still pending", async () => {
    const { runtime, load, identity, post } = setup();
    let finish!: (value: Awaited<ReturnType<typeof load>>) => void;
    let started!: () => void;
    const loading = new Promise<void>((resolve) => {
      started = resolve;
    });
    load.mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const first = runtime.command({ id: 1, op: "connect", aid: identity.aid });
    await loading;
    await runtime.command({ id: 2, op: "close" });
    await runtime.command({ id: 3, op: "connect", aid: identity.aid });
    expect(post).toHaveBeenLastCalledWith({
      type: "result",
      id: 3,
      value: { aid: identity.aid, deviceId: identity.deviceId },
    });
    finish({ ok: true, data: { aid: identity } });
    await first;
    await runtime.close();
  });

  it("reports gateway state changes and removes SDK subscriptions on close", async () => {
    const { runtime, handlers, post, sdk } = setup();
    await runtime.command({ id: 1, op: "connect", aid: "phone.example.net" });
    handlers.get("state_change")!({ state: "reconnecting" });
    expect(post).toHaveBeenLastCalledWith({ type: "connection-state", connected: false });
    await runtime.command({ id: 2, op: "close" });
    expect(sdk.close).toHaveBeenCalledTimes(1);
    expect(handlers.size).toBe(0);
  });
});

it("waits for the selected host's encrypted owner acknowledgement and verifies consensus", async () => {
  const { runtime, handlers, sdk, post } = setup();
  await runtime.command({ id: 1, op: "connect", aid: "phone.example.net" });
  const ownershipId = "3a3fc8fb-7b18-4aa9-a7ce-84c568c4321e";
  let sent!: () => void;
  const sending = new Promise<void>((resolve) => {
    sent = resolve;
  });
  sdk.call.mockImplementation(async () => {
    sent();
    return { storage: "volatile" };
  });
  const enrolling = runtime.command({
    id: 2,
    op: "enroll",
    ownerAid: "linux.example.net",
    hostDeviceId: "linux-device",
    ownershipId,
  });
  await sending;
  const receive = handlers.get("message.received")!;
  const ack = {
    from: "linux.example.net",
    sender_device_id: "linux-device",
    encrypted: true,
    e2ee: { version: "v2" },
    payload: { type: "t3.aun.enroll.v1", action: "ready", ownershipId },
  };
  receive({ ...ack, from: "forged.example.net" });
  receive({ ...ack, sender_device_id: "wrong-device" });
  expect(post).not.toHaveBeenCalledWith({ type: "result", id: 2 });
  receive(ack);
  await enrolling;
  expect(sdk.bindOwneraid).toHaveBeenCalledWith("linux.example.net", { batchId: ownershipId });
  expect(sdk.checkOwnershipConsensus).toHaveBeenCalled();
  expect(post).toHaveBeenLastCalledWith({ type: "result", id: 2 });
  await runtime.close();
});
