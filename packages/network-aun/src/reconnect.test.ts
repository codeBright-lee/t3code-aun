// @effect-diagnostics nodeBuiltinImport:off - the external SDK needs an isolated filesystem directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { AID, AUNClient, AuthError, mapRemoteError } from "@agentunion/fastaun";
import { describe, expect, it, vi } from "vite-plus/test";

const unavailable =
  "Auth service error: Service plane unavailable for ca.get_cert; check service attachment, declared methods and route policy: no_service";
const retry = (AUNClient as unknown as { _shouldRetryReconnect: (error: Error) => boolean })
  ._shouldRetryReconnect;

describe("installed AUN Gateway recovery", () => {
  it.each([-32001, -32603])("retries temporary CA service failures with code %s", (code) => {
    const error = mapRemoteError({ code, message: unavailable });
    expect(error.retryable).toBe(true);
    expect(retry(error)).toBe(true);
  });

  it("honors an explicit server decision to stop retrying", () => {
    const error = mapRemoteError({
      code: -32001,
      message: unavailable,
      data: { retryable: false },
    });
    expect(retry(error)).toBe(false);
  });

  it("stops for authentication, permission, and method declaration errors", () => {
    expect(retry(new AuthError("token invalid"))).toBe(false);
    for (const reason of ["method_not_declared", "route_policy_denied"]) {
      const error = mapRemoteError({
        code: -32001,
        message: unavailable.replace("no_service", reason),
      });
      expect(retry(error)).toBe(false);
    }
  });

  it("continues the reconnect loop after no_service and recovers ready", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-aun-reconnect-"));
    const client = new AUNClient(
      AID._create({
        aid: "reconnect.example.org",
        aunPath: directory,
        certPem: "",
        privateKeyPem: null,
        certValid: false,
        privateKeyValid: false,
      }),
      { runtime_mode: "in_process" },
    );
    const host = client as unknown as {
      _aid: string;
      _state: string;
      _sessionParams: { access_token: string; gateway: string };
      _sessionOptions: { retry: { max_attempts: number } };
      _reconnectAbort: AbortController;
      _reconnectActive: boolean;
      _sleep: () => Promise<void>;
      _resolveGatewayCandidatesForAid: () => Promise<string[]>;
      _connectOnce: () => Promise<void>;
      _transport: { close: () => Promise<void>; isConnected: () => boolean };
      _reconnectLoop: (serverInitiated: boolean, owner: AbortController) => Promise<void>;
    };
    const gateway = "wss://gateway.example.org/aun";
    const owner = new AbortController();
    host._aid = "reconnect.example.org";
    host._sessionParams = { access_token: "test-token", gateway };
    host._sessionOptions = { retry: { max_attempts: 2 } };
    host._reconnectAbort = owner;
    host._reconnectActive = true;
    vi.spyOn(host, "_sleep").mockResolvedValue(undefined);
    vi.spyOn(host, "_resolveGatewayCandidatesForAid").mockResolvedValue([gateway]);
    vi.spyOn(host._transport, "close").mockResolvedValue(undefined);
    const connected = vi.spyOn(host._transport, "isConnected").mockReturnValue(false);
    const connect = vi
      .spyOn(host, "_connectOnce")
      .mockRejectedValueOnce(mapRemoteError({ code: -32001, message: unavailable }))
      .mockImplementationOnce(async () => {
        host._state = "ready";
        connected.mockReturnValue(true);
      });
    try {
      await host._reconnectLoop(false, owner);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(client.state).toBe("ready");
    } finally {
      await client.close();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});
