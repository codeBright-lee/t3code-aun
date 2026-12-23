import { AIDStore, AUNClient, type JsonObject } from "@agentunion/fastaun-browser";

import { createBrowserAunRuntime } from "@t3tools/network-aun/client/browser-sdk-runtime";

declare global {
  interface Window {
    ReactNativeWebView: { postMessage: (message: string) => void };
  }
}

let runtime: ReturnType<typeof createBrowserAunRuntime> | undefined;

function post(message: Record<string, unknown>) {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- The native WebView bridge takes one string.
  window.ReactNativeWebView.postMessage(JSON.stringify(message));
}

export function initialize({ encryptionSeed }: { encryptionSeed: string }) {
  if (!window.isSecureContext || !globalThis.crypto?.subtle || !globalThis.indexedDB)
    throw new Error("AUN SDK requires secure browser storage and WebCrypto");
  const store = new AIDStore({
    aunPath: "t3-android-network",
    encryptionSeed,
    slotId: "t3-network",
    verifySsl: true,
  });
  runtime = createBrowserAunRuntime({
    store,
    createClient: (identity) => {
      const client = new AUNClient(identity);
      return {
        connect: (options) => client.connect(options),
        close: () => client.close(),
        bindOwneraid: (aid, options) => client.bindOwneraid(aid, options),
        checkOwnershipConsensus: (aid, force) => client.checkOwnershipConsensus(aid, force),
        on: (event, handler) => client.on(event, handler),
        call: (method, params, options) => client.call(method, params as JsonObject, options),
      };
    },
    post,
  });
  post({ type: "host-ready" });
}

export function command(input: unknown) {
  void runtime?.command(input);
}

export function shutdown() {
  void runtime?.close();
  runtime = undefined;
}
