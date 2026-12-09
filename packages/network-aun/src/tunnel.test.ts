import { describe, expect, it, vi } from "vite-plus/test";
import {
  createTunnel,
  decodeBase64,
  encodeBase64,
  MAX_CHUNK_BYTES,
  MAX_STREAMS,
  STREAM_TIMEOUT_MS,
  WINDOW_BYTES,
  type Peer,
  type TunnelFrame,
  type TunnelStream,
} from "./tunnel.ts";

const phone: Peer = { aid: "phone.example.org", deviceId: "phone-device" };
const host: Peer = { aid: "host.example.org", deviceId: "host-device" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function pair(onOpen: (stream: TunnelStream) => void = (stream) => stream.accept()) {
  const sent: Array<{ from: Peer; frame: TunnelFrame }> = [];
  const opens: TunnelStream[] = [];
  const left = createTunnel({
    send: async (_peer, frame) => {
      sent.push({ from: phone, frame });
      await right.receive(phone, frame);
    },
    accept: (peer) => peer.aid === host.aid && peer.deviceId === host.deviceId,
    onOpen: (_peer, stream) => {
      stream.close("unexpected inbound open");
    },
  });
  const right = createTunnel({
    send: async (_peer, frame) => {
      sent.push({ from: host, frame });
      await left.receive(host, frame);
    },
    accept: (peer) => peer.aid === phone.aid && peer.deviceId === phone.deviceId,
    onOpen: (_peer, stream) => {
      opens.push(stream);
      onOpen(stream);
    },
  });
  return {
    left,
    right,
    sent,
    opens,
    close: () => {
      left.close();
      right.close();
    },
  };
}

describe("AUN byte tunnel", () => {
  it("gates reads on backend acceptance and delivers one binary block before end", async () => {
    const inbound = deferred<TunnelStream>();
    const received = deferred<Uint8Array>();
    const network = pair((stream) => {
      inbound.resolve(stream);
    });
    try {
      const stream = network.left.open(host);
      const remote = await inbound.promise;
      let ready = false;
      void stream.ready.then(() => {
        ready = true;
      });
      expect(ready).toBe(false);
      remote.onData(async (data) => {
        received.resolve(data);
      });
      remote.accept();
      await stream.ready;
      const bytes = new Uint8Array([0, 255, 128, 13, 10]);
      await stream.write(bytes);
      expect(await received.promise).toEqual(bytes);
      expect(network.sent.some(({ frame }) => frame.kind === "end")).toBe(false);
    } finally {
      network.close();
    }
  });

  it("retains both byte directions and orders half-close after consumed data", async () => {
    const input = deferred<void>();
    const reply = deferred<Uint8Array>();
    const ended = deferred<void>();
    const network = pair((remote) => {
      remote.onData(async (data) => {
        expect(data).toEqual(new Uint8Array([1, 2, 3]));
        await input.promise;
        await remote.write(new Uint8Array([4, 5]));
      });
      remote.onEnd(() => {
        ended.resolve();
      });
      remote.accept();
    });
    try {
      const stream = network.left.open(host);
      stream.onData(async (data) => {
        reply.resolve(data);
      });
      await stream.ready;
      await stream.write(new Uint8Array([1, 2, 3]));
      await stream.end();
      expect(network.sent.some(({ frame }) => frame.kind === "ack")).toBe(false);
      input.resolve();
      expect(await reply.promise).toEqual(new Uint8Array([4, 5]));
      await ended.promise;
    } finally {
      network.close();
    }
  });

  it.each(["local", "remote"])(
    "reclaims abandoned %s half-closes before reconnecting",
    async (side) => {
      vi.useFakeTimers();
      const network = pair();
      const closed = vi.fn();
      try {
        const streams = Array.from({ length: MAX_STREAMS }, () => network.left.open(host));
        await Promise.all(streams.map((stream) => stream.ready));
        for (const stream of streams) stream.onClose(closed);
        const closing = side === "local" ? streams : network.opens;
        await Promise.all(closing.map((stream) => stream.end()));
        expect(() => network.left.open(host)).toThrow("Too many active tunnel streams");

        await vi.advanceTimersByTimeAsync(STREAM_TIMEOUT_MS);
        expect(closed).toHaveBeenCalledTimes(MAX_STREAMS);
        const replacement = network.left.open(host);
        await replacement.ready;
      } finally {
        network.close();
        vi.useRealTimers();
      }
    },
  );

  it("keeps half-closed streams while reverse bytes progress and leaves open streams alone", async () => {
    vi.useFakeTimers();
    const received: number[] = [];
    const network = pair();
    const closed = vi.fn();
    try {
      const idle = network.left.open(host);
      const halfClosed = network.left.open(host);
      idle.onClose(closed);
      halfClosed.onClose(closed);
      halfClosed.onData((bytes) => {
        received.push(bytes[0]!);
      });
      await Promise.all([idle.ready, halfClosed.ready]);
      await halfClosed.end();
      for (let index = 0; index < 3; index += 1) {
        await vi.advanceTimersByTimeAsync(STREAM_TIMEOUT_MS - 1);
        await network.opens[1]!.write(new Uint8Array([index]));
      }
      expect(received).toEqual([0, 1, 2]);
      expect(closed).not.toHaveBeenCalled();
      await network.opens[1]!.end();
      expect(closed).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(STREAM_TIMEOUT_MS);
      expect(closed).toHaveBeenCalledTimes(1);
      await idle.end();
    } finally {
      network.close();
      vi.useRealTimers();
    }
  });

  it("bounds a slow stream's window while another stream progresses", async () => {
    const consume = deferred<void>();
    const firstData = deferred<void>();
    const otherData = deferred<void>();
    let count = 0;
    const network = pair((remote) => {
      count += 1;
      const slow = count === 1;
      remote.onData(async () => {
        if (slow) {
          firstData.resolve();
          await consume.promise;
        } else otherData.resolve();
      });
      remote.accept();
    });
    try {
      const slow = network.left.open(host);
      await slow.ready;
      const block = new Uint8Array(MAX_CHUNK_BYTES);
      for (let bytes = 0; bytes < WINDOW_BYTES; bytes += block.length) await slow.write(block);
      await firstData.promise;
      let admitted = false;
      const pending = slow.write(block).then(() => {
        admitted = true;
      });
      const other = network.left.open(host);
      await other.ready;
      await other.write(new Uint8Array([1]));
      await otherData.promise;
      expect(admitted).toBe(false);
      consume.resolve();
      await pending;
      expect(admitted).toBe(true);
    } finally {
      consume.resolve();
      network.close();
    }
  });

  it("buffers a bounded out-of-order gap and consumes duplicate data once", async () => {
    const inbound = deferred<TunnelStream>();
    const arrived = deferred<void>();
    const consumed: number[] = [];
    const outbound: TunnelFrame[] = [];
    const tunnel = createTunnel({
      send: async (_peer, frame) => {
        outbound.push(frame);
      },
      accept: () => true,
      onOpen: (_peer, stream) => {
        inbound.resolve(stream);
        stream.onData(async (data) => {
          consumed.push(data[0]!);
          if (consumed.length === 2) arrived.resolve();
        });
        stream.accept();
      },
    });
    try {
      const id = "out-of-order-stream";
      await tunnel.receive(phone, { type: "t3.network.v1", v: 1, id, kind: "open" });
      await (
        await inbound.promise
      ).ready;
      const ready = outbound.find((frame) => frame.kind === "ready");
      if (ready?.kind !== "ready") throw new Error("missing ready");
      const base = { type: "t3.network.v1", v: 1, id, token: ready.token };
      await tunnel.receive(phone, {
        ...base,
        kind: "data",
        seq: 1,
        data: encodeBase64(new Uint8Array([2])),
      });
      await tunnel.receive(phone, {
        ...base,
        kind: "data",
        seq: 1,
        data: encodeBase64(new Uint8Array([2])),
      });
      expect(consumed).toEqual([]);
      await tunnel.receive(phone, {
        ...base,
        kind: "data",
        seq: 0,
        data: encodeBase64(new Uint8Array([1])),
      });
      await arrived.promise;
      expect(consumed).toEqual([1, 2]);
    } finally {
      tunnel.close();
    }
  });

  it("rejects unauthorized peers, oversized and malformed frames, and stale tokens", async () => {
    const network = pair((remote) => {
      remote.onData(async () => {
        throw new Error("stale data reached backend");
      });
      remote.accept();
    });
    try {
      const id = "stranger-stream";
      await network.right.receive(
        { ...phone, aid: "stranger.example.org" },
        { type: "t3.network.v1", v: 1, id, kind: "open" },
      );
      expect(network.opens).toHaveLength(0);
      const stream = network.left.open(host);
      await stream.ready;
      await network.right.receive(phone, {
        type: "t3.network.v1",
        v: 1,
        id: stream.id,
        token: "old-generation-token",
        kind: "data",
        seq: 0,
        data: "AQ==",
      });
      expect(network.sent.some(({ frame }) => frame.kind === "ack")).toBe(false);
      await expect(stream.write(new Uint8Array(MAX_CHUNK_BYTES + 1))).rejects.toThrow();
      await network.right.receive(phone, {
        type: "t3.network.v1",
        v: 1,
        id: stream.id,
        kind: "data",
        seq: -1,
        data: "!",
      });
      expect(network.opens).toHaveLength(1);
    } finally {
      network.close();
    }
  });

  it("does not reopen completed stream ids and limits active streams", async () => {
    const network = pair();
    try {
      const stream = network.left.open(host);
      await stream.ready;
      const original = network.sent.find(({ frame }) => frame.kind === "open")!.frame;
      stream.close();
      await network.right.receive(phone, original);
      expect(network.opens).toHaveLength(1);
      for (let index = 0; index < MAX_STREAMS; index++) {
        const active = network.left.open(host);
        await active.ready;
      }
      expect(() => network.left.open(host)).toThrow();
    } finally {
      network.close();
    }
  });

  it("rejects pending readiness and writes on shutdown", async () => {
    vi.useFakeTimers();
    const sent: TunnelFrame[] = [];
    const tunnel = createTunnel({
      send: async (_peer, frame) => {
        sent.push(frame);
      },
      accept: () => true,
      onOpen: () => {},
    });
    try {
      const stream = tunnel.open(host);
      const failed = expect(stream.ready).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(STREAM_TIMEOUT_MS);
      await failed;
      expect(sent[0]?.kind).toBe("open");
      const next = tunnel.open(host);
      const pendingReady = expect(next.ready).rejects.toThrow(/Tunnel/);
      const pendingWrite = expect(next.write(new Uint8Array([1]))).rejects.toThrow(/Tunnel/);
      tunnel.close();
      await Promise.all([pendingReady, pendingWrite]);
    } finally {
      tunnel.close();
      vi.useRealTimers();
    }
  });

  it("validates base64 without corrupting arbitrary bytes", () => {
    const data = Uint8Array.from({ length: 256 }, (_, index) => index);
    expect(decodeBase64(encodeBase64(data))).toEqual(data);
    for (const invalid of ["A", "A!==", "!!!!", "AB=="])
      expect(() => decodeBase64(invalid)).toThrow();
  });

  it("encodes native bridge bytes without browser base64 globals", () => {
    vi.stubGlobal("btoa", undefined);
    vi.stubGlobal("atob", undefined);
    try {
      for (const [bytes, encoded] of [
        [[], ""],
        [[255], "/w=="],
        [[0, 255], "AP8="],
        [[0, 255, 128], "AP+A"],
      ] as const) {
        const data = new Uint8Array(bytes);
        expect(encodeBase64(data)).toBe(encoded);
        expect(decodeBase64(encoded)).toEqual(data);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses an injected native cryptographic id source for streams and tokens", async () => {
    const sent: TunnelFrame[] = [];
    const source = vi.fn(() => "x".repeat(43));
    const tunnel = createTunnel({
      createId: source,
      send: async (_peer, frame) => {
        sent.push(frame);
      },
      accept: () => true,
      onOpen: (_peer, stream) => {
        void stream.accept();
      },
    });
    vi.stubGlobal("crypto", undefined);
    try {
      expect(tunnel.open(host).id).toBe("x".repeat(43));
      await tunnel.receive(phone, {
        type: "t3.network.v1",
        v: 1,
        id: "native-inbound",
        kind: "open",
      });
      expect(sent.find((frame) => frame.kind === "ready")).toMatchObject({ token: "x".repeat(43) });
      expect(source).toHaveBeenCalledTimes(2);
    } finally {
      tunnel.close();
      vi.unstubAllGlobals();
    }
  });

  it("expires an unfilled sequence gap instead of waiting forever", async () => {
    vi.useFakeTimers();
    const outbound: TunnelFrame[] = [];
    const consumed: Uint8Array[] = [];
    const closed: Array<string | undefined> = [];
    const tunnel = createTunnel({
      send: async (_peer, frame) => {
        outbound.push(frame);
      },
      accept: () => true,
      onOpen: (_peer, stream) => {
        stream.onData((data) => {
          consumed.push(data);
        });
        stream.onClose((reason) => {
          closed.push(reason);
        });
        void stream.accept();
      },
    });
    try {
      await tunnel.receive(phone, { type: "t3.network.v1", v: 1, id: "missing-gap", kind: "open" });
      const ready = outbound.find((frame) => frame.kind === "ready");
      if (ready?.kind !== "ready") throw new Error("missing ready");
      await tunnel.receive(phone, {
        type: "t3.network.v1",
        v: 1,
        id: ready.id,
        kind: "data",
        token: ready.token,
        seq: 1,
        data: "AQ==",
      });
      await vi.advanceTimersByTimeAsync(STREAM_TIMEOUT_MS);
      expect(closed[0]).toMatch(/timed out/);
      expect(consumed).toEqual([]);
    } finally {
      tunnel.close();
      vi.useRealTimers();
    }
  });

  it("clears a filled gap's deadline while the consumer remains slow", async () => {
    vi.useFakeTimers();
    const outbound: TunnelFrame[] = [];
    const consume = deferred<void>();
    const consumed = deferred<void>();
    const closed: Array<string | undefined> = [];
    const tunnel = createTunnel({
      send: async (_peer, frame) => {
        outbound.push(frame);
      },
      accept: () => true,
      onOpen: (_peer, stream) => {
        stream.onData(async (data) => {
          if (data[0] === 1) await consume.promise;
          else consumed.resolve();
        });
        stream.onClose((reason) => {
          closed.push(reason);
        });
        void stream.accept();
      },
    });
    try {
      await tunnel.receive(phone, { type: "t3.network.v1", v: 1, id: "filled-gap", kind: "open" });
      const ready = outbound.find((frame) => frame.kind === "ready");
      if (ready?.kind !== "ready") throw new Error("missing ready");
      const base = { type: "t3.network.v1", v: 1, id: ready.id, token: ready.token, kind: "data" };
      await tunnel.receive(phone, { ...base, seq: 1, data: "Ag==" });
      await vi.advanceTimersByTimeAsync(STREAM_TIMEOUT_MS - 1);
      await tunnel.receive(phone, { ...base, seq: 0, data: "AQ==" });
      await vi.advanceTimersByTimeAsync(STREAM_TIMEOUT_MS);
      expect(closed).toEqual([]);
      consume.resolve();
      await consumed.promise;
    } finally {
      consume.resolve();
      tunnel.close();
      vi.useRealTimers();
    }
  });

  it("ignores reordered acknowledgements and rejects conflicting duplicate bytes", async () => {
    const queued: TunnelFrame[] = [];
    const consumed = deferred<void>();
    const errors: string[] = [];
    const tunnel = createTunnel({
      send: async (_peer, frame) => {
        queued.push(frame);
      },
      accept: () => true,
      onOpen: () => {},
    });
    try {
      const stream = tunnel.open(host);
      stream.onClose((reason) => {
        errors.push(reason ?? "closed");
      });
      stream.onData(() => {
        consumed.resolve();
      });
      const token = "a".repeat(43);
      const base = { type: "t3.network.v1", v: 1, id: stream.id, token };
      await tunnel.receive(host, { ...base, kind: "ready" });
      await stream.ready;
      await stream.write(new Uint8Array([1]));
      await stream.write(new Uint8Array([2]));
      await tunnel.receive(host, { ...base, kind: "ack", next: 2 });
      await tunnel.receive(host, { ...base, kind: "ack", next: 1 });
      expect(errors).toEqual([]);
      await tunnel.receive(host, { ...base, kind: "data", seq: 1, data: "AQ==" });
      await tunnel.receive(host, { ...base, kind: "data", seq: 1, data: "Ag==" });
      expect(errors).toHaveLength(1);
    } finally {
      tunnel.close();
    }
  });

  it("releases a full send window when the peer stops acknowledging", async () => {
    vi.useFakeTimers();
    const tunnel = createTunnel({ send: async () => {}, accept: () => true, onOpen: () => {} });
    try {
      const stream = tunnel.open(host);
      await tunnel.receive(host, {
        type: "t3.network.v1",
        v: 1,
        id: stream.id,
        kind: "ready",
        token: "a".repeat(43),
      });
      for (let index = 0; index < WINDOW_BYTES / MAX_CHUNK_BYTES; index += 1)
        await stream.write(new Uint8Array(MAX_CHUNK_BYTES));
      let failed = false;
      const blocked = stream.write(new Uint8Array([1])).catch(() => {
        failed = true;
      });
      await vi.advanceTimersByTimeAsync(STREAM_TIMEOUT_MS);
      expect(failed).toBe(true);
      await blocked;
    } finally {
      tunnel.close();
      vi.useRealTimers();
    }
  });

  it("cleans up a failed open even if the error observer throws", async () => {
    const closed: Array<string | undefined> = [];
    const tunnel = createTunnel({
      send: async () => {},
      accept: () => true,
      onOpen: (_peer, stream) => {
        stream.onClose((reason) => {
          closed.push(reason);
        });
        throw new Error("backend unavailable");
      },
      onError: () => {
        throw new Error("observer unavailable");
      },
    });
    try {
      await tunnel.receive(phone, { type: "t3.network.v1", v: 1, id: "failed-open", kind: "open" });
      expect(closed).toEqual(["Tunnel open handler failed"]);
    } finally {
      tunnel.close();
    }
  });

  it("rejects data beyond a declared EOF before delivering it", async () => {
    const outbound: TunnelFrame[] = [];
    const consumed: Uint8Array[] = [];
    const closed: Array<string | undefined> = [];
    const tunnel = createTunnel({
      send: async (_peer, frame) => {
        outbound.push(frame);
      },
      accept: () => true,
      onOpen: (_peer, stream) => {
        stream.onData((data) => {
          consumed.push(data);
        });
        stream.onClose((reason) => {
          closed.push(reason);
        });
        void stream.accept();
      },
    });
    try {
      await tunnel.receive(phone, {
        type: "t3.network.v1",
        v: 1,
        id: "data-after-eof",
        kind: "open",
      });
      const ready = outbound.find((frame) => frame.kind === "ready");
      if (ready?.kind !== "ready") throw new Error("missing ready");
      const base = { type: "t3.network.v1", v: 1, id: ready.id, token: ready.token };
      await tunnel.receive(phone, { ...base, kind: "end", next: 0 });
      await tunnel.receive(phone, { ...base, kind: "data", seq: 0, data: "AQ==" });
      expect(closed).toEqual(["Tunnel data exceeds declared end"]);
      expect(consumed).toEqual([]);
    } finally {
      tunnel.close();
    }
  });
});
