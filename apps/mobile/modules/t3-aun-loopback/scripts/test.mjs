import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const output = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-aun-loopback-"));
try {
  const compile = NodeChildProcess.spawnSync(
    "javac",
    [
      "-Xlint:all",
      "-d",
      output,
      NodePath.join(root, "android/src/main/java/expo/modules/t3aunloopback/LoopbackServer.java"),
      NodePath.join(
        root,
        "android/src/test/java/expo/modules/t3aunloopback/LoopbackServerTest.java",
      ),
    ],
    { stdio: "inherit" },
  );
  if (compile.error) throw compile.error;
  if (compile.status !== 0) process.exitCode = compile.status ?? 1;
  else {
    const run = NodeChildProcess.spawnSync(
      "java",
      ["-cp", output, "expo.modules.t3aunloopback.LoopbackServerTest"],
      { stdio: "inherit" },
    );
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  }
} finally {
  NodeFS.rmSync(output, { recursive: true, force: true });
}
