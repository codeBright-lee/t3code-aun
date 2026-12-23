// @effect-diagnostics globalTimers:off -- Client callbacks own the friend-sync timer outside an Effect runtime.
import type { createAunFriends } from "./friends.ts";
import { createTunnel, decodeBase64, encodeBase64, type TunnelStream } from "../tunnel.ts";

export type AunSocketEvent = {
  readonly type: "open" | "data" | "end" | "close";
  readonly routeId: string;
  readonly streamId: string;
  readonly data?: string;
  readonly error?: string;
};

export interface NetworkClient {
  connect(input: {
    routeId: string;
    aid: string;
    createIdentity?: boolean | undefined;
    ownerAid?: string;
    ownershipId?: string;
    hostDeviceId?: string;
  }): Promise<{ aid: string; deviceId: string }>;
  enroll?(
    routeId: string,
    input: {
      ownerAid: string;
      hostDeviceId: string;
      ownershipId: string;
      peerAuthorization?: boolean;
    },
  ): Promise<void>;
  close(routeId: string): Promise<void>;
  send(input: {
    routeId: string;
    toAid: string;
    toDeviceId: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
  onMessage(
    routeId: string,
    handler: (message: {
      fromAid: string;
      fromDeviceId: string;
      payload: Record<string, unknown>;
    }) => void,
  ): () => void;
}

interface NativeLoopback {
  start(routeId: string, preferredPort?: number): Promise<{ port: number }>;
  stop(routeId: string): Promise<void>;
  write(routeId: string, streamId: string, base64: string): Promise<void>;
  ackRead(routeId: string, streamId: string): void;
  endOutput(routeId: string, streamId: string): Promise<void>;
  close(routeId: string, streamId: string): Promise<void>;
  addListener(event: "onSocket", listener: (event: AunSocketEvent) => void): { remove(): void };
}

export type AunNetworkConfig = {
  readonly phoneAid: string;
  readonly hostAid: string;
  readonly hostDeviceId: string;
  readonly ownershipId?: string;
  readonly createPhoneIdentity?: boolean;
  readonly port?: number;
};

export type AunNetworkSnapshot = {
  readonly status: "disabled" | "starting" | "ready" | "error";
  readonly origin?: string;
  readonly phoneAid?: string;
  readonly phoneDeviceId?: string;
  readonly error?: string | undefined;
};

export function createAunNetwork({
  native,
  client,
  routeId,
  createId,
  prepare,
  friends,
}: {
  native: NativeLoopback;
  client: NetworkClient;
  routeId: string;
  createId?: () => string;
  prepare?: (() => Promise<unknown>) | undefined;
  friends?: ReturnType<typeof createAunFriends> | undefined;
}) {
  let snapshot: AunNetworkSnapshot = { status: "disabled" };
  let generation = 0;
  let reservedPort: number | undefined;
  let reserving: Promise<string> | undefined;
  let tunnel: ReturnType<typeof createTunnel> | undefined;
  let unsubscribe: (() => void) | undefined;
  let friendsTimer: ReturnType<typeof setInterval> | undefined;
  let hostPeer: { aid: string; deviceId: string } | undefined;
  const streams = new Map<string, TunnelStream>();
  const opening = new Set<string>();
  const subscribers = new Set<() => void>();
  const setSnapshot = (next: AunNetworkSnapshot) => {
    snapshot = next;
    for (const subscriber of subscribers) subscriber();
  };
  const closeSocket = (id: string) => {
    void native.close(routeId, id).catch(() => undefined);
  };
  const clearStreams = () => {
    if (friendsTimer !== undefined) clearInterval(friendsTimer);
    friendsTimer = undefined;
    friends?.disconnect(routeId);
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
      stream.onData((data) => native.write(routeId, id, encodeBase64(data)));
      stream.onEnd(() => native.endOutput(routeId, id));
      stream.onClose(() => {
        streams.delete(id);
        closeSocket(id);
      });
      void stream.ready
        .then(() => {
          if (generation === currentGeneration && streams.get(id) === stream)
            native.ackRead(routeId, id);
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
    if (event.routeId !== routeId) return;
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
              native.ackRead(routeId, event.streamId);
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
    await client.close(routeId);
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
      const { port } = await native.start(routeId, preferredPort ?? 0);
      if (preferredPort !== undefined && port !== preferredPort) {
        await native.stop(routeId);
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
      let clientConnected = false;
      try {
        await deactivate();
        if (generation !== currentGeneration) throw new Error("AUN connection was cancelled");
        setSnapshot({ status: "starting", phoneAid: config.phoneAid });
        if (!config.phoneAid.trim() || !config.hostAid.trim() || !config.hostDeviceId.trim())
          throw new Error("Phone AID, host AID and host device are required");
        await reserve(config.port);
        if (generation !== currentGeneration) throw new Error("AUN connection was cancelled");
        const identity = await client.connect({
          routeId,
          aid: config.phoneAid,
          createIdentity: config.createPhoneIdentity,
          ownerAid: config.hostAid,
          hostDeviceId: config.hostDeviceId,
          ...(config.ownershipId === undefined ? {} : { ownershipId: config.ownershipId }),
        });
        clientConnected = true;
        if (config.ownershipId) {
          if (!client.enroll) throw new Error("AUN owner pairing is unavailable");
          await client.enroll(routeId, {
            ownerAid: config.hostAid,
            hostDeviceId: config.hostDeviceId,
            ownershipId: config.ownershipId,
            peerAuthorization: config.createPhoneIdentity === false,
          });
        }
        if (generation !== currentGeneration) throw new Error("AUN connection was cancelled");
        hostPeer = { aid: config.hostAid, deviceId: config.hostDeviceId };
        const activeTunnel = createTunnel({
          ...(createId ? { createId } : {}),
          accept: (peer) => peer.aid === config.hostAid && peer.deviceId === config.hostDeviceId,
          send: (peer, payload) =>
            client.send({ routeId, toAid: peer.aid, toDeviceId: peer.deviceId, payload }),
          onOpen: (_peer, stream) => stream.close("Only the mobile client can open streams"),
        });
        tunnel = activeTunnel;
        unsubscribe = client.onMessage(routeId, (message) => {
          if (message.fromAid !== config.hostAid || message.fromDeviceId !== config.hostDeviceId)
            return;
          if (message.payload.type === "t3.aun.friends.v1") {
            friends?.receive(routeId, message.payload);
            return;
          }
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
        if (friends) {
          friends.connect(routeId, config.hostAid, (payload) =>
            client.send({
              routeId,
              toAid: config.hostAid,
              toDeviceId: config.hostDeviceId,
              payload,
            }),
          );
          friendsTimer = setInterval(() => {
            void friends.sync(routeId);
          }, 15000);
        }
        return origin;
      } catch (error) {
        if (clientConnected) await client.close(routeId).catch(() => undefined);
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
        await native.stop(routeId);
      }
    },
  };
}
