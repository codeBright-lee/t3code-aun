import { describe, expect, it, vi } from "vite-plus/test";

import { createBrowserAunRuntime } from "./browser-sdk-runtime";

const ROUTE_ID = "route-1";

function connectCommand(
  runtime: ReturnType<typeof createBrowserAunRuntime>,
  id: number,
  routeId = ROUTE_ID,
  input: Record<string, unknown> = {},
) {
  return runtime.command({
    id,
    routeId,
    op: "connect",
    aid: "phone.example.net",
    ownerAid: "linux.example.net",
    hostDeviceId: "linux-device",
    ...input,
  });
}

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
  it("shares one phone SDK client while routing messages to the matching host", async () => {
    const { runtime, handlers, post, createClient, identity } = setup();
    await runtime.command({
      id: 1,
      routeId: "route-239",
      op: "connect",
      aid: identity.aid,
      ownerAid: "linux-239.example.net",
      hostDeviceId: "host-239",
    });
    await runtime.command({
      id: 2,
      routeId: "route-246",
      op: "connect",
      aid: identity.aid,
      ownerAid: "linux-246.example.net",
      hostDeviceId: "host-246",
    });

    handlers.get("message.received")!({
      from: "linux-246.example.net",
      sender_device_id: "host-246",
      encrypted: true,
      e2ee: { version: "v2" },
      payload: { type: "t3.network.v1", stream: "route-246" },
    });

    expect(createClient).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({
      type: "message",
      routeId: "route-246",
      fromAid: "linux-246.example.net",
      fromDeviceId: "host-246",
      payload: { type: "t3.network.v1", stream: "route-246" },
    });
    await runtime.close();
  });

  it("connects the loaded private identity and sends the actual device binding", async () => {
    const { runtime, sdk, post, identity } = setup();
    await connectCommand(runtime, 1, ROUTE_ID, { aid: identity.aid });
    expect(sdk.connect).toHaveBeenCalledWith({
      connect_mode: "immediate",
      auto_reconnect: true,
      connection_kind: "long",
    });
    expect(post).toHaveBeenLastCalledWith({
      type: "result",
      id: 1,
      routeId: ROUTE_ID,
      value: { aid: identity.aid, deviceId: identity.deviceId },
    });
  });

  it.each(["t3.network.v1", "t3.aun.friends.v1"])(
    "forwards %s only from the verified V2 sender context",
    async (type) => {
      const { runtime, handlers, post } = setup();
      await connectCommand(runtime, 1);
      post.mockClear();
      const message = {
        from: "linux.example.net",
        sender_device_id: "linux-device",
        encrypted: true,
        e2ee: { version: "v2" },
        payload: { type, from: "forged.example.net" },
      };
      const receive = handlers.get("message.received")!;
      receive({ ...message, encrypted: false });
      receive({ ...message, e2ee: { version: "v1" } });
      receive({ ...message, sender_device_id: "" });
      receive(message);
      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith({
        type: "message",
        routeId: ROUTE_ID,
        fromAid: "linux.example.net",
        fromDeviceId: "linux-device",
        payload: message.payload,
      });
    },
  );

  it("requires encrypted volatile delivery to the selected peer device", async () => {
    const { runtime, sdk, post } = setup();
    await connectCommand(runtime, 1);
    const payload = { type: "t3.network.v1", stream: "stream-one" };
    await runtime.command({
      id: 2,
      routeId: ROUTE_ID,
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
    expect(post).toHaveBeenLastCalledWith({ type: "result", id: 2, routeId: ROUTE_ID });
  });

  it("fails closed when the gateway does not confirm volatile delivery", async () => {
    const { runtime, sdk, post } = setup();
    await connectCommand(runtime, 1);
    sdk.call.mockResolvedValueOnce({ storage: "persistent" });
    await runtime.command({
      id: 2,
      routeId: ROUTE_ID,
      op: "send",
      toAid: "linux.example.net",
      toDeviceId: "linux-device",
      payload: { type: "t3.network.v1" },
    });
    expect(post).toHaveBeenLastCalledWith({
      type: "result",
      id: 2,
      routeId: ROUTE_ID,
      error: "AUN gateway did not confirm volatile delivery",
    });
  });

  it("never replaces corrupt identity material by registering another identity", async () => {
    const { runtime, load, register, createClient, post } = setup();
    load.mockResolvedValueOnce({
      ok: false,
      error: { code: "PRIVATE_KEY_PARSE_ERROR", message: "private key could not be loaded" },
    } as never);
    await connectCommand(runtime, 1, ROUTE_ID, { createIdentity: true });
    expect(register).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
    expect(post).toHaveBeenLastCalledWith({
      type: "result",
      id: 1,
      routeId: ROUTE_ID,
      error: "private key could not be loaded",
    });
  });

  it.each([
    { createIdentity: true },
    { createIdentity: false, ownershipId: "3a3fc8fb-7b18-4aa9-a7ce-84c568c4321e" },
  ])(
    "registers a missing identity during initial setup or an interrupted QR enrollment: %j",
    async (input) => {
      const { runtime, load, register, sdk } = setup();
      load.mockResolvedValueOnce({
        ok: false,
        error: { code: "CERT_NOT_FOUND", message: "missing" },
      } as never);
      await connectCommand(runtime, 1, ROUTE_ID, input);
      expect(register).toHaveBeenCalledWith("phone.example.net", {
        type: "agent",
        owner: "linux.example.net",
      });
      expect(load).toHaveBeenCalledTimes(2);
      expect(sdk.connect).toHaveBeenCalledTimes(1);
    },
  );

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
    const connecting = connectCommand(runtime, 1, ROUTE_ID, { aid: identity.aid });
    await loading;
    await runtime.command({ id: 2, routeId: ROUTE_ID, op: "close" });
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
    const first = connectCommand(runtime, 1, ROUTE_ID, { aid: identity.aid });
    await loading;
    await runtime.command({ id: 2, routeId: ROUTE_ID, op: "close" });
    await connectCommand(runtime, 3, ROUTE_ID, { aid: identity.aid });
    expect(post).toHaveBeenLastCalledWith({
      type: "result",
      id: 3,
      routeId: ROUTE_ID,
      value: { aid: identity.aid, deviceId: identity.deviceId },
    });
    finish({ ok: true, data: { aid: identity } });
    await first;
    await runtime.command({
      id: 4,
      routeId: ROUTE_ID,
      op: "send",
      toAid: "linux.example.net",
      toDeviceId: "linux-device",
      payload: { type: "t3.network.v1" },
    });
    expect(post).toHaveBeenLastCalledWith({ type: "result", id: 4, routeId: ROUTE_ID });
    await runtime.close();
  });

  it("reports gateway state changes and removes SDK subscriptions on close", async () => {
    const { runtime, handlers, post, sdk } = setup();
    await connectCommand(runtime, 1);
    handlers.get("state_change")!({ state: "reconnecting" });
    expect(post).toHaveBeenLastCalledWith({
      type: "connection-state",
      routeId: ROUTE_ID,
      connected: false,
    });
    await runtime.command({ id: 2, routeId: ROUTE_ID, op: "close" });
    expect(sdk.close).toHaveBeenCalledTimes(1);
    expect(handlers.size).toBe(0);
  });
});

it("waits for the selected host's encrypted owner acknowledgement and verifies consensus", async () => {
  const { runtime, handlers, sdk, post } = setup();
  await connectCommand(runtime, 1);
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
    routeId: ROUTE_ID,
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
  expect(post).not.toHaveBeenCalledWith({ type: "result", id: 2, routeId: ROUTE_ID });
  receive(ack);
  await enrolling;
  expect(sdk.bindOwneraid).toHaveBeenCalledWith("linux.example.net", { batchId: ownershipId });
  expect(sdk.checkOwnershipConsensus).toHaveBeenCalled();
  expect(post).toHaveBeenLastCalledWith({ type: "result", id: 2, routeId: ROUTE_ID });
  await runtime.close();
});
