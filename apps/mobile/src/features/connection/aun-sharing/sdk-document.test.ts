import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

import { AUN_SDK_ORIGIN, aunSdkDocument, canNavigateAunSdk } from "./sdk-document";

describe("AUN SDK trusted WebView document", () => {
  it("escapes configuration and bundled code so neither can terminate the script", () => {
    const seed = '</script><script>alert("seed")</script>';
    const html = aunSdkDocument(
      seed,
      "var T3AunSdk={initialize(input){return input}}; // </script>",
    );
    expect(html.match(/<script>/g)).toHaveLength(1);
    const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
    expect(NodeVM.runInNewContext(script, {})).toEqual({ encryptionSeed: seed });
  });

  it("reports bootstrap failures without exposing the secure seed or SDK exception", () => {
    const postMessage = vi.fn();
    const html = aunSdkDocument("private-seed", 'throw new Error("private-seed");');
    NodeVM.runInNewContext(html.match(/<script>([\s\S]*)<\/script>/)![1]!, {
      window: { ReactNativeWebView: { postMessage } },
    });
    expect(JSON.parse(postMessage.mock.calls[0]![0] as string)).toEqual({
      type: "host-error",
      error: "AUN SDK could not start",
    });
  });

  it("permits only the fixed synthetic secure origin and the initial blank document", () => {
    expect(AUN_SDK_ORIGIN.startsWith("https://")).toBe(true);
    expect(canNavigateAunSdk(AUN_SDK_ORIGIN)).toBe(true);
    expect(canNavigateAunSdk("about:blank")).toBe(true);
    for (const url of [
      "https://evil.example.net/",
      `${AUN_SDK_ORIGIN}redirect`,
      "javascript:alert(1)",
      "file:///data/local/tmp",
    ])
      expect(canNavigateAunSdk(url)).toBe(false);
  });
});
