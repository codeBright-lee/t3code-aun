// @effect-diagnostics globalTimers:off -- this platform-neutral transport owns its stream deadlines without an Effect runtime.
export const MAX_CHUNK_BYTES = 16 * 1024;
export const WINDOW_BYTES = 256 * 1024;
export const MAX_STREAMS = 64;
export const STREAM_TIMEOUT_MS = 30_000;
const MAX_GAP_FRAMES = WINDOW_BYTES / MAX_CHUNK_BYTES;
const MAX_STREAM_ID_TOMBSTONES = 256;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export type Peer = { readonly aid: string; readonly deviceId: string };
type FrameBase = { readonly type: "t3.network.v1"; readonly v: 1; readonly id: string };
export type TunnelFrame =
  | (FrameBase & { readonly kind: "open" })
  | (FrameBase & { readonly kind: "ready"; readonly token: string })
  | (FrameBase & {
      readonly kind: "data";
      readonly token: string;
      readonly seq: number;
      readonly data: string;
    })
  | (FrameBase & { readonly kind: "ack"; readonly token: string; readonly next: number })
  | (FrameBase & { readonly kind: "end"; readonly token: string; readonly next: number })
  | (FrameBase & { readonly kind: "close"; readonly token: string; readonly reason?: string });

export type TunnelStream = {
  readonly id: string;
  readonly ready: Promise<void>;
  accept(): Promise<void>;
  write(data: Uint8Array): Promise<void>;
  end(): Promise<void>;
  close(reason?: string): void;
  onData(handler: (data: Uint8Array) => void | Promise<void>): () => void;
  onEnd(handler: () => void | Promise<void>): () => void;
  onClose(handler: (reason?: string) => void): () => void;
};

type TunnelOptions = {
  readonly createId?: () => string;
  readonly send: (peer: Peer, frame: TunnelFrame) => Promise<void>;
  readonly accept: (peer: Peer) => boolean;
  readonly onOpen: (peer: Peer, stream: TunnelStream) => void;
  readonly onError?: (error: Error) => void;
};

type Flow = {
  sendNext: number;
  sendAck: number;
  receiveNext: number;
  receiveQueue: Map<number, Uint8Array>;
  receiveBytes: number;
  sending: number;
  waiters: Array<() => void>;
  ended: boolean;
  endSeen?: number;
};

type State = "opening" | "pending-acceptance" | "open" | "closed";
type InternalStream = TunnelStream & {
  peer: Peer;
  local: boolean;
  token?: string;
  state: State;
  outbound: Flow;
  inbound: Flow;
  inboundEnded: boolean;
  closeReason: string | undefined;
  readyTimer: ReturnType<typeof setTimeout>;
  readyPromise: Promise<void>;
  acceptOnce?: Promise<void>;
  draining: boolean;
  gapTimer?: ReturnType<typeof setTimeout>;
  ackTimer?: ReturnType<typeof setTimeout>;
  halfCloseTimer?: ReturnType<typeof setTimeout>;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  resolveClosed: (reason?: string) => void;
  dataHandler?: (data: Uint8Array) => void | Promise<void>;
  endHandler?: () => void | Promise<void>;
  closeHandler?: (reason?: string) => void;
};

const frameHeaderIsValid = (value: Record<string, unknown>) =>
  value.type === "t3.network.v1" &&
  value.v === 1 &&
  typeof value.id === "string" &&
  value.id.length > 0 &&
  value.id.length <= 64;

export function encodeBase64(bytes: Uint8Array): string {
  let encoded = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!;
    const b = bytes[index + 1] ?? 0;
    const c = bytes[index + 2] ?? 0;
    encoded +=
      BASE64_ALPHABET[a >>> 2]! +
      BASE64_ALPHABET[((a & 3) << 4) | (b >>> 4)]! +
      (index + 1 < bytes.length ? BASE64_ALPHABET[((b & 15) << 2) | (c >>> 6)]! : "=") +
      (index + 2 < bytes.length ? BASE64_ALPHABET[c & 63]! : "=");
  }
  return encoded;
}

