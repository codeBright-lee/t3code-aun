import type { SavedAunRoute } from "@t3tools/network-aun/client/route-manager";

export function aunEnvironmentDisplayLabel(label: string, hostAid: string | undefined): string {
  return hostAid !== undefined &&
    /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost)(?::\d+)?\/?$/iu.test(label.trim())
    ? hostAid
    : label;
}

export function aunHostAidForEnvironment(
  routes: ReadonlyArray<{
    readonly saved: Pick<SavedAunRoute, "environmentId" | "port" | "hostAid">;
  }>,
  environmentId: string,
  displayUrl: string | null,
): string | undefined {
  if (displayUrl === null) return undefined;
  let url: URL;
  try {
    url = new URL(displayUrl);
  } catch {
    return undefined;
  }
  if (url.hostname !== "127.0.0.1") return undefined;
  return routes.find(
    ({ saved }) => saved.environmentId === environmentId && saved.port === Number(url.port),
  )?.saved.hostAid;
}
