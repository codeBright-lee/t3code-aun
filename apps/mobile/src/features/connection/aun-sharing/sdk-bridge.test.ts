import { describe, expect, it, vi } from "vite-plus/test";

import { createMobileAunClient, parseAunHostMessage } from "./sdk-bridge";

describe("AUN Android SDK bridge", () => {
  it("waits for its local WebView before sending a connection request", async () => {
    const client = createMobileAunClient();
    const connecting = client.connect({ aid: "phone.example.net", createIdentity: true });
    const post = vi.fn();
    client.attach(post);
    expect(post).not.toHaveBeenCalled();
    client.receive(JSON.stringify({ type: "host-ready" }));
    expect(post).toHaveBeenCalledTimes(1);
    const command = JSON.parse(post.mock.calls[0]![0] as string);
    expect(command).toMatchObject({
      op: "connect",
      aid: "phone.example.net",
      createIdentity: true,
    });
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        value: { aid: "phone.example.net", deviceId: "phone-device" },
      }),
    );
    await expect(connecting).resolves.toEqual({
      aid: "phone.example.net",
      deviceId: "phone-device",
    });
    expect(client.getSnapshot().status).toBe("connected");
    client.detach();
  });

  it("rejects pending sends when the WebView process is lost", async () => {
    const client = createMobileAunClient();
    const post = vi.fn();
    client.attach(post);
    client.receive(JSON.stringify({ type: "host-ready" }));
    const connecting = client.connect({ aid: "phone.example.net" });
    const command = JSON.parse(post.mock.calls[0]![0] as string);
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
    );
    await connecting;
    const sending = client.send({
      toAid: "linux.example.net",
      toDeviceId: "linux-device",
      payload: { type: "t3.network.v1", id: "stream" },
    });
    const rejected = expect(sending).rejects.toThrow("AUN SDK host stopped");
    client.detach();
    await rejected;
    expect(client.getSnapshot().status).toBe("error");
  });

  it("delivers only validated network messages and removes unsubscribed consumers", () => {
    const client = createMobileAunClient();
    const consume = vi.fn();
    const remove = client.onMessage(consume);
    client.attach(() => {});
    const message = {
      type: "message",
      fromAid: "linux.example.net",
      fromDeviceId: "linux-device",
      payload: { type: "t3.network.v1", stream: "one" },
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
  });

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
    const connecting = client.connect({ aid: "phone.example.net" });
    const rejected = expect(connecting).rejects.toThrow("AUN SDK host replaced");
    const post = vi.fn();
    const generation = client.attach(post);
    await rejected;
    const next = client.connect({ aid: "phone.example.net" });
    client.receive(JSON.stringify({ type: "host-ready" }), oldGeneration);
    expect(post).not.toHaveBeenCalled();
    client.receive(JSON.stringify({ type: "host-ready" }), generation);
    const command = JSON.parse(post.mock.calls[0]![0] as string);
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
      oldGeneration,
    );
    expect(client.getSnapshot().status).toBe("starting");
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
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
      const connecting = client.connect({ aid: "phone.example.net" });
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

  it("can reconnect using the same mounted SDK host after close", async () => {
    const client = createMobileAunClient();
    const post = vi.fn();
    client.attach(post);
    client.receive(JSON.stringify({ type: "host-ready" }));
    const connect = async () => {
      const connecting = client.connect({ aid: "phone.example.net" });
      const command = JSON.parse(post.mock.lastCall![0] as string);
      client.receive(
        JSON.stringify({
          type: "result",
          id: command.id,
          value: { aid: "phone.example.net", deviceId: "device" },
        }),
      );
      await connecting;
    };
    await connect();
    const closing = client.close();
    const closeCommand = JSON.parse(post.mock.lastCall![0] as string);
    client.receive(JSON.stringify({ type: "result", id: closeCommand.id }));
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
    const connecting = client.connect({ aid: "phone.example.net" });
    const command = JSON.parse(post.mock.lastCall![0] as string);
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
    );
    await connecting;
    client.receive(JSON.stringify({ type: "connection-state", connected: false }));
    expect(client.getSnapshot().status).toBe("error");
    await expect(
      client.send({ toAid: "linux.example.net", payload: { type: "t3.network.v1" } }),
    ).rejects.toThrow("not connected");
    client.receive(JSON.stringify({ type: "connection-state", connected: true }));
    expect(client.getSnapshot().status).toBe("connected");
    client.detach();
  });

  it("rejects in-flight sends immediately when the gateway disconnects", async () => {
    const client = createMobileAunClient();
    const post = vi.fn();
    client.attach(post);
    client.receive(JSON.stringify({ type: "host-ready" }));
    const connecting = client.connect({ aid: "phone.example.net" });
    const command = JSON.parse(post.mock.lastCall![0] as string);
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
    );
    await connecting;
    const sending = client.send({ toAid: "linux.example.net", payload: { type: "t3.network.v1" } });
    const rejected = expect(sending).rejects.toThrow("Gateway disconnected");
    client.receive(JSON.stringify({ type: "connection-state", connected: false }));
    client.detach();
    await rejected;
  });

  it("reports bootstrap failure and changes host key when a new connection is requested", async () => {
    const client = createMobileAunClient();
    const connecting = client.connect({ aid: "phone.example.net" });
    const hostKey = client.getSnapshot().hostKey;
    client.attach(() => {});
    const rejected = expect(connecting).rejects.toThrow("AUN SDK could not start");
    client.receive(JSON.stringify({ type: "host-error", error: "AUN SDK could not start" }));
    await rejected;
    const retry = client.connect({ aid: "phone.example.net" });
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
    const connecting = client.connect({ aid: "phone.example.net" });
    const command = JSON.parse(post.mock.lastCall![0] as string);
    client.receive(
      JSON.stringify({
        type: "result",
        id: command.id,
        value: { aid: "phone.example.net", deviceId: "device" },
      }),
    );
    await connecting;
    const sends = Promise.allSettled(
      Array.from({ length: 64 }, () =>
        client.send({ toAid: "linux.example.net", payload: { type: "t3.network.v1" } }),
      ),
    );
    await expect(
      client.send({ toAid: "linux.example.net", payload: { type: "t3.network.v1" } }),
    ).rejects.toThrow("queue is full");
    const closing = client.close().then(
      () => undefined,
      (error: unknown) => error,
    );
    const closeCommand = JSON.parse(post.mock.lastCall![0] as string);
    expect(closeCommand.op).toBe("close");
    client.receive(JSON.stringify({ type: "result", id: closeCommand.id }));
    expect(await closing).toBeUndefined();
    const results = await sends;
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    client.detach();
  });
});
