// @effect-diagnostics globalTimers:off -- The WebView bridge owns its request deadlines outside an Effect runtime.
const MAX_PENDING = 64;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_MESSAGE_LENGTH = 262_144;
const GATEWAY_DISCONNECTED = "AUN_GATEWAY_DISCONNECTED";

export type AunNetworkMessage = Readonly<{
  fromAid: string;
  fromDeviceId: string;
  payload: Record<string, unknown>;
}>;

export type AunClientSnapshot = Readonly<{
  enabled: boolean;
  status: "disabled" | "starting" | "connected" | "error";
  error?: string | undefined;
  identity?: { aid: string; deviceId: string } | undefined;
  hostKey?: number;
}>;

type HostMessage =
  | { type: "host-ready" }
  | { type: "host-error"; error: string }
  | { type: "result"; id: number; routeId: string; value?: unknown; error?: string }
  | { type: "connection-state"; routeId: string; connected: boolean }
  | ({ type: "message"; routeId: string } & AunNetworkMessage);

type Pending = {
  routeId: string;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  serialized: string;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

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
  if (
    parsed.type === "connection-state" &&
    nonEmptyString(parsed.routeId) &&
    typeof parsed.connected === "boolean"
  )
    return { type: "connection-state", routeId: parsed.routeId, connected: parsed.connected };
  if (parsed.type === "result") {
    if (
      typeof parsed.id !== "number" ||
      !Number.isSafeInteger(parsed.id) ||
      parsed.id < 1 ||
      !nonEmptyString(parsed.routeId)
    )
      return null;
    if (parsed.error !== undefined && !nonEmptyString(parsed.error)) return null;
    return {
      type: "result",
      id: parsed.id,
      routeId: parsed.routeId,
      ...(parsed.value !== undefined ? { value: parsed.value } : {}),
      ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
    };
  }
  if (
    parsed.type !== "message" ||
    !nonEmptyString(parsed.routeId) ||
    !nonEmptyString(parsed.fromAid) ||
    !nonEmptyString(parsed.fromDeviceId) ||
    !isObject(parsed.payload) ||
    !["t3.network.v1", "t3.aun.friends.v1"].includes(String(parsed.payload.type))
  )
    return null;
  return {
    type: "message",
    routeId: parsed.routeId,
    fromAid: parsed.fromAid,
    fromDeviceId: parsed.fromDeviceId,
    payload: parsed.payload,
  };
}

