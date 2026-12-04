const MAX_PENDING = 64;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_MESSAGE_LENGTH = 262_144;

export type AunNetworkMessage = Readonly<{
  fromAid: string;
  fromDeviceId: string;
  payload: Record<string, unknown>;
}>;

export type AunClientSnapshot = Readonly<{
  enabled: boolean;
  status: "disabled" | "starting" | "connected" | "error";
  error?: string;
  identity?: { aid: string; deviceId: string };
  hostKey?: number;
}>;

type HostMessage =
  | { type: "host-ready" }
  | { type: "host-error"; error: string }
  | { type: "result"; id: number; value?: unknown; error?: string }
  | { type: "connection-state"; connected: boolean }
  | ({ type: "message" } & AunNetworkMessage);

type Pending = {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  serialized: string;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseAunHostMessage(value: string): HostMessage | null {
  if (value.length > MAX_MESSAGE_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  if (parsed.type === "host-ready") return { type: "host-ready" };
  if (parsed.type === "host-error" && nonEmptyString(parsed.error))
    return { type: "host-error", error: parsed.error.slice(0, 512) };
  if (parsed.type === "connection-state" && typeof parsed.connected === "boolean")
    return { type: "connection-state", connected: parsed.connected };
  if (parsed.type === "result") {
    if (typeof parsed.id !== "number" || !Number.isSafeInteger(parsed.id) || parsed.id < 1)
      return null;
    if (parsed.error !== undefined && !nonEmptyString(parsed.error)) return null;
    return {
      type: "result",
      id: parsed.id,
      ...(parsed.value !== undefined ? { value: parsed.value } : {}),
      ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
    };
  }
  if (
    parsed.type !== "message" ||
    !nonEmptyString(parsed.fromAid) ||
    !nonEmptyString(parsed.fromDeviceId) ||
    !isObject(parsed.payload) ||
    parsed.payload.type !== "t3.network.v1"
  )
    return null;
  return {
    type: "message",
    fromAid: parsed.fromAid,
    fromDeviceId: parsed.fromDeviceId,
    payload: parsed.payload,
  };
}

export function createMobileAunClient() {
  let post: ((serialized: string) => void) | undefined;
  let hostReady = false;
  let hostGeneration = 0;
  let connectionGeneration = 0;
  let sequence = 0;
  let closing: Promise<void> | undefined;
  let snapshot: AunClientSnapshot = { enabled: false, status: "disabled" };
  const queued = new Set<number>();
  const pending = new Map<number, Pending>();
  const subscribers = new Set<() => void>();
  const handlers = new Set<(message: AunNetworkMessage) => void>();

  const setSnapshot = (next: AunClientSnapshot) => {
    snapshot = next;
    for (const subscriber of subscribers) subscriber();
  };

  const rejectPending = (reason: unknown) => {
    queued.clear();
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(reason);
    }
    pending.clear();
  };

  const dispatch = (id: number) => {
    const item = pending.get(id);
    if (!item || !post || !hostReady) return;
    queued.delete(id);
    try {
      post(item.serialized);
    } catch (error) {
      pending.delete(id);
      clearTimeout(item.timer);
      item.reject(error);
    }
  };

  const command = (op: string, args: Record<string, unknown>): Promise<unknown> => {
    if (pending.size >= MAX_PENDING && op !== "close")
      return Promise.reject(new Error("AUN SDK request queue is full"));
    const id = ++sequence;
    const serialized = JSON.stringify({ id, op, ...args });
    if (serialized.length > MAX_MESSAGE_LENGTH)
      return Promise.reject(new Error("AUN SDK message exceeds the size limit"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          queued.delete(id);
          pending.delete(id);
          reject(new Error(`AUN SDK request timed out: ${op}`));
        },
        op === "enroll" ? 65_000 : REQUEST_TIMEOUT_MS,
      );
      pending.set(id, { resolve, reject, timer, serialized });
      if (post && hostReady) dispatch(id);
      else queued.add(id);
    });
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (subscriber: () => void) => {
      subscribers.add(subscriber);
      return () => {
        subscribers.delete(subscriber);
      };
    },
    attach: (sender: (serialized: string) => void) => {
      if (post) rejectPending(new Error("AUN SDK host replaced"));
      post = sender;
      hostReady = false;
      return ++hostGeneration;
    },
    detach: (reason: unknown = new Error("AUN SDK host stopped"), generation = hostGeneration) => {
      if (generation !== hostGeneration) return;
      post = undefined;
      hostReady = false;
      ++hostGeneration;
      rejectPending(reason);
      if (snapshot.enabled) setSnapshot({ ...snapshot, status: "error", error: errorText(reason) });
    },
    receive: (serialized: string, generation = hostGeneration) => {
      if (!post || generation !== hostGeneration) return;
      const message = parseAunHostMessage(serialized);
      if (!message) return;
      if (message.type === "host-error") {
        post = undefined;
        hostReady = false;
        ++hostGeneration;
        const error = new Error(message.error);
        rejectPending(error);
        if (snapshot.enabled) setSnapshot({ ...snapshot, status: "error", error: message.error });
      } else if (message.type === "host-ready") {
        hostReady = true;
        for (const id of queued) dispatch(id);
      } else if (message.type === "connection-state") {
        if (message.connected && snapshot.identity)
          setSnapshot({ ...snapshot, status: "connected", error: undefined });
        else if (!message.connected && snapshot.identity) {
          const error = new Error("AUN Gateway disconnected");
          rejectPending(error);
          setSnapshot({ ...snapshot, status: "error", error: error.message });
        }
      } else if (message.type === "message") {
        for (const handler of handlers)
          handler({
            fromAid: message.fromAid,
            fromDeviceId: message.fromDeviceId,
            payload: message.payload,
          });
      } else {
        const request = pending.get(message.id);
        if (!request || queued.has(message.id)) return;
        pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error !== undefined) request.reject(new Error(message.error));
        else request.resolve(message.value);
      }
    },
    connect: async ({
      aid,
      createIdentity,
      ownerAid,
    }: {
      aid: string;
      createIdentity?: boolean;
      ownerAid?: string;
    }) => {
      if (!nonEmptyString(aid)) throw new Error("AUN aid is required");
      if (closing) await closing;
      const current = ++connectionGeneration;
      setSnapshot({
        enabled: true,
        status: "starting",
        hostKey: post ? snapshot.hostKey : hostGeneration,
      });
      try {
        const identity = await command("connect", {
          aid: aid.trim(),
          ...(ownerAid ? { ownerAid } : {}),
          ...(createIdentity !== undefined ? { createIdentity } : {}),
        });
        if (current !== connectionGeneration) throw new Error("AUN SDK connection cancelled");
        if (
          !isObject(identity) ||
          !nonEmptyString(identity.aid) ||
          !nonEmptyString(identity.deviceId)
        )
          throw new Error("AUN SDK returned an invalid identity");
        const result = { aid: identity.aid, deviceId: identity.deviceId };
        setSnapshot({ ...snapshot, enabled: true, status: "connected", identity: result });
        return result;
      } catch (error) {
        if (current === connectionGeneration && snapshot.enabled)
          setSnapshot({ ...snapshot, status: "error", error: errorText(error) });
        throw error;
      }
    },
    enroll: async (input: { ownerAid: string; hostDeviceId: string; ownershipId: string }) => {
      if (snapshot.status !== "connected") throw new Error("AUN SDK client is not connected");
      await command("enroll", input);
    },
    send: async ({
      toAid,
      toDeviceId,
      payload,
    }: {
      toAid: string;
      toDeviceId?: string;
      payload: Record<string, unknown>;
    }) => {
      if (snapshot.status !== "connected") throw new Error("AUN SDK client is not connected");
      if (
        !nonEmptyString(toAid) ||
        !isObject(payload) ||
        payload.type !== "t3.network.v1" ||
        (toDeviceId !== undefined && !nonEmptyString(toDeviceId))
      )
        throw new Error("Invalid AUN network message");
      await command("send", {
        toAid: toAid.trim(),
        ...(toDeviceId !== undefined ? { toDeviceId } : {}),
        payload,
      });
    },
    onMessage: (handler: (message: AunNetworkMessage) => void) => {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    close: () => {
      if (closing) return closing;
      const stopped = post && hostReady ? command("close", {}) : Promise.resolve();
      ++connectionGeneration;
      closing = stopped
        .then(() => undefined)
        .finally(() => {
          rejectPending(new Error("AUN SDK client closed"));
          setSnapshot({
            ...snapshot,
            enabled: false,
            status: "disabled",
            identity: undefined,
            error: undefined,
          });
          closing = undefined;
        });
      return closing;
    },
  };
}

export const mobileAunClient = createMobileAunClient();
