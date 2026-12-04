import { unsetInheritedGitRepositoryEnv } from "./gitRepositoryEnv.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- jsdom setup must not import the Node-only HostProcess module.
const platform = process.platform;

// A test run started from `git bisect run`, `git rebase --exec` or a hook inherits GIT_DIR. Every git
// command a test or the code under test starts would then write into that repository.
for (const name of Object.keys(unsetInheritedGitRepositoryEnv(process.env, platform))) {
  delete process.env[name];
}