export function decodeBase64(value: string): Uint8Array {
  if (
    value.length > Math.ceil(MAX_CHUNK_BYTES / 3) * 4 ||
    value.length % 4 !== 0 ||
    !BASE64.test(value)
  )
    throw new Error("Invalid base64 data");
  const length = (value.length / 4) * 3 - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  if (length > MAX_CHUNK_BYTES) throw new Error("Tunnel data chunk is too large");
  const output = new Uint8Array(length);
  for (let index = 0, cursor = 0; index < value.length; index += 4) {
    const a = BASE64_ALPHABET.indexOf(value[index]!);
    const b = BASE64_ALPHABET.indexOf(value[index + 1]!);
    const c = value[index + 2] === "=" ? 0 : BASE64_ALPHABET.indexOf(value[index + 2]!);
    const d = value[index + 3] === "=" ? 0 : BASE64_ALPHABET.indexOf(value[index + 3]!);
    output[cursor++] = (a << 2) | (b >>> 4);
    if (cursor < length) output[cursor++] = ((b & 15) << 4) | (c >>> 2);
    if (cursor < length) output[cursor++] = ((c & 3) << 6) | d;
  }
  if (encodeBase64(output) !== value) throw new Error("Non-canonical base64 data");
  return output;
}

export function parseTunnelFrame(value: unknown): TunnelFrame | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const frame = value as Record<string, unknown>;
  if (!frameHeaderIsValid(frame)) return null;
  if (frame.kind === "open")
    return { type: "t3.network.v1", v: 1, id: frame.id as string, kind: "open" };
  if (frame.kind === "ready") {
    return typeof frame.token === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(frame.token)
      ? { type: "t3.network.v1", v: 1, id: frame.id as string, kind: "ready", token: frame.token }
      : null;
  }
  if (frame.kind === "data") {
    const decoded = typeof frame.data === "string" ? decodeBase64Safely(frame.data) : null;
    return typeof frame.token === "string" &&
      Number.isSafeInteger(frame.seq) &&
      (frame.seq as number) >= 0 &&
      decoded !== null
      ? {
          type: "t3.network.v1",
          v: 1,
          id: frame.id as string,
          kind: "data",
          token: frame.token,
          seq: frame.seq as number,
          data: frame.data as string,
        }
      : null;
  }
  if (frame.kind === "ack" || frame.kind === "end") {
    return typeof frame.token === "string" &&
      Number.isSafeInteger(frame.next) &&
      (frame.next as number) >= 0
      ? {
          type: "t3.network.v1",
          v: 1,
          id: frame.id as string,
          token: frame.token,
          kind: frame.kind,
          next: frame.next as number,
        }
      : null;
  }
  if (frame.kind === "close") {
    return typeof frame.token === "string" &&
      (frame.reason === undefined ||
        (typeof frame.reason === "string" && frame.reason.length <= 256))
      ? {
          type: "t3.network.v1",
          v: 1,
          id: frame.id as string,
          token: frame.token,
          kind: "close",
          ...(typeof frame.reason === "string" ? { reason: frame.reason } : {}),
        }
      : null;
  }
  return null;
}

const decodeBase64Safely = (value: string): Uint8Array | null => {
  try {
    return decodeBase64(value);
  } catch {
    return null;
  }
};

const peerKey = (peer: Peer) => `${peer.aid}\0${peer.deviceId}`;
const token = () => {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return encodeBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};
const flow = (): Flow => ({
  sendNext: 0,
  sendAck: 0,
  receiveNext: 0,
  receiveQueue: new Map(),
  receiveBytes: 0,
  sending: 0,
  waiters: [],
  ended: false,
});

