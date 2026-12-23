// @effect-diagnostics globalTimers:off -- SDK callbacks own their deadlines outside an Effect runtime.
type Result<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };
type Identity = { aid: string; deviceId: string; isPrivateKeyValid: () => boolean };
type SdkClient = {
  connect: (options: { auto_reconnect: true; connection_kind: "long" }) => Promise<unknown>;
  close: () => Promise<unknown>;
  bindOwneraid: (aid: string, options: { batchId: string }) => Promise<unknown>;
  checkOwnershipConsensus: (
    aid?: string,
    force?: boolean,
  ) => Promise<{ status: string; owner_aid: string | null }>;
  call: (
    method: string,
    params: Record<string, unknown>,
    options: { p2pRoute: "gateway" },
  ) => Promise<unknown>;
  on: (event: string, handler: (message: unknown) => void) => { unsubscribe: () => unknown };
};
type Route = {
  readonly routeId: string;
  readonly hostAid: string;
  readonly hostDeviceId: string;
  enrollment?:
    | {
        ownershipId: string;
        resolve: () => void;
        reject: (error: Error) => void;
      }
    | undefined;
};
type IdentitySession<T extends Identity> = {
  readonly aid: string;
  readonly routes: Map<string, Route>;
  generation: number;
  sdk?: SdkClient;
  identity?: T;
  connecting?: Promise<void> | undefined;
  subscriptions: Array<{ unsubscribe: () => unknown }>;
};
const REQUEST_QUEUE_FULL = "AUN_REQUEST_QUEUE_FULL";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