export function createMobileAunClient() {
  let post: ((serialized: string) => void) | undefined;
  let hostReady = false;
  let hostGeneration = 0;
  let hostKey = 0;
  let sequence = 0;
  let aggregateSnapshot: AunClientSnapshot = { enabled: false, status: "disabled" };
  const disabledSnapshot: AunClientSnapshot = { enabled: false, status: "disabled" };
  const snapshots = new Map<string, AunClientSnapshot>();
  const queued = new Set<number>();
  const pending = new Map<number, Pending>();
  const subscribers = new Set<(routeId?: string) => void>();
  const handlers = new Map<string, Set<(message: AunNetworkMessage) => void>>();
  const leases = new Map<string, number>();

  const getSnapshot = (routeId?: string): AunClientSnapshot =>
    routeId === undefined ? aggregateSnapshot : (snapshots.get(routeId) ?? disabledSnapshot);
  const setSnapshot = (routeId: string, next: AunClientSnapshot) => {
    snapshots.set(routeId, next);
    const active = Array.from(snapshots.values()).filter((value) => value.enabled);
    aggregateSnapshot = active[0]
      ? { ...active[0], hostKey }
      : { enabled: false, status: "disabled", hostKey };
    for (const subscriber of subscribers) subscriber(routeId);
  };
  const rejectPending = (reason: unknown) => {
    queued.clear();
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(reason);
    }
    pending.clear();
  };
  const rejectRoutePending = (routeId: string, reason: unknown) => {
    for (const [id, item] of pending) {
      if (item.routeId !== routeId) continue;
      pending.delete(id);
      queued.delete(id);
      clearTimeout(item.timer);
      item.reject(reason);
    }
  };
  const dispatch = (id: number) => {
    const item = pending.get(id);
    if (!item || !post || !hostReady) return;
    queued.delete(id);
    try {
      post(item.serialized);
    } catch (cause) {
      pending.delete(id);
      clearTimeout(item.timer);
      item.reject(cause);
    }
  };
  const command = (routeId: string, op: string, args: Record<string, unknown>) => {
    if (pending.size >= MAX_PENDING && op !== "close")
      return Promise.reject(new Error("AUN SDK request queue is full"));
    const id = ++sequence;
    const serialized = JSON.stringify({ id, routeId, op, ...args });
    if (serialized.length > MAX_MESSAGE_LENGTH)
      return Promise.reject(new Error("AUN SDK message exceeds the size limit"));
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          queued.delete(id);
          pending.delete(id);
          reject(new Error(`AUN SDK request timed out: ${op}`));
        },
        op === "enroll" ? 65_000 : REQUEST_TIMEOUT_MS,
      );
      pending.set(id, { routeId, resolve, reject, timer, serialized });
      if (post && hostReady) dispatch(id);
      else queued.add(id);
    });
  };

  return {
    getSnapshot,
    subscribe: (subscriber: (routeId?: string) => void) => {
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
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
      ++hostKey;
      rejectPending(reason);
      for (const routeId of leases.keys())
        setSnapshot(routeId, {
          ...getSnapshot(routeId),
          status: "error",
          error: errorText(reason),
        });
    },
    receive: (serialized: string, generation = hostGeneration) => {
      if (!post || generation !== hostGeneration) return;
      const message = parseAunHostMessage(serialized);
      if (!message) return;
      if (message.type === "host-error") {
        post = undefined;
        hostReady = false;
        ++hostGeneration;
        ++hostKey;
        const cause = new Error(message.error);
        rejectPending(cause);
        for (const routeId of leases.keys())
          setSnapshot(routeId, { ...getSnapshot(routeId), status: "error", error: message.error });
      } else if (message.type === "host-ready") {
        if (hostReady) return;
        hostReady = true;
        for (const id of queued) dispatch(id);
        // 新 WebView 没有原来的 SDK 会话，通知调用方恢复仍启用的路由。
        const currentSubscribers = [...subscribers];
        for (const subscriber of currentSubscribers) subscriber(undefined);
      } else if (message.type === "connection-state") {
        const snapshot = getSnapshot(message.routeId);
        const initialConnect =
          !snapshot.identity && snapshot.status === "starting" && leases.has(message.routeId);
        if (leases.has(message.routeId) && (!initialConnect || message.connected))
          setSnapshot(message.routeId, {
            ...snapshot,
            status: message.connected ? "connected" : "error",
            // The screen maps this internal status to translated copy.
            ...(message.connected ? { error: undefined } : { error: GATEWAY_DISCONNECTED }),
          });
        if (!message.connected && !initialConnect && snapshot.identity)
          for (const [id, request] of pending) {
            if (request.routeId !== message.routeId) continue;
            pending.delete(id);
            queued.delete(id);
            clearTimeout(request.timer);
            request.reject(new Error(GATEWAY_DISCONNECTED));
          }
      } else if (message.type === "message") {
        for (const handler of handlers.get(message.routeId) ?? [])
          handler({
            fromAid: message.fromAid,
            fromDeviceId: message.fromDeviceId,
            payload: message.payload,
          });
      } else {
        const request = pending.get(message.id);
        if (!request || queued.has(message.id) || request.routeId !== message.routeId) return;
        pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error !== undefined) request.reject(new Error(message.error));
        else request.resolve(message.value);
      }
    },
    connect: async ({
      routeId,
      aid,
      createIdentity,
      ownerAid,
      ownershipId,
      hostDeviceId,
    }: {
      routeId: string;
      aid: string;
      createIdentity?: boolean;
      ownerAid: string;
      ownershipId?: string;
      hostDeviceId: string;
    }) => {
      if (!nonEmptyString(aid)) throw new Error("AUN aid is required");
      const first = (leases.get(routeId) ?? 0) === 0;
      leases.set(routeId, (leases.get(routeId) ?? 0) + 1);
      if (first || getSnapshot(routeId).status !== "connected")
        setSnapshot(routeId, { enabled: true, status: "starting" });
      try {
        const identity = await command(routeId, "connect", {
          aid: aid.trim(),
          ...(ownerAid ? { ownerAid } : {}),
          ...(hostDeviceId ? { hostDeviceId } : {}),
          ...(createIdentity !== undefined ? { createIdentity } : {}),
          ...(ownershipId ? { ownershipId } : {}),
        });
        if (
          !isObject(identity) ||
          !nonEmptyString(identity.aid) ||
          !nonEmptyString(identity.deviceId)
        )
          throw new Error("AUN SDK returned an invalid identity");
        const result = { aid: identity.aid, deviceId: identity.deviceId };
        setSnapshot(routeId, {
          ...getSnapshot(routeId),
          enabled: true,
          status: "connected",
          identity: result,
        });
        return result;
      } catch (cause) {
        const count = leases.get(routeId) ?? 0;
        if (count <= 1) leases.delete(routeId);
        else leases.set(routeId, count - 1);
        if (!leases.has(routeId))
          setSnapshot(routeId, { enabled: false, status: "error", error: errorText(cause) });
        throw cause;
      }
    },
    enroll: async (
      routeId: string,
      input: { ownerAid: string; hostDeviceId: string; ownershipId: string },
    ) => {
      if (getSnapshot(routeId).status !== "connected")
        throw new Error("AUN SDK client is not connected");
      await command(routeId, "enroll", input);
    },
    send: async ({
      routeId,
      toAid,
      toDeviceId,
      payload,
    }: {
      routeId: string;
      toAid: string;
      toDeviceId: string;
      payload: Record<string, unknown>;
    }) => {
      if (getSnapshot(routeId).status !== "connected")
        throw new Error("AUN SDK client is not connected");
      if (
        !nonEmptyString(toAid) ||
        !isObject(payload) ||
        !["t3.network.v1", "t3.aun.friends.v1"].includes(String(payload.type)) ||
        !nonEmptyString(toDeviceId)
      )
        throw new Error("Invalid AUN network message");
      await command(routeId, "send", { toAid: toAid.trim(), toDeviceId, payload });
    },
    onMessage: (routeId: string, handler: (message: AunNetworkMessage) => void) => {
      let routeHandlers = handlers.get(routeId);
      if (!routeHandlers) handlers.set(routeId, (routeHandlers = new Set()));
      routeHandlers.add(handler);
      return () => {
        routeHandlers.delete(handler);
        if (routeHandlers.size === 0) handlers.delete(routeId);
      };
    },
    close: async (routeId: string) => {
      const count = leases.get(routeId) ?? 0;
      if (count > 1) {
        leases.set(routeId, count - 1);
        return;
      }
      if (count === 0) return;
      leases.delete(routeId);
      try {
        rejectRoutePending(routeId, new Error("AUN SDK route closed"));
        if (post && hostReady) await command(routeId, "close", {});
      } finally {
        setSnapshot(routeId, { enabled: false, status: "disabled", identity: undefined });
      }
    },
  };
}
