import { expect, it, vi } from "vite-plus/test";
import { AunAgentBridgeConfig, resolveAunAgentBridgeConfig, runAunOperation } from "./AunAgent.ts";

const sdk = vi.hoisted(() => ({
  handlers: new Map<string, (message: unknown) => void>(),
  send: vi.fn<() => Promise<unknown>>(),
  connect: vi.fn(),
  close: vi.fn(),
  storeClose: vi.fn(),
  history: vi.fn(),
  read: vi.fn(),
  load: vi.fn(),
}));
vi.mock("@agentunion/fastaun", () => ({
  AIDStore: class {
    loadAsync = sdk.load;
    close = sdk.storeClose;
  },
  AUNClient: class {
    on(event: string, handler: (message: unknown) => void) {
      sdk.handlers.set(event, handler);
      return { unsubscribe: () => sdk.handlers.delete(event) };
    }
    connect = sdk.connect;
    close = sdk.close;
    call = sdk.send;
    message = { history: sdk.history };
    storage = { readBytes: sdk.read };
    checkOwnershipConsensus = async () => ({ status: "consensus", owner_aid: "owner.agentid.cn" });
  },
}));
const options = { aid: "t3.agentid.cn", aunPath: "/unused", encryptionSeed: "test" };
const request = {
  action: "send" as const,
  to: "bridge.agentid.cn",
  text: "/abhelp",
  threadId: "thread-test",
  requestId: "task-test",
  waitSeconds: 30,
};
const message = {
  from: request.to,
  to: options.aid,
  encrypted: true,
  payload: {
    type: "text",
    text: "help",
    role: "reply",
    thread_id: request.threadId,
    request_id: request.requestId,
  },
};
it("resolves the existing Bridge identity store settings for the AUN host", () => {
  const bridge = {
    aid: "t3code246.agentid.cn",
  } satisfies typeof AunAgentBridgeConfig.Type;
  expect(resolveAunAgentBridgeConfig(bridge, "test-home")).toMatchObject({
    aid: bridge.aid,
    aunPath: expect.stringMatching(/test-home[/\\]\.evolcore$/u),
    encryptionSeed: "evol",
  });
  expect(
    resolveAunAgentBridgeConfig(
      { ...bridge, aunPath: "custom-aun", encryptionSeed: "custom-seed" },
      "test-home",
    ),
  ).toMatchObject({
    aunPath: "custom-aun",
    encryptionSeed: "custom-seed",
  });
});
function setup() {
  vi.clearAllMocks();
  sdk.handlers.clear();
  sdk.load.mockResolvedValue({ ok: true, data: { aid: {} } });
  sdk.connect.mockResolvedValue({});
  sdk.close.mockResolvedValue(undefined);
  sdk.history.mockResolvedValue({ messages: [] });
  sdk.send.mockResolvedValue({ status: "delivered" });
}
it("subscribes before connecting and sends once, ignoring other peers, requests and plaintext", async () => {
  setup();
  sdk.connect.mockImplementation(async () => {
    expect(sdk.handlers.has("message.received")).toBe(true);
  });
  sdk.send.mockImplementation(async () => {
    const receive = sdk.handlers.get("message.received")!;
    receive({ ...message, from: "other.agentid.cn" });
    receive({ ...message, encrypted: false });
    receive({ ...message, payload: { ...message.payload, request_id: "other" } });
    receive(message);
    return { status: "delivered" };
  });
  const result = await runAunOperation(options, request);
  expect(result).toMatchObject({ requestId: request.requestId, messages: [message] });
  expect(sdk.send).toHaveBeenCalledExactlyOnceWith(
    "message.send",
    {
      to: request.to,
      encrypt: true,
      payload: {
        type: "text",
        text: request.text,
        thread_id: request.threadId,
        request_id: request.requestId,
      },
    },
    {},
  );
  expect(sdk.close).toHaveBeenCalledOnce();
  expect(sdk.storeClose).toHaveBeenCalledOnce();
});
it("receives a late result from SDK history without sending the task again", async () => {
  setup();
  sdk.history.mockResolvedValue({ messages: [{ ...message, encrypted: false }, message] });
  const result = await runAunOperation(options, { ...request, action: "receive" });
  expect(result).toMatchObject({ requestId: request.requestId, messages: [message] });
  expect(sdk.send).not.toHaveBeenCalled();
  expect(sdk.history).toHaveBeenCalledWith({
    sender_aid: request.to,
    before_seq: Number.MAX_SAFE_INTEGER,
    limit: 200,
  });
});
it("returns the original request id on timeout without retrying", async () => {
  setup();
  vi.useFakeTimers();
  try {
    const pending = runAunOperation(options, request);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ requestId: request.requestId, messages: [] });
    expect(sdk.send).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
it("closes the client and store when connecting fails", async () => {
  setup();
  sdk.connect.mockRejectedValue(new Error("offline"));
  await expect(runAunOperation(options, request)).rejects.toThrow("offline");
  expect(sdk.close).toHaveBeenCalledOnce();
  expect(sdk.storeClose).toHaveBeenCalledOnce();
});
it("uses the confirmed Owner for description discovery", async () => {
  setup();
  const directory = { entries: [{ aid: request.to, description: "desktop administrator" }] };
  sdk.read.mockImplementation(async (_path, options) => {
    if (options.limit !== undefined)
      throw new Error("explicit range disables SDK download fallback");
    return Buffer.from(JSON.stringify(directory));
  });
  expect(await runAunOperation(options, { action: "directory" })).toEqual(directory);
  expect(sdk.read).toHaveBeenCalledWith("/data/directories/v2/contacts.json", {
    owner: "owner.agentid.cn",
    bucket: "default",
    noCache: true,
  });
  sdk.read.mockResolvedValue(Buffer.alloc(1_048_577));
  await expect(runAunOperation(options, { action: "directory" })).rejects.toThrow(
    "directory exceeds",
  );
});
