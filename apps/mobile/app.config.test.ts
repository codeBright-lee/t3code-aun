import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";
import easConfig from "./eas.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () =>
    Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        [
          "APP_VARIANT",
          "T3CODE_MOBILE_EAS_PROJECT_ID",
          "T3CODE_MOBILE_EXPO_OWNER",
          "T3CODE_MOBILE_UPDATES_ENABLED",
          "T3CODE_MOBILE_APP_NAME",
          "T3CODE_MOBILE_EXPO_SLUG",
          "T3CODE_MOBILE_UPDATE_CHANNEL",
        ].includes(name),
      ),
    ),
}));

beforeEach(() => {
  vi.stubEnv("T3CODE_MOBILE_EAS_PROJECT_ID", undefined);
  vi.stubEnv("T3CODE_MOBILE_EXPO_OWNER", undefined);
  vi.stubEnv("T3CODE_MOBILE_UPDATES_ENABLED", undefined);
  vi.stubEnv("T3CODE_MOBILE_APP_NAME", undefined);
  vi.stubEnv("T3CODE_MOBILE_EXPO_SLUG", undefined);
  vi.stubEnv("T3CODE_MOBILE_UPDATE_CHANNEL", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it("手机修复包使用递增的可见版本和 Android 版本号", async () => {
  const config = await loadConfig("development");
  expect(config.version).toBe("2.5.19");
  expect(config.android?.versionCode).toBe(29);
  expect(config.android?.package).toBe("com.t3tools.t3code.dev");
});

it("publishes fork updates to the same Expo project used by its APK", async () => {
  const projectId = "11111111-2222-4333-8444-555555555555";
  vi.stubEnv("T3CODE_MOBILE_EAS_PROJECT_ID", ` ${projectId} `);
  vi.stubEnv("T3CODE_MOBILE_EXPO_OWNER", " aun-owner ");
  vi.stubEnv("T3CODE_MOBILE_APP_NAME", "53-code-aun");
  vi.stubEnv("T3CODE_MOBILE_EXPO_SLUG", "t3-code-aun");
  vi.stubEnv("T3CODE_MOBILE_UPDATE_CHANNEL", "aun");

  const config = await loadConfig("development");

  expect(config.updates?.url).toBe(`https://u.expo.dev/${projectId}`);
  expect(config.extra?.eas.projectId).toBe(projectId);
  expect(config.owner).toBe("aun-owner");
  expect(config.name).toBe("53-code-aun");
  expect(config.slug).toBe("t3-code-aun");
  expect(config.updates?.requestHeaders).toEqual({ "expo-channel-name": "aun" });
  expect(config.android?.package).toBe("com.t3tools.t3code.dev");
});

it.each([undefined, "", "  "])(
  "retains the upstream Expo project for unset overrides (%j)",
  async (value) => {
    vi.stubEnv("T3CODE_MOBILE_EAS_PROJECT_ID", value);
    vi.stubEnv("T3CODE_MOBILE_EXPO_OWNER", value);

    const config = await loadConfig("production");

    expect(config.updates?.url).toBe("https://u.expo.dev/d763fcb8-d37c-41ea-a773-b54a0ab4a454");
    expect(config.extra?.eas.projectId).toBe("d763fcb8-d37c-41ea-a773-b54a0ab4a454");
    expect(config.owner).toBe("pingdotgg");
    expect(config.slug).toBe("t3-code");
    expect(config.updates?.requestHeaders).toBeUndefined();
  },
);

it("builds the AUN APK with OTA enabled and the existing Android package", async () => {
  const profile = easConfig.build.aun;
  expect(profile).toBeDefined();
  expect(profile.extends).toBe("preview");
  expect(easConfig.build.preview).toMatchObject({ distribution: "internal" });
  expect(easConfig.build.preview).not.toHaveProperty("developmentClient", true);
  expect(profile.channel).toBe("aun");
  expect(profile.autoIncrement).toBe(true);
  vi.stubEnv("T3CODE_MOBILE_UPDATES_ENABLED", "0");
  for (const [name, value] of Object.entries(profile.env)) vi.stubEnv(name, value);

  const config = await loadConfig(profile.env.APP_VARIANT);

  expect(config.android?.package).toBe("com.t3tools.t3code.dev");
  expect(config.updates?.enabled).toBe(true);
  expect(config.runtimeVersion).toEqual({ policy: "fingerprint" });
});

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["development", "com.t3tools.t3code.dev"],
  ["preview", "com.t3tools.t3code.preview"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});
