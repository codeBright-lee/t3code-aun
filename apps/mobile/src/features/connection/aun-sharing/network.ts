import {
  createTunnel,
  decodeBase64,
  encodeBase64,
  type TunnelStream,
} from "@t3tools/network-aun/mobile";

export type AunSocketEvent = {
  readonly type: "open" | "data" | "end" | "close";
  readonly streamId: string;
  readonly data?: string;
  readonly error?: string;
};

export interface NetworkClient {
  connect(input: {
    aid: string;
    createIdentity?: boolean;
    ownerAid?: string;
  }): Promise<{ aid: string; deviceId: string }>;
  enroll?(input: { ownerAid: string; hostDeviceId: string; ownershipId: string }): Promise<void>;
  close(): Promise<void>;
  send(input: {
    toAid: string;
    toDeviceId: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
  onMessage(
    handler: (message: {
      fromAid: string;
      fromDeviceId: string;
      payload: Record<string, unknown>;
    }) => void,
  ): () => void;
}

interface NativeLoopback {
  start(preferredPort?: number): Promise<{ port: number }>;
  stop(): Promise<void>;
  write(streamId: string, base64: string): Promise<void>;
  ackRead(streamId: string): void;
  endOutput(streamId: string): Promise<void>;
  close(streamId: string): Promise<void>;
  addListener(event: "onSocket", listener: (event: AunSocketEvent) => void): { remove(): void };
}

export type AunNetworkConfig = {
  readonly phoneAid: string;
  readonly hostAid: string;
  readonly hostDeviceId: string;
  readonly ownershipId?: string;
  readonly port?: number;
};

export type AunNetworkSnapshot = {
  readonly status: "disabled" | "starting" | "ready" | "error";
  readonly origin?: string;
  readonly phoneAid?: string;
  readonly phoneDeviceId?: string;
  readonly error?: string;
};

export function createAunNetwork({
  native,
  client,
  createId,
  prepare,
}: {
  native: NativeLoopback;
  client: NetworkClient;
  createId?: () => string;
  prepare?: () => Promise<unknown>;
}) {
  let snapshot: AunNetworkSnapshot = { status: "disabled" };
  let generation = 0;
  let reservedPort: number | undefined;
  let reserving: Promise<string> | undefined;
  let tunnel: ReturnType<typeof createTunnel> | undefined;
  let unsubscribe: (() => void) | undefined;
  let hostPeer: { aid: string; deviceId: string } | undefined;
  const streams = new Map<string, TunnelStream>();
  const opening = new Set<string>();
  const subscribers = new Set<() => void>();
  const setSnapshot = (next: AunNetworkSnapshot) => {
    snapshot = next;
    for (const subscriber of subscribers) subscriber();
  };
  const closeSocket = (id: string) => {
    void native.close(id).catch(() => undefined);
  };
  const clearStreams = () => {
    tunnel?.close();
    tunnel = undefined;
    hostPeer = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    for (const id of streams.keys()) closeSocket(id);
    streams.clear();
  };
  const cancelOpening = () => {
    for (const id of opening) closeSocket(id);
    opening.clear();
  };
  const openSocket = async (id: string) => {
    try {
      if (snapshot.status !== "ready" && prepare) await prepare();
      if (!opening.has(id)) return;
      if (!tunnel || !hostPeer || snapshot.status !== "ready") {
        closeSocket(id);
        return;
      }
      const stream = tunnel.open(hostPeer);
      const currentGeneration = generation;
      streams.set(id, stream);
      stream.onData((data) => native.write(id, encodeBase64(data)));
      stream.onEnd(() => native.endOutput(id));
      stream.onClose(() => {
        streams.delete(id);
        closeSocket(id);
      });
      void stream.ready
        .then(() => {
          if (generation === currentGeneration && streams.get(id) === stream) native.ackRead(id);
        })
        .catch(() => {
          stream.close();
          closeSocket(id);
        });
    } catch {
      if (opening.has(id)) closeSocket(id);
    } finally {
      opening.delete(id);
    }
  };

  const subscription = native.addListener("onSocket", (event) => {
    if (event.type === "open") {
      opening.add(event.streamId);
      void openSocket(event.streamId);
      return;
    }
    if (event.type === "close") opening.delete(event.streamId);
    const stream = streams.get(event.streamId);
    if (!stream) return;
    if (event.type === "close") {
      streams.delete(event.streamId);
      stream.close(event.error);
    } else if (event.type === "end") {
      void stream.end().catch(() => stream.close());
    } else {
      try {
        if (event.data === undefined) throw new Error("Missing TCP bytes");
        const currentGeneration = generation;
        void stream
          .write(decodeBase64(event.data))
          .then(() => {
            if (currentGeneration === generation && streams.get(event.streamId) === stream)
              native.ackRead(event.streamId);
          })
          .catch(() => stream.close());
      } catch {
        stream.close("Invalid TCP bytes");
      }
    }
  });

  const deactivate = async () => {
    clearStreams();
    setSnapshot({ status: "disabled" });
    await client.close();
  };
  const suspend = () => {
    ++generation;
    cancelOpening();
    return deactivate();
  };
  const reserve = async (preferredPort?: number): Promise<string> => {
    if (reservedPort !== undefined) {
      if (preferredPort !== undefined && preferredPort !== reservedPort)
        throw new Error("AUN is already reserving another port");
      return `http://127.0.0.1:${reservedPort}`;
    }
    reserving ??= (async () => {
      const { port } = await native.start(preferredPort ?? 0);
      if (preferredPort !== undefined && port !== preferredPort) {
        await native.stop();
        throw new Error("AUN saved port could not be restored");
      }
      reservedPort = port;
      return `http://127.0.0.1:${port}`;
    })().finally(() => {
      reserving = undefined;
    });
    return reserving;
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (subscriber: () => void) => {
      subscribers.add(subscriber);
      return () => {
        subscribers.delete(subscriber);
      };
    },
    reserve,
    start: async (config: AunNetworkConfig): Promise<string> => {
      const currentGeneration = ++generation;
      try {
        await deactivate();
        if (generation !== currentGeneration) throw new Error("AUN connection was cancelled");
        setSnapshot({ status: "starting", phoneAid: config.phoneAid });
        if (!config.phoneAid.trim() || !config.hostAid.trim() || !config.hostDeviceId.trim())
          throw new Error("Phone AID, host AID and host device are required");
        await reserve(config.port);
        if (generation !== currentGeneration) throw new Error("AUN connection was cancelled");
        const identity = await client.connect({
          aid: config.phoneAid,
          createIdentity: true,
          ownerAid: config.hostAid,
        });
        if (config.ownershipId) {
          if (!client.enroll) throw new Error("AUN owner pairing is unavailable");
          await client.enroll({
            ownerAid: config.hostAid,
            hostDeviceId: config.hostDeviceId,
            ownershipId: config.ownershipId,
          });
        }
        if (generation !== currentGeneration) throw new Error("AUN connection was cancelled");
        hostPeer = { aid: config.hostAid, deviceId: config.hostDeviceId };
        const activeTunnel = createTunnel({
          ...(createId ? { createId } : {}),
          accept: (peer) => peer.aid === config.hostAid && peer.deviceId === config.hostDeviceId,
          send: (peer, payload) =>
            client.send({ toAid: peer.aid, toDeviceId: peer.deviceId, payload }),
          onOpen: (_peer, stream) => stream.close("Only the mobile client can open streams"),
        });
        tunnel = activeTunnel;
        unsubscribe = client.onMessage((message) => {
          void activeTunnel
            .receive({ aid: message.fromAid, deviceId: message.fromDeviceId }, message.payload)
            .catch(() => undefined);
        });
        const origin = `http://127.0.0.1:${reservedPort}`;
        setSnapshot({
          status: "ready",
          origin,
          phoneAid: identity.aid,
          phoneDeviceId: identity.deviceId,
        });
        return origin;
      } catch (error) {
        if (generation === currentGeneration) {
          clearStreams();
          setSnapshot({
            status: "error",
            error: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    },
    fail: (error: string) => {
      ++generation;
      cancelOpening();
      clearStreams();
      setSnapshot({ status: "error", error });
    },
    suspend,
    dispose: async () => {
      try {
        await suspend();
      } finally {
        subscription.remove();
        reservedPort = undefined;
        await native.stop();
      }
    },
  };
}
