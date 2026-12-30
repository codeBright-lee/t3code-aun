// @effect-diagnostics nodeBuiltinImport:off -- 通过隔离临时目录验证真实子进程协议与清理。
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { runDesktopFriendOperation } from "./AunFriendsBridge.ts";

const sync = { type: "t3.aun.friends.v1", v: 1, kind: "sync", id: "sync-1" } as const;
const decision = {
  ...sync,
  kind: "decide",
  aid: "qwen.example.org",
  ownerAid: "owner.example.org",
  peerAid: "guest.example.org",
  requestId: "invite-1",
  revision: "rev-1",
  decision: "approve",
} as const;
async function fixture(data: unknown, expectedOperation: string, expectedInput: unknown) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-friend-cli-"));
  const config = {
    node: process.execPath,
    entry: NodePath.join(root, "entry.mjs"),
    installRoot: root,
    state: root,
    home: root,
    local: root,
  };
  await NodeFSP.writeFile(
    config.entry,
    `import assert from "node:assert/strict";
let input = ""; for await (const chunk of process.stdin) input += chunk;
assert.deepEqual(process.argv.slice(2), ["desktop", ${JSON.stringify(expectedOperation)}]);
assert.deepEqual(JSON.parse(input), ${JSON.stringify(expectedInput)});
assert.equal(process.env.AGENT_BRIDGE_STATE_DIR, ${JSON.stringify(root)});
console.log(JSON.stringify({ protocolVersion: 1, ok: true, data: ${JSON.stringify(data)} }));`,
  );
  return { config, close: () => NodeFSP.rm(root, { recursive: true, force: true }) };
}

it("refuses unconfigured desktop access without starting a process", async () => {
  await expect(runDesktopFriendOperation(undefined, sync, 1000)).rejects.toThrow();
});

it("reads the authoritative desktop pending list through the fixed CLI", async () => {
  const request = {
    id: "invite-1",
    peer: decision.peerAid,
    revision: "rev-1",
    introduction: "请添加好友",
    state: "pending",
    createdAt: 1,
    expiresAt: 8640000000000000,
  };
  const agent = {
    aid: decision.aid,
    label: "千问",
    ownerAid: decision.ownerAid,
    canApprove: true,
    requests: [
      request,
      { ...request, id: "expired", expiresAt: 1 },
      { ...request, id: "done", state: "approved" },
      { ...request, id: "no", state: "rejected", createdAt: 2 },
      { ...request, id: "invalid", state: "invalidated" },
    ],
  };
  const f = await fixture(
    { agents: [agent, { ...agent, aid: "other.example.org", canApprove: false }] },
    "friends-status",
    {},
  );
  try {
    const result = await runDesktopFriendOperation(f.config, sync, 1000);
    expect(result).toMatchObject({
      kind: "snapshot",
      requests: [
        { aid: decision.aid, requestId: request.id, peerAid: decision.peerAid, revision: "rev-1" },
      ],
    });
    if (result.kind === "snapshot") expect(result.requests).toHaveLength(1);
    expect(result).not.toHaveProperty("history");
    await expect(
      runDesktopFriendOperation(f.config, { ...sync, includeHistory: true }, 1000),
    ).resolves.toMatchObject({
      requests: [{ requestId: "invite-1", state: "pending" }],
      history: [
        { aid: decision.aid, requestId: "no", state: "rejected" },
        { aid: decision.aid, requestId: "expired", state: "expired" },
        { aid: decision.aid, requestId: "done", state: "approved" },
        { aid: decision.aid, requestId: "invalid", state: "invalidated" },
      ],
    });
  } finally {
    await f.close();
  }
});

it.each(["approved", "rejected", "processing"])(
  "returns only the desktop confirmed decision state: %s",
  async (state) => {
    const f = await fixture({ state }, "friends-mobile-decide", {
      aid: decision.aid,
      requestId: decision.requestId,
      ownerAid: decision.ownerAid,
      peerAid: decision.peerAid,
      revision: decision.revision,
      decision: decision.decision,
    });
    try {
      expect(await runDesktopFriendOperation(f.config, decision, 1000)).toEqual({
        ...sync,
        kind: "result",
        state,
      });
    } finally {
      await f.close();
    }
  },
);

it.each(["console.log('not-json')", "process.exit(1)"])(
  "does not turn an unconfirmed CLI reply into success",
  async (script) => {
    const f = await fixture({}, "friends-status", {});
    try {
      await NodeFSP.writeFile(f.config.entry, script);
      await expect(runDesktopFriendOperation(f.config, sync, 1000)).rejects.toThrow();
    } finally {
      await f.close();
    }
  },
);