export function createTunnel(options: TunnelOptions) {
  const streams = new Map<string, InternalStream>();
  const tombstones = new Map<string, number>();
  let generation = 0;
  let closed = false;
  const createId = options.createId ?? token;

  const report = (error: unknown) => {
    try {
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
    } catch {}
  };
  const rememberClosed = (key: string) => {
    const at = ++generation;
    tombstones.set(key, at);
    if (tombstones.size > MAX_STREAM_ID_TOMBSTONES) {
      const oldest = [...tombstones].reduce((a, b) => (a[1] < b[1] ? a : b));
      tombstones.delete(oldest[0]);
    }
  };
  const message = (
    stream: InternalStream,
    kind: TunnelFrame["kind"],
    extras: Record<string, string | number> = {},
  ): TunnelFrame =>
    ({
      type: "t3.network.v1",
      v: 1,
      id: stream.id,
      kind,
      ...extras,
    }) as TunnelFrame;
  const transmit = async (stream: InternalStream, frame: TunnelFrame) => {
    try {
      await options.send(stream.peer, frame);
    } catch (error) {
      report(error);
      terminate(stream, "AUN send failed", false);
      throw error;
    }
  };
  const wakeWriters = (flowState: Flow) => {
    for (const wake of flowState.waiters.splice(0)) wake();
  };
  const terminate = (stream: InternalStream, reason?: string, notify = true) => {
    if (stream.state === "closed") return;
    stream.state = "closed";
    clearTimeout(stream.readyTimer);
    clearTimeout(stream.gapTimer);
    clearTimeout(stream.ackTimer);
    clearTimeout(stream.halfCloseTimer);
    streams.delete(stream.id);
    rememberClosed(`${peerKey(stream.peer)}\0${stream.id}`);
    stream.rejectReady(new Error(reason ?? "Tunnel stream closed"));
    stream.closeReason = reason;
    wakeWriters(stream.outbound);
    wakeWriters(stream.inbound);
    stream.resolveClosed(reason);
    stream.closeHandler?.(reason);
    if (notify && stream.token)
      void transmit(
        stream,
        message(stream, "close", {
          token: stream.token,
          ...(reason ? { reason: reason.slice(0, 256) } : {}),
        }),
      ).catch(report);
  };

  const updateHalfCloseDeadline = (stream: InternalStream) => {
    if (stream.state !== "open" || (!stream.inboundEnded && !stream.outbound.ended)) return;
    clearTimeout(stream.halfCloseTimer);
    stream.halfCloseTimer = setTimeout(
      () => terminate(stream, "Tunnel half-close timed out"),
      STREAM_TIMEOUT_MS,
    );
  };

  const createStream = (peer: Peer, id: string, local: boolean, state: State): InternalStream => {
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let resolveClosed!: (reason?: string) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    void readyPromise.catch(() => {});
    const closedPromise = new Promise<string | undefined>((resolve) => {
      resolveClosed = resolve;
    });
    const stream: InternalStream = {
      id,
      peer,
      local,
      state,
      outbound: flow(),
      inbound: flow(),
      inboundEnded: false,
      draining: false,
      closeReason: undefined,
      readyPromise,
      readyTimer: setTimeout(() => terminate(stream, "Tunnel stream timed out"), STREAM_TIMEOUT_MS),
      resolveReady,
      rejectReady,
      resolveClosed,
      get ready() {
        return readyPromise;
      },
      accept() {
        if (stream.state !== "pending-acceptance")
          return Promise.reject(new Error("Tunnel stream is not awaiting acceptance"));
        if (stream.acceptOnce) return stream.acceptOnce;
        stream.acceptOnce = (async () => {
          stream.token = createId();
          stream.state = "open";
          await transmit(stream, message(stream, "ready", { token: stream.token }));
          if (streams.has(id)) {
            clearTimeout(stream.readyTimer);
            stream.resolveReady();
          }
        })();
        return stream.acceptOnce;
      },
      async write(data) {
        if (stream.state === "opening") await stream.ready;
        else if (stream.state !== "open") throw new Error("Tunnel stream is closed");
        if (stream.outbound.ended) throw new Error("Tunnel output has ended");
        if (!(data instanceof Uint8Array) || data.length > MAX_CHUNK_BYTES || data.length === 0) {
          throw new Error("Invalid tunnel data chunk");
        }
        const flowState = stream.outbound;
        while (
          stream.state === "open" &&
          flowState.sendNext - flowState.sendAck >= MAX_GAP_FRAMES
        ) {
          await new Promise<void>((resolve) => flowState.waiters.push(resolve));
        }
        if (stream.state !== "open") throw new Error("Tunnel stream is closed");
        const seq = flowState.sendNext++;
        updateHalfCloseDeadline(stream);
        if (stream.ackTimer === undefined)
          stream.ackTimer = setTimeout(
            () => terminate(stream, "Tunnel acknowledgement timed out"),
            STREAM_TIMEOUT_MS,
          );
        flowState.sending += data.length;
        void transmit(
          stream,
          message(stream, "data", {
            token: stream.token!,
            seq,
            data: encodeBase64(data),
          }),
        )
          .catch(report)
          .finally(() => {
            flowState.sending -= data.length;
          });
      },
      async end() {
        if (stream.state === "opening") await stream.ready;
        if (stream.state !== "open") throw new Error("Tunnel stream is closed");
        if (stream.outbound.ended) return;
        stream.outbound.ended = true;
        updateHalfCloseDeadline(stream);
        await transmit(
          stream,
          message(stream, "end", { token: stream.token!, next: stream.outbound.sendNext }),
        );
        finishHalfClosed(stream);
      },
      close(reason) {
        terminate(stream, reason);
      },
      onData(handler) {
        stream.dataHandler = handler;
        return () => {
          if (stream.dataHandler === handler) delete stream.dataHandler;
        };
      },
      onEnd(handler) {
        stream.endHandler = handler;
        return () => {
          if (stream.endHandler === handler) delete stream.endHandler;
        };
      },
      onClose(handler) {
        stream.closeHandler = handler;
        if (stream.state === "closed") handler(stream.closeReason);
        return () => {
          if (stream.closeHandler === handler) delete stream.closeHandler;
        };
      },
    };
    void closedPromise.then((reason) => {
      stream.closeReason = reason;
    });
    return stream;
  };

  const finishHalfClosed = (stream: InternalStream) => {
    if (
      stream.inboundEnded &&
      stream.outbound.ended &&
      stream.outbound.sendAck === stream.outbound.sendNext
    )
      terminate(stream, undefined, false);
  };
  const updateGapDeadline = (stream: InternalStream) => {
    const state = stream.inbound;
    const missing =
      !state.receiveQueue.has(state.receiveNext) &&
      (state.receiveQueue.size > 0 ||
        (state.endSeen !== undefined && state.endSeen > state.receiveNext));
    if (!missing) {
      clearTimeout(stream.gapTimer);
      delete stream.gapTimer;
    } else if (stream.gapTimer === undefined) {
      stream.gapTimer = setTimeout(
        () => terminate(stream, "Tunnel sequence gap timed out"),
        STREAM_TIMEOUT_MS,
      );
    }
  };
  const drain = async (stream: InternalStream) => {
    if (stream.draining) return;
    stream.draining = true;
    const state = stream.inbound;
    try {
      while (stream.state === "open") {
        const data = state.receiveQueue.get(state.receiveNext);
        if (!data) break;
        if (!stream.dataHandler) {
          terminate(stream, "Tunnel stream has no consumer");
          return;
        }
        try {
          await stream.dataHandler(data);
        } catch (error) {
          report(error);
          terminate(stream, "Tunnel consumer failed");
          return;
        }
        if (stream.state !== "open") return;
        state.receiveQueue.delete(state.receiveNext);
        state.receiveBytes -= data.length;
        state.receiveNext += 1;
        updateGapDeadline(stream);
        void transmit(
          stream,
          message(stream, "ack", { token: stream.token!, next: state.receiveNext }),
        ).catch(report);
      }
      if (
        stream.state === "open" &&
        state.endSeen !== undefined &&
        state.receiveNext === state.endSeen &&
        !stream.inboundEnded
      ) {
        stream.inboundEnded = true;
        updateHalfCloseDeadline(stream);
        try {
          await stream.endHandler?.();
        } catch (error) {
          report(error);
          terminate(stream, "Tunnel end handler failed");
          return;
        }
        finishHalfClosed(stream);
      }
    } finally {
      stream.draining = false;
    }
  };

  const receive = async (peer: Peer, raw: unknown) => {
    const frame = parseTunnelFrame(raw);
    if (!frame) return;
    const key = `${peerKey(peer)}\0${frame.id}`;
    if (frame.kind === "open") {
      if (closed || streams.has(frame.id) || tombstones.has(key) || !options.accept(peer)) return;
      if (streams.size >= MAX_STREAMS) return;
      const incoming = createStream(peer, frame.id, false, "pending-acceptance");
      streams.set(incoming.id, incoming);
      try {
        options.onOpen(peer, incoming);
      } catch (error) {
        report(error);
        terminate(incoming, "Tunnel open handler failed");
      }
      return;
    }
    const stream = streams.get(frame.id);
    if (!stream || peerKey(stream.peer) !== peerKey(peer) || stream.state === "closed") return;
    if (frame.kind === "ready" && stream.local && stream.state === "opening" && !stream.token) {
      stream.token = frame.token;
      stream.state = "open";
      clearTimeout(stream.readyTimer);
      stream.resolveReady();
      return;
    }
    if (
      !stream.token ||
      !("token" in frame) ||
      stream.token !== frame.token ||
      stream.state !== "open"
    )
      return;
    if (frame.kind === "data") {
      const data = decodeBase64Safely(frame.data);
      const state = stream.inbound;
      if (!data || frame.seq < state.receiveNext) return;
      if (state.endSeen !== undefined && frame.seq >= state.endSeen) {
        terminate(stream, "Tunnel data exceeds declared end");
        return;
      }
      if (
        frame.seq - state.receiveNext >= MAX_GAP_FRAMES ||
        (!state.receiveQueue.has(frame.seq) && state.receiveBytes + data.length > WINDOW_BYTES)
      ) {
        terminate(stream, "Tunnel receive window exceeded");
        return;
      }
      if (frame.seq >= state.receiveNext) {
        const existing = state.receiveQueue.get(frame.seq);
        if (existing !== undefined) {
          if (
            existing.length !== data.length ||
            existing.some((byte, index) => byte !== data[index])
          )
            terminate(stream, "Conflicting duplicate tunnel data");
          return;
        }
        if (!state.receiveQueue.has(frame.seq)) {
          state.receiveQueue.set(frame.seq, data);
          state.receiveBytes += data.length;
        }
        updateHalfCloseDeadline(stream);
        updateGapDeadline(stream);
        void drain(stream).catch(report);
      }
      return;
    }
    if (frame.kind === "ack") {
      const state = stream.outbound;
      if (frame.next > state.sendNext) {
        terminate(stream, "Invalid tunnel acknowledgement");
        return;
      }
      if (frame.next <= state.sendAck) return;
      state.sendAck = frame.next;
      updateHalfCloseDeadline(stream);
      clearTimeout(stream.ackTimer);
      delete stream.ackTimer;
      if (state.sendAck < state.sendNext)
        stream.ackTimer = setTimeout(
          () => terminate(stream, "Tunnel acknowledgement timed out"),
          STREAM_TIMEOUT_MS,
        );
      wakeWriters(state);
      finishHalfClosed(stream);
      return;
    }
    if (frame.kind === "end") {
      const state = stream.inbound;
      if (frame.next < state.receiveNext || state.endSeen !== undefined) {
        terminate(stream, "Invalid tunnel end");
        return;
      }
      if (frame.next - state.receiveNext > MAX_GAP_FRAMES) {
        terminate(stream, "Tunnel end exceeds receive window");
        return;
      }
      if ([...state.receiveQueue.keys()].some((seq) => seq >= frame.next)) {
        terminate(stream, "Tunnel end precedes received data");
        return;
      }
      state.endSeen = frame.next;
      updateGapDeadline(stream);
      void drain(stream).catch(report);
      return;
    }
    if (frame.kind === "close") terminate(stream, frame.reason, false);
  };

  return {
    open(peer: Peer): TunnelStream {
      if (closed) throw new Error("Tunnel is closed");
      if (!peer.aid || !peer.deviceId || peer.aid.length > 256 || peer.deviceId.length > 256)
        throw new Error("Invalid tunnel peer");
      if (streams.size >= MAX_STREAMS) throw new Error("Too many active tunnel streams");
      let id = createId();
      const prefix = `${peerKey(peer)}\0`;
      while (streams.has(id) || tombstones.has(prefix + id)) id = createId();
      const outgoing = createStream(peer, id, true, "opening");
      streams.set(id, outgoing);
      void transmit(outgoing, message(outgoing, "open")).catch(report);
      return outgoing;
    },
    receive,
    closePeer(peer: Peer) {
      for (const stream of streams.values())
        if (peerKey(stream.peer) === peerKey(peer)) terminate(stream, "Peer revoked");
    },
    close() {
      if (closed) return;
      closed = true;
      for (const stream of streams.values()) terminate(stream, "Tunnel stopped");
    },
  };
}
