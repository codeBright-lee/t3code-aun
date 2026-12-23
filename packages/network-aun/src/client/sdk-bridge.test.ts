import { describe, expect, it, vi } from "vite-plus/test";

import { createMobileAunClient, parseAunHostMessage } from "./sdk-bridge.ts";

const routeId = "route-1";
const connectInput = (
  input: { routeId?: string; aid?: string; createIdentity?: boolean } = {},
) => ({
  routeId,
  aid: "phone.example.net",
  ownerAid: "linux.example.net",
  hostDeviceId: "linux-device",
  ...input,
});

describe("AUN Android SDK bridge", () => {
  it("WebView 重建就绪后通知路由恢复，忽略旧实例和重复就绪事件", () => {
    const client = createMobileAunClient();
    const restored = vi.fn();
    client.subscribe(restored);
    const previous = client.attach(() => {});
    client.receive(JSON.stringify({ type: "host-ready" }), previous);
    expect(restored).toHaveBeenCalledExactlyOnceWith(undefined);

    client.detach(undefined, previous);
    restored.mockClear();
    const current = client.attach(() => {});
    client.receive(JSON.stringify({ type: "host-ready" }), previous);
    expect(restored).not.toHaveBeenCalled();
    client.receive(JSON.stringify({ type: "host-ready" }), current);
    client.receive(JSON.stringify({ type: "host-ready" }), current);
    expect(restored).toHaveBeenCalledExactlyOnceWith(undefined);
    client.detach();
  });

  it("waits for its local WebView before sending a connection request", async () => {
    const client = createMobileAunClient();
    const connecting = client.connect(connectInput({ createIdentity: true }));
    const hostKey = client.getSnapshot().hostKey;
    const post = vi.fn();
    client.attach(post);
    expect(post).not.toHaveBeenCalled();
    client.receive(JSON.stringify({ type: "host-ready" }));
    expect(post).toHaveBeenCalledTimes(1);
    const command = JSON.parse(post.mock.calls[0]![0] as string);
    expect(command).toMatchObject({
      op: "connect",
      routeId,
      aid: "phone.example.net",
      ownerAid: "linux.example.net",
      hostDeviceId: "linux-device",
      createIdentity: true,
    });
    client.receive(JSON.stringify({ type: "connection-state", routeId, connected: false }));
    expect(client.getSnapshot().status).toBe("starting");
    client.receive(JSON.stringify({ type: "connection-state", routeId, connected: true }));
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        routeId,
        value: { aid: "phone.example.net", deviceId: "phone-device" },
      }),
    );
    await expect(connecting).resolves.toEqual({
      aid: "phone.example.net",
      deviceId: "phone-device",
    });
    expect(client.getSnapshot().status).toBe("connected");
    expect(client.getSnapshot().hostKey).toBe(hostKey);
    client.detach();
  });

  it("rejects pending sends when the WebView process is lost", async () => {
    const client = createMobileAunClient();
    const post = vi.fn();
    client.attach(post);
    client.receive(JSON.stringify({ type: "host-ready" }));
    const connecting = client.connect(connectInput());
    const command = JSON.parse(post.mock.calls[0]![0] as string);
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        routeId,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
    );
    await connecting;
    const sending = client.send({
      routeId,
      toAid: "linux.example.net",
      toDeviceId: "linux-device",
      payload: { type: "t3.network.v1", id: "stream" },
    });
    const rejected = expect(sending).rejects.toThrow("AUN SDK host stopped");
    client.detach();
    await rejected;
    expect(client.getSnapshot().status).toBe("error");
  });

  it("closes one peer route without disabling another route on the same phone AID", async () => {
    const client = createMobileAunClient();
    const post = vi.fn();
    client.attach(post);
    client.receive(JSON.stringify({ type: "host-ready" }));
    const connect = async (peerRouteId: string) => {
      const connecting = client.connect(connectInput({ routeId: peerRouteId }));
      const command = JSON.parse(post.mock.lastCall![0] as string);
      client.receive(
        JSON.stringify({
          type: "result",
          id: command.id,
          routeId: peerRouteId,
          value: { aid: "phone.example.net", deviceId: "phone-device" },
        }),
      );
      await connecting;
    };
    await connect("route-239");
    await connect("route-246");
    expect(client.getSnapshot("route-239").status).toBe("connected");
    expect(client.getSnapshot("route-246").status).toBe("connected");

    const closing = client.close("route-239");
    const closeCommand = JSON.parse(post.mock.lastCall![0] as string);
    client.receive(JSON.stringify({ type: "result", id: closeCommand.id, routeId: "route-239" }));
    await closing;
    expect(client.getSnapshot("route-239").status).toBe("disabled");
    expect(client.getSnapshot("route-246").status).toBe("connected");

    const sending = client.send({
      routeId: "route-246",
      toAid: "linux-246.example.net",
      toDeviceId: "host-246",
      payload: { type: "t3.network.v1" },
    });
    const sendCommand = JSON.parse(post.mock.lastCall![0] as string);
    expect(sendCommand.routeId).toBe("route-246");
    client.receive(JSON.stringify({ type: "result", id: sendCommand.id, routeId: "route-246" }));
    await sending;
    client.detach();
  });

  it.each(["t3.network.v1", "t3.aun.friends.v1"])(
    "delivers validated %s messages and removes unsubscribed consumers",
    (type) => {
      const client = createMobileAunClient();
      const consume = vi.fn();
      const remove = client.onMessage(routeId, consume);
      client.attach(() => {});
      const message = {
        type: "message",
        routeId,
        fromAid: "linux.example.net",
        fromDeviceId: "linux-device",
        payload: { type, stream: "one" },
      };
      client.receive(JSON.stringify({ ...message, fromDeviceId: "" }));
      client.receive(JSON.stringify(message));
      expect(consume).toHaveBeenCalledTimes(1);
      expect(consume).toHaveBeenCalledWith({
        fromAid: "linux.example.net",
        fromDeviceId: "linux-device",
        payload: message.payload,
      });
      remove();
      client.receive(JSON.stringify(message));
      expect(consume).toHaveBeenCalledTimes(1);
      client.detach();
    },
  );

  it.each([
    "not-json",
    "null",
    "{}",
    '{"type":"result","id":-1}',
    '{"type":"message","fromAid":"linux.example.net","fromDeviceId":"device","payload":{"type":"text"}}',
  ])("ignores malformed or unrelated bridge messages: %s", (value) =>
    expect(parseAunHostMessage(value)).toBeNull(),
  );

  it("rejects stale process events after the host is replaced", async () => {
    const client = createMobileAunClient();
    const oldGeneration = client.attach(() => {});
    const connecting = client.connect(connectInput());
    const rejected = expect(connecting).rejects.toThrow("AUN SDK host replaced");
    const post = vi.fn();
    const generation = client.attach(post);
    await rejected;
    const next = client.connect(connectInput());
    client.receive(JSON.stringify({ type: "host-ready" }), oldGeneration);
    expect(post).not.toHaveBeenCalled();
    client.receive(JSON.stringify({ type: "host-ready" }), generation);
    const command = JSON.parse(post.mock.calls[0]![0] as string);
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        routeId,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
      oldGeneration,
    );
    expect(client.getSnapshot().status).toBe("starting");
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        routeId,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
      generation,
    );
    await next;
    client.detach();
  });

  it("times out queued requests without sending them when a host eventually starts", async () => {
    vi.useFakeTimers();
    try {
      const client = createMobileAunClient();
      const connecting = client.connect(connectInput());
      const rejected = expect(connecting).rejects.toThrow("timed out");
      await vi.runAllTimersAsync();
      await rejected;
      const post = vi.fn();
      client.attach(post);
      client.receive(JSON.stringify({ type: "host-ready" }));
      expect(post).not.toHaveBeenCalled();
      client.detach();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a queued connect when its route closes before the SDK host is ready", async () => {
    const client = createMobileAunClient();
    const connecting = client.connect(connectInput());
    const rejected = expect(connecting).rejects.toThrow("route closed");
    await client.close(routeId);
    await rejected;

    const post = vi.fn();
    client.attach(post);
    client.receive(JSON.stringify({ type: "host-ready" }));
    expect(post).not.toHaveBeenCalled();
    client.detach();
  });

  it("can reconnect using the same mounted SDK host after close", async () => {
    const client = createMobileAunClient();
    const post = vi.fn();
    client.attach(post);
    client.receive(JSON.stringify({ type: "host-ready" }));
    const connect = async () => {
      const connecting = client.connect(connectInput());
      const command = JSON.parse(post.mock.lastCall![0] as string);
      client.receive(
        JSON.stringify({
          type: "result",
          id: command.id,
          routeId,
          value: { aid: "phone.example.net", deviceId: "device" },
        }),
      );
      await connecting;
    };
    await connect();
    const closing = client.close(routeId);
    const closeCommand = JSON.parse(post.mock.lastCall![0] as string);
    client.receive(JSON.stringify({ type: "result", id: closeCommand.id, routeId }));
    await closing;
    expect(client.getSnapshot().status).toBe("disabled");
    await connect();
    expect(client.getSnapshot().status).toBe("connected");
    client.detach();
  });

  it("reports gateway disconnection and recovery without accepting sends while disconnected", async () => {
    const client = createMobileAunClient();
    const post = vi.fn();
    client.attach(post);
    client.receive(JSON.stringify({ type: "host-ready" }));
    const connecting = client.connect(connectInput());
    const command = JSON.parse(post.mock.lastCall![0] as string);
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        routeId,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
    );
    await connecting;
    client.receive(JSON.stringify({ type: "connection-state", routeId, connected: false }));
    expect(client.getSnapshot().status).toBe("error");
    await expect(
      client.send({
        routeId,
        toAid: "linux.example.net",
        toDeviceId: "linux-device",
        payload: { type: "t3.network.v1" },
      }),
    ).rejects.toThrow("not connected");
    client.receive(JSON.stringify({ type: "connection-state", routeId, connected: true }));
    expect(client.getSnapshot().status).toBe("connected");
    client.detach();
  });

  it("rejects in-flight sends immediately when the gateway disconnects", async () => {
    const client = createMobileAunClient();
    const post = vi.fn();
    client.attach(post);
    client.receive(JSON.stringify({ type: "host-ready" }));
    const connecting = client.connect(connectInput());
    const command = JSON.parse(post.mock.lastCall![0] as string);
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        routeId,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
    );
    await connecting;
    const sending = client.send({
      routeId,
      toAid: "linux.example.net",
      toDeviceId: "linux-device",
      payload: { type: "t3.network.v1" },
    });
    const rejected = expect(sending).rejects.toThrow("AUN_GATEWAY_DISCONNECTED");
    client.receive(JSON.stringify({ type: "connection-state", routeId, connected: false }));
    client.detach();
    await rejected;
  });

  it("reports bootstrap failure and changes host key when a new connection is requested", async () => {
    const client = createMobileAunClient();
    const connecting = client.connect(connectInput());
    const hostKey = client.getSnapshot().hostKey;
    client.attach(() => {});
    const rejected = expect(connecting).rejects.toThrow("AUN SDK could not start");
    client.receive(JSON.stringify({ type: "host-error", error: "AUN SDK could not start" }));
    await rejected;
    const retry = client.connect(connectInput());
    const stopped = expect(retry).rejects.toThrow("host stopped");
    expect(client.getSnapshot().hostKey).not.toBe(hostKey);
    client.detach();
    await stopped;
  });

  it("bounds outstanding requests while reserving a way to close the client", async () => {
    const client = createMobileAunClient();
    const post = vi.fn();
    client.attach(post);
    client.receive(JSON.stringify({ type: "host-ready" }));
    const connecting = client.connect(connectInput());
    const command = JSON.parse(post.mock.lastCall![0] as string);
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        routeId,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
    );
    await connecting;
    const sends = Promise.allSettled(
      Array.from({ length: 64 }, () =>
        client.send({
          routeId,
          toAid: "linux.example.net",
          toDeviceId: "linux-device",
          payload: { type: "t3.network.v1" },
        }),
      ),
    );
    await expect(
      client.send({
        routeId,
        toAid: "linux.example.net",
        toDeviceId: "linux-device",
        payload: { type: "t3.network.v1" },
      }),
    ).rejects.toThrow("queue is full");
    const closing = client.close(routeId).then(
      () => undefined,
      (error: unknown) => error,
    );
    const closeCommand = JSON.parse(post.mock.lastCall![0] as string);
    expect(closeCommand.op).toBe("close");
    client.receive(JSON.stringify({ type: "result", id: closeCommand.id, routeId }));
    expect(await closing).toBeUndefined();
    const results = await sends;
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    client.detach();
  });
});
