export const AUN_SDK_ORIGIN = "https://aun.t3code.invalid/";

export const canNavigateAunSdk = (url: string) => url === AUN_SDK_ORIGIN || url === "about:blank";

export function aunSdkDocument(seed: string, script: string): string {
  const configuration = JSON.stringify({ encryptionSeed: seed }).replace(/</g, "\\u003c");
  const embedded = script.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; connect-src https: wss:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'"></head><body><script>
try {
${embedded}
T3AunSdk.initialize(${configuration});
} catch {
window.ReactNativeWebView?.postMessage(JSON.stringify({type:"host-error",error:"AUN SDK could not start"}));
}
</script></body></html>`;
}