export function createBrowserAunRuntime<T extends Identity>({
  store,
  createClient,
  post,
}: {
  store: {
    load: (aid: string) => Promise<Result<{ aid: T }>>;
    register: (
      aid: string,
      options: { type: "agent"; owner: string },
    ) => Promise<Result<{ registered: true }>>;
  };
  createClient: (identity: T) => SdkClient;
  post: (message: Record<string, unknown>) => void;
}) {
  const sessions = new Map<string, IdentitySession<T>>();
  const routes = new Map<string, Route>();
  let inFlight = 0;

  const closeRoute = async (routeId: string) => {
    const route = routes.get(routeId);
    if (!route) return;
    route.enrollment?.reject(new Error("AUN owner pairing cancelled"));
    route.enrollment = undefined;
    routes.delete(routeId);
    const session = Array.from(sessions.values()).find((candidate) =>
      candidate.routes.has(routeId),
    );
    if (!session) return;
    session.routes.delete(routeId);
    if (session.routes.size > 0) return;
    ++session.generation;
    for (const subscription of session.subscriptions.splice(0)) subscription.unsubscribe();
    sessions.delete(session.aid);
    await session.sdk?.close();
  };

  const ensureSession = (session: IdentitySession<T>, input: Record<string, unknown>) => {
    if (session.connecting) return session.connecting;
    if (session.identity && session.sdk) return Promise.resolve();
    const current = ++session.generation;
    session.connecting = (async () => {
      if (!session.identity) {
        let loaded = await store.load(session.aid);
        if (
          !loaded.ok &&
          loaded.error.code === "CERT_NOT_FOUND" &&
          (input.createIdentity === true ||
            (typeof input.ownershipId === "string" &&
              /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
                input.ownershipId,
              )))
        ) {
          if (!nonEmptyString(input.ownerAid))
            throw new Error("AUN owner AID is required to create a phone identity");
          const registered = await store.register(session.aid, {
            type: "agent",
            owner: input.ownerAid,
          });
          if (!registered.ok) throw new Error(registered.error.message);
          loaded = await store.load(session.aid);
        }
        if (!loaded.ok) throw new Error(loaded.error.message);
        if (session.generation !== current || sessions.get(session.aid) !== session)
          throw new Error("AUN SDK connection cancelled");
        const identity = loaded.data.aid;
        if (!identity.isPrivateKeyValid())
          throw new Error("AUN identity requires a valid private key on this device");
        if (!nonEmptyString(identity.deviceId))
          throw new Error("AUN SDK identity has no device id");
        session.identity = identity;
        session.sdk = createClient(identity);
        const sdk = session.sdk;
        session.subscriptions = [
          sdk.on("message.received", (message) => {
            if (
              session.generation !== current ||
              sessions.get(session.aid) !== session ||
              !isObject(message) ||
              message.encrypted !== true ||
              !isObject(message.e2ee) ||
              message.e2ee.version !== "v2" ||
              !nonEmptyString(message.from) ||
              !nonEmptyString(message.sender_device_id) ||
              !isObject(message.payload) ||
              message.direction === "outbound_sync"
            )
              return;
            for (const route of session.routes.values()) {
              if (message.payload.type === "t3.aun.enroll.v1") {
                if (
                  route.enrollment &&
                  route.hostAid === message.from &&
                  route.hostDeviceId === message.sender_device_id &&
                  message.payload.action === "ready" &&
                  message.payload.ownershipId === route.enrollment.ownershipId
                )
                  route.enrollment.resolve();
                continue;
              }
              if (
                ["t3.network.v1", "t3.aun.friends.v1"].includes(String(message.payload.type)) &&
                route.hostAid === message.from &&
                route.hostDeviceId === message.sender_device_id
              )
                post({
                  type: "message",
                  routeId: route.routeId,
                  fromAid: message.from,
                  fromDeviceId: message.sender_device_id,
                  payload: message.payload,
                });
            }
          }),
          sdk.on("state_change", (state) => {
            if (
              session.generation !== current ||
              sessions.get(session.aid) !== session ||
              !isObject(state) ||
              typeof state.state !== "string"
            )
              return;
            for (const route of session.routes.values())
              post({
                type: "connection-state",
                routeId: route.routeId,
                connected: state.state === "ready",
              });
          }),
        ];
        await sdk.connect({
          auto_reconnect: true,
          connection_kind: "long",
        });
        if (session.generation !== current || sessions.get(session.aid) !== session) {
          throw new Error("AUN SDK connection cancelled");
        }
      }
      if (session.generation !== current || sessions.get(session.aid) !== session)
        throw new Error("AUN SDK connection cancelled");
    })().finally(() => {
      session.connecting = undefined;
    });
    return session.connecting;
  };

  const connect = async (routeId: string, input: Record<string, unknown>) => {
    if (!nonEmptyString(input.aid)) throw new Error("AUN aid is required");
    await closeRoute(routeId);
    const aid = input.aid.trim();
    let session = sessions.get(aid);
    if (!session) {
      session = { aid, routes: new Map(), generation: 0, subscriptions: [] };
      sessions.set(aid, session);
    }
    const route: Route = {
      routeId,
      hostAid: nonEmptyString(input.ownerAid) ? input.ownerAid : "",
      hostDeviceId: nonEmptyString(input.hostDeviceId) ? input.hostDeviceId : "",
    };
    session.routes.set(routeId, route);
    routes.set(routeId, route);
    try {
      await ensureSession(session, input);
      return { aid: session.identity!.aid, deviceId: session.identity!.deviceId };
    } catch (cause) {
      if (routes.get(routeId) === route) await closeRoute(routeId);
      throw cause;
    }
  };

  const enroll = async (routeId: string, input: Record<string, unknown>) => {
    const route = routes.get(routeId);
    const session = Array.from(sessions.values()).find((candidate) =>
      candidate.routes.has(routeId),
    );
    const sdk = session?.sdk;
    const aid = session?.identity?.aid;
    const current = session?.generation;
    if (!route || !session || !sdk || !aid || route.enrollment)
      throw new Error("AUN owner pairing is unavailable");
    if (
      !nonEmptyString(input.ownerAid) ||
      !nonEmptyString(input.hostDeviceId) ||
      typeof input.ownershipId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
        input.ownershipId,
      )
    )
      throw new Error("Invalid AUN owner pairing");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = new Promise<void>((resolve, reject) => {
      route.enrollment = { ownershipId: input.ownershipId as string, resolve, reject };
      timer = setTimeout(() => reject(new Error("AUN owner pairing timed out")), 60_000);
    });
    try {
      await Promise.all([
        ready,
        (async () => {
          const sent = await sdk.call(
            "message.send",
            {
              to: input.ownerAid,
              device_id: input.hostDeviceId,
              encrypt: true,
              ttl: 30,
              need_render: false,
              payload: {
                type: "t3.aun.enroll.v1",
                action: "request",
                ownershipId: input.ownershipId,
                ...(input.peerAuthorization === true ? { peerAuthorization: true } : {}),
              },
            },
            { p2pRoute: "gateway" },
          );
          if (!isObject(sent) || sent.storage !== "volatile")
            throw new Error("AUN owner pairing delivery failed");
          if (input.peerAuthorization !== true) {
            const bound = await sdk.bindOwneraid(input.ownerAid as string, {
              batchId: input.ownershipId as string,
            });
            if (!isObject(bound) || bound.status !== "completed")
              throw new Error("AUN owner binding could not be submitted");
          }
        })(),
      ]);
      if (session.generation !== current || sessions.get(session.aid) !== session)
        throw new Error("AUN owner pairing cancelled");
      if (input.peerAuthorization !== true) {
        const consensus = await sdk.checkOwnershipConsensus(aid, true);
        if (
          session.generation !== current ||
          consensus.status !== "consensus" ||
          consensus.owner_aid !== input.ownerAid
        )
          throw new Error("AUN owner consensus is not confirmed");
      }
    } finally {
      clearTimeout(timer);
      if (routes.get(routeId) === route) route.enrollment = undefined;
    }
  };

  const send = async (routeId: string, input: Record<string, unknown>) => {
    const session = Array.from(sessions.values()).find((candidate) =>
      candidate.routes.has(routeId),
    );
    const sdk = session?.sdk;
    if (!sdk) throw new Error("AUN SDK client is not connected");
    if (
      !nonEmptyString(input.toAid) ||
      !nonEmptyString(input.toDeviceId) ||
      !isObject(input.payload) ||
      !["t3.network.v1", "t3.aun.friends.v1"].includes(String(input.payload.type))
    )
      throw new Error("Invalid AUN network message");
    const route = session.routes.get(routeId);
    if (!route || input.toAid !== route.hostAid || input.toDeviceId !== route.hostDeviceId)
      throw new Error("AUN 消息目标与共享主机不一致");
    if (JSON.stringify(input.payload).length > 131_072)
      throw new Error("AUN SDK payload exceeds the size limit");
    const generation = session.generation;
    const response = await sdk.call(
      "message.send",
      {
        to: input.toAid,
        device_id: input.toDeviceId,
        payload: input.payload,
        encrypt: true,
        ttl: 30,
        need_render: false,
      },
      { p2pRoute: "gateway" },
    );
    if (session.generation !== generation) throw new Error("AUN SDK send cancelled");
    if (!isObject(response) || response.storage !== "volatile")
      throw new Error("AUN gateway did not confirm volatile delivery");
  };

  return {
    close: async () => {
      for (const routeId of Array.from(routes.keys())) await closeRoute(routeId);
    },
    command: async (input: unknown) => {
      if (
        !isObject(input) ||
        typeof input.id !== "number" ||
        !Number.isSafeInteger(input.id) ||
        input.id < 1 ||
        !nonEmptyString(input.routeId)
      )
        return;
      const { id, routeId } = input;
      if (inFlight >= 64 && input.op !== "close") {
        post({ type: "result", id, routeId, error: REQUEST_QUEUE_FULL });
        return;
      }
      ++inFlight;
      try {
        let value: unknown;
        if (input.op === "connect") value = await connect(routeId, input);
        else if (input.op === "enroll") await enroll(routeId, input);
        else if (input.op === "send") await send(routeId, input);
        else if (input.op === "close") await closeRoute(routeId);
        else throw new Error("AUN_UNKNOWN_COMMAND");
        post({ type: "result", id, routeId, ...(value !== undefined ? { value } : {}) });
      } catch (cause) {
        post({
          type: "result",
          id,
          routeId,
          error: (cause instanceof Error ? cause.message : "AUN SDK operation failed").slice(
            0,
            512,
          ),
        });
      } finally {
        --inFlight;
      }
    },
  };
}
