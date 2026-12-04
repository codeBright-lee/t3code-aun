type Result<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

type Identity = { aid: string; deviceId: string; isPrivateKeyValid: () => boolean };
type SdkClient = {
  connect: (options: {
    connect_mode: "immediate";
    auto_reconnect: true;
    connection_kind: "long";
  }) => Promise<unknown>;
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
  let client: SdkClient | undefined;
  let generation = 0;
  let subscriptions: Array<{ unsubscribe: () => unknown }> = [];
  let connectingGeneration: number | undefined;
  let inFlight = 0;
  let identityAid: string | undefined;
  let enrollment:
    | {
        ownerAid: string;
        hostDeviceId: string;
        ownershipId: string;
        resolve: () => void;
        reject: (error: Error) => void;
      }
    | undefined;

  const close = async () => {
    ++generation;
    enrollment?.reject(new Error("AUN owner pairing cancelled"));
    enrollment = undefined;
    identityAid = undefined;
    connectingGeneration = undefined;
    for (const subscription of subscriptions.splice(0)) subscription.unsubscribe();
    const previous = client;
    client = undefined;
    await previous?.close();
  };

  const connect = async (input: Record<string, unknown>) => {
    if (connectingGeneration !== undefined)
      throw new Error("AUN SDK connection is already starting");
    if (!nonEmptyString(input.aid)) throw new Error("AUN aid is required");
    const closing = close();
    const current = generation;
    connectingGeneration = current;
    try {
      const assertCurrent = () => {
        if (current !== generation) throw new Error("AUN SDK connection cancelled");
      };
      await closing;
      assertCurrent();
      const aid = input.aid.trim();
      let loaded = await store.load(aid);
      assertCurrent();
      if (!loaded.ok && loaded.error.code === "CERT_NOT_FOUND" && input.createIdentity === true) {
        if (!nonEmptyString(input.ownerAid))
          throw new Error("AUN owner AID is required to create a phone identity");
        const registered = await store.register(aid, { type: "agent", owner: input.ownerAid });
        assertCurrent();
        if (!registered.ok) throw new Error(registered.error.message);
        loaded = await store.load(aid);
        assertCurrent();
      }
      if (!loaded.ok) throw new Error(loaded.error.message);
      const identity = loaded.data.aid;
      if (!identity.isPrivateKeyValid())
        throw new Error("AUN identity requires a valid private key on this device");
      if (!nonEmptyString(identity.deviceId)) throw new Error("AUN SDK identity has no device id");
      identityAid = identity.aid;
      const next = createClient(identity);
      client = next;
      subscriptions = [
        next.on("message.received", (message) => {
          if (
            current !== generation ||
            !isObject(message) ||
            message.encrypted !== true ||
            !isObject(message.e2ee) ||
            message.e2ee.version !== "v2" ||
            !nonEmptyString(message.from) ||
            !nonEmptyString(message.sender_device_id) ||
            !isObject(message.payload)
          )
            return;
          if (message.direction === "outbound_sync") return;
          if (message.payload.type === "t3.aun.enroll.v1") {
            if (
              enrollment &&
              message.from === enrollment.ownerAid &&
              message.sender_device_id === enrollment.hostDeviceId &&
              message.payload.action === "ready" &&
              message.payload.ownershipId === enrollment.ownershipId
            )
              enrollment.resolve();
            return;
          }
          if (message.payload.type !== "t3.network.v1") return;
          post({
            type: "message",
            fromAid: message.from,
            fromDeviceId: message.sender_device_id,
            payload: message.payload,
          });
        }),
        next.on("state_change", (state) => {
          if (current !== generation || !isObject(state) || typeof state.state !== "string") return;
          post({ type: "connection-state", connected: state.state === "ready" });
        }),
      ];
      try {
        await next.connect({
          connect_mode: "immediate",
          auto_reconnect: true,
          connection_kind: "long",
        });
        assertCurrent();
      } catch (error) {
        if (current === generation) await close();
        throw error;
      }
      return { aid: identity.aid, deviceId: identity.deviceId };
    } finally {
      if (connectingGeneration === current) connectingGeneration = undefined;
    }
  };

  const enroll = async (input: Record<string, unknown>) => {
    const active = client;
    const aid = identityAid;
    const current = generation;
    if (!active || !aid || enrollment) throw new Error("AUN owner pairing is unavailable");
    if (
      !nonEmptyString(input.ownerAid) ||
      !nonEmptyString(input.hostDeviceId) ||
      typeof input.ownershipId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
        input.ownershipId,
      )
    )
      throw new Error("Invalid AUN owner pairing");
    const ownerAid = input.ownerAid;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = new Promise<void>((resolve, reject) => {
      enrollment = {
        ownerAid,
        hostDeviceId: input.hostDeviceId as string,
        ownershipId: input.ownershipId as string,
        resolve,
        reject,
      };
      timer = setTimeout(() => reject(new Error("AUN owner pairing timed out")), 60_000);
    });
    // Both branches are observed immediately so closing during an SDK request cannot leak a rejection.
    try {
      await Promise.all([
        ready,
        (async () => {
          const sent = await active.call(
            "message.send",
            {
              to: ownerAid,
              device_id: input.hostDeviceId,
              encrypt: true,
              ttl: 30,
              need_render: false,
              payload: {
                type: "t3.aun.enroll.v1",
                action: "request",
                ownershipId: input.ownershipId,
              },
            },
            { p2pRoute: "gateway" },
          );
          if (!isObject(sent) || sent.storage !== "volatile")
            throw new Error("AUN owner pairing delivery failed");
          const bound = await active.bindOwneraid(ownerAid, {
            batchId: input.ownershipId as string,
          });
          if (!isObject(bound) || bound.status !== "completed")
            throw new Error("AUN owner binding could not be submitted");
        })(),
      ]);
      if (generation !== current) throw new Error("AUN owner pairing cancelled");
      const consensus = await active.checkOwnershipConsensus(aid, true);
      if (
        generation !== current ||
        consensus.status !== "consensus" ||
        consensus.owner_aid !== ownerAid
      )
        throw new Error("AUN owner consensus is not confirmed");
    } finally {
      clearTimeout(timer);
      if (generation === current) enrollment = undefined;
    }
  };

  const send = async (input: Record<string, unknown>) => {
    if (!client) throw new Error("AUN SDK client is not connected");
    if (
      !nonEmptyString(input.toAid) ||
      !isObject(input.payload) ||
      input.payload.type !== "t3.network.v1" ||
      (input.toDeviceId !== undefined && !nonEmptyString(input.toDeviceId))
    )
      throw new Error("Invalid AUN network message");
    if (JSON.stringify(input.payload).length > 131_072)
      throw new Error("AUN SDK payload exceeds the size limit");
    const current = generation;
    const response = await client.call(
      "message.send",
      {
        to: input.toAid,
        ...(input.toDeviceId !== undefined ? { device_id: input.toDeviceId } : {}),
        payload: input.payload,
        encrypt: true,
        ttl: 30,
        need_render: false,
      },
      { p2pRoute: "gateway" },
    );
    if (current !== generation) throw new Error("AUN SDK send cancelled");
    if (!isObject(response) || response.storage !== "volatile")
      throw new Error("AUN gateway did not confirm volatile delivery");
  };

  return {
    close,
    command: async (input: unknown) => {
      if (
        !isObject(input) ||
        typeof input.id !== "number" ||
        !Number.isSafeInteger(input.id) ||
        input.id < 1
      )
        return;
      const id = input.id;
      if (inFlight >= 64 && input.op !== "close") {
        post({ type: "result", id, error: new Error("AUN SDK request queue is full").message });
        return;
      }
      ++inFlight;
      try {
        let value: unknown;
        if (input.op === "connect") value = await connect(input);
        else if (input.op === "enroll") await enroll(input);
        else if (input.op === "send") await send(input);
        else if (input.op === "close") await close();
        else throw new Error("Unknown AUN SDK command");
        post({ type: "result", id, ...(value !== undefined ? { value } : {}) });
      } catch (error) {
        post({
          type: "result",
          id,
          error: (error instanceof Error ? error.message : "AUN SDK operation failed").slice(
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
