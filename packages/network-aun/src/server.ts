import * as NodeNet from "node:net";
import { createOwnerEnrollment, type OwnerPairing } from "./enrollment.ts";
import { createTunnel, MAX_CHUNK_BYTES, type Peer, type TunnelStream } from "./tunnel.ts";

type HostStatus = {
  readonly state: "connecting" | "ready" | "error";
  readonly aid: string;
  readonly deviceId?: string;
  readonly error?: string;
};
type Connection = {
  readonly peerAid: string;
  readonly peerDeviceId: string;
  readonly localPort: number;
  readonly closed: boolean;
};
type HostOptions = {
  readonly aid: string;
  readonly aunPath: string;
  readonly encryptionSeed: string;
  readonly host: string;
  readonly port: number;
  readonly allowedPeers: ReadonlyArray<string>;
  readonly signal?: AbortSignal;
  readonly onStatus?: (status: HostStatus) => void;
  readonly onAuthorizePeer?: (aid: string) => Promise<void>;
  readonly onConnection?: (connection: Connection) => void | Promise<void>;
};
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function startAunHost(options: HostOptions) {
  if (!["127.0.0.1", "::1"].includes(options.host))
    throw new Error("AUN backend must be a fixed loopback address");
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)
    throw new Error("Invalid AUN backend port");
  if (!options.aid || !options.encryptionSeed)
    throw new Error("AUN identity and encryption seed are required");
  options.signal?.throwIfAborted();
  const { AIDStore, AUNClient } = await import("@agentunion/fastaun");
  options.signal?.throwIfAborted();
  const store = new AIDStore({
    aunPath: options.aunPath,
    encryptionSeed: options.encryptionSeed,
    verifySsl: true,
    slotId: "t3-network",
  });
  let client: InstanceType<typeof AUNClient> | undefined;
  let tunnel: ReturnType<typeof createTunnel> | undefined;
  let connected = false;
  let identityReady = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  let deviceId: string | undefined;
  const sockets = new Set<NodeNet.Socket>();
  const subscriptions: Array<{ unsubscribe(): void }> = [];
  const allowed = new Set(options.allowedPeers);
  const enrollment = createOwnerEnrollment({
    hostAid: options.aid,
    now: Date.now,
    accept: async (operationId) => {
      current();
      const result = await client!.acceptOwnershipRequest(operationId);
      current();
      if (result.status !== "completed") throw new Error("AUN owner binding failed");
    },
    checkOwner: async (aid) => {
      const result = await client!.checkOwnershipConsensus(aid, true);
      current();
      return result.status === "consensus" && result.owner_aid === options.aid;
    },
    authorize: async (aid) => {
      if (!options.onAuthorizePeer) throw new Error("AUN enrollment is unavailable");
      await options.onAuthorizePeer(aid);
      current();
      allowed.add(aid);
    },
    send: async (peer, payload) => {
      current();
      const result = await client!.call(
        "message.send",
        {
          to: peer.aid,
          device_id: peer.deviceId,
          payload,
          encrypt: true,
          ttl: 30,
          need_render: false,
        },
        { p2pRoute: "gateway" },
      );
      current();
      if (!object(result) || result.storage !== "volatile")
        throw new Error("AUN enrollment acknowledgement failed");
    },
  });
  const report = (state: HostStatus["state"], error?: string) => {
    if (!closed)
      options.onStatus?.({
        state,
        aid: options.aid,
        ...(deviceId ? { deviceId } : {}),
        ...(error ? { error } : {}),
      });
  };
  const close = () => {
    if (closing) return closing;
    closed = true;
    enrollment.set();
    connected = false;
    options.signal?.removeEventListener("abort", abort);
    for (const subscription of subscriptions.splice(0)) subscription.unsubscribe();
    const drained = Promise.all(
      [...sockets].map(
        (socket) =>
          new Promise<void>((resolve) => {
            socket.once("close", resolve);
          }),
      ),
    );
    tunnel?.close();
    tunnel = undefined;
    for (const socket of sockets) socket.destroy();
    closing = (async () => {
      try {
        await Promise.all([client?.close(), drained]);
      } finally {
        store.close();
      }
    })();
    return closing;
  };
  const abort = () => {
    void close().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  const current = () => {
    options.signal?.throwIfAborted();
    if (closed) throw new Error("AUN host stopped");
  };

  const openBackend = (peer: Peer, stream: TunnelStream) => {
    const socket = new NodeNet.Socket({ allowHalfOpen: true });
    sockets.add(socket);
    let localPort: number | undefined;
    let readEnded = false;
    socket.setNoDelay(true);
    socket.on("error", () => stream.close("T3 backend connection failed"));
    socket.once("close", (hadError) => {
      sockets.delete(socket);
      const closedPort = localPort;
      if (closedPort !== undefined)
        void Promise.resolve()
          .then(() =>
            options.onConnection?.({
              peerAid: peer.aid,
              peerDeviceId: peer.deviceId,
              localPort: closedPort,
              closed: true,
            }),
          )
          .catch(() => undefined);
      if (hadError || !readEnded) stream.close("T3 backend closed");
    });
    stream.onClose(() => socket.destroy());
    stream.onData(
      (data) =>
        new Promise<void>((resolve, reject) => {
          socket.write(data, (error) => (error ? reject(error) : resolve()));
        }),
    );
    stream.onEnd(
      () =>
        new Promise<void>((resolve) => {
          socket.end(resolve);
        }),
    );
    socket.once("connect", () => {
      void (async () => {
        current();
        if (socket.destroyed || socket.localPort === undefined)
          throw new Error("T3 backend closed during connect");
        localPort = socket.localPort;
        await options.onConnection?.({
          peerAid: peer.aid,
          peerDeviceId: peer.deviceId,
          localPort,
          closed: false,
        });
        current();
        await stream.accept();
        for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
          const bytes = chunk as Buffer;
          for (let offset = 0; offset < bytes.length; offset += MAX_CHUNK_BYTES) {
            await stream.write(bytes.subarray(offset, offset + MAX_CHUNK_BYTES));
          }
        }
        readEnded = true;
        await stream.end();
      })().catch(() => {
        stream.close("T3 backend stream failed");
        socket.destroy();
      });
    });
    socket.connect({ host: options.host, port: options.port });
  };
  const newTunnel = () =>
    createTunnel({
      accept: (peer) => connected && !closed && allowed.has(peer.aid),
      onOpen: openBackend,
      send: async (peer, frame) => {
        current();
        if (!connected || !client) throw new Error("AUN Gateway disconnected");
        const response = await client.call(
          "message.send",
          {
            to: peer.aid,
            device_id: peer.deviceId,
            payload: frame,
            encrypt: true,
            ttl: 30,
            need_render: false,
          },
          { p2pRoute: "gateway" },
        );
        current();
        if (!object(response) || response.storage !== "volatile")
          throw new Error("AUN Gateway did not confirm volatile delivery");
      },
      onError: () => report("error", "AUN network delivery failed. Reconnect this device."),
    });

  try {
    report("connecting");
    let loaded = await store.loadAsync(options.aid);
    current();
    if (!loaded.ok && loaded.error.code === "CERT_NOT_FOUND") {
      const registered = await store.register(options.aid, { type: "agent", owner: options.aid });
      current();
      if (!registered.ok) throw new Error(registered.error.message);
      loaded = await store.loadAsync(options.aid);
      current();
    }
    if (!loaded.ok) throw new Error(loaded.error.message);
    if (!loaded.data.aid.isPrivateKeyValid())
      throw new Error("AUN identity requires a private key on this device");
    deviceId = loaded.data.aid.deviceId;
    if (!deviceId) throw new Error("AUN identity has no device ID");
    client = new AUNClient(loaded.data.aid);
    subscriptions.push(
      client.on("message.received", (message) => {
        if (
          !connected ||
          closed ||
          !object(message) ||
          message.encrypted !== true ||
          !object(message.e2ee) ||
          message.e2ee.version !== "v2" ||
          typeof message.from !== "string" ||
          typeof message.sender_device_id !== "string" ||
          !message.sender_device_id ||
          message.direction === "outbound_sync"
        )
          return;
        const peer = { aid: message.from, deviceId: message.sender_device_id };
        if (object(message.payload) && message.payload.type === "t3.aun.enroll.v1") {
          void enrollment.request(peer, message.payload).catch(() => undefined);
          return;
        }
        if (!allowed.has(message.from)) return;
        void tunnel?.receive(peer, message.payload).catch(() => undefined);
      }),
    );
    subscriptions.push(
      client.on("ownership.request", (request) => {
        if (connected && !closed) void enrollment.ownership(request).catch(() => undefined);
      }),
    );
    subscriptions.push(
      client.on("state_change", (state) => {
        if (closed || !object(state)) return;
        if (state.state === "ready") {
          connected = true;
          tunnel ??= newTunnel();
          report(identityReady ? "ready" : "connecting");
        } else {
          connected = false;
          tunnel?.close();
          tunnel = undefined;
          for (const socket of sockets) socket.destroy();
          report("connecting");
        }
      }),
    );
    await client.connect({
      connect_mode: "immediate",
      auto_reconnect: true,
      connection_kind: "long",
    });
    current();
    const ownership = await client.checkOwnershipConsensus(options.aid, true);
    current();
    if (
      ownership.status !== "not_applicable" &&
      (!ownership.owner_aid || ownership.owner_aid === options.aid)
    ) {
      if (ownership.status !== "consensus") {
        const bound = await client.bindOwneraid(options.aid);
        current();
        if (bound.status !== "completed") throw new Error("AUN self-owner binding failed");
        const confirmed = await client.checkOwnershipConsensus(options.aid, true);
        current();
        if (confirmed.status !== "consensus" || confirmed.owner_aid !== options.aid)
          throw new Error("AUN self-owner consensus is not confirmed");
      }
    }
    identityReady = true;
    connected = true;
    tunnel ??= newTunnel();
    report("ready");
    return {
      close,
      setPairing: (pairing?: OwnerPairing) => {
        current();
        enrollment.set(pairing);
      },
      setAllowedPeers: (peers: ReadonlyArray<string>) => {
        current();
        const removed = [...allowed].some((aid) => !peers.includes(aid));
        allowed.clear();
        for (const aid of peers) allowed.add(aid);
        if (removed) {
          tunnel?.close();
          for (const socket of sockets) socket.destroy();
          tunnel = connected ? newTunnel() : undefined;
        }
      },
    };
  } catch (error) {
    report("error", "AUN sharing could not connect. Check the identity and Gateway.");
    await close();
    throw error;
  }
}
