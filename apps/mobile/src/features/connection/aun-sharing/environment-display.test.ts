import { describe, expect, it } from "vite-plus/test";
import { aunEnvironmentDisplayLabel, aunHostAidForEnvironment } from "./environment-display";

const routes = [
  {
    saved: {
      environmentId: "environment-a",
      port: 41001,
      hostAid: "mac-a.agentid.cn",
    },
  },
  {
    saved: {
      environmentId: "environment-b",
      port: 41002,
      hostAid: "linux-b.agentid.cn",
    },
  },
];

describe("AUN 环境显示", () => {
  it.each([
    "127.0.0.1",
    "127.0.0.1:41001",
    "http://127.0.0.1:41001",
    "localhost",
    "http://localhost:41001/",
  ])("用宿主 AID 替换默认回环标题 %s", (label) => {
    expect(aunEnvironmentDisplayLabel(label, "mac-a.agentid.cn")).toBe("mac-a.agentid.cn");
  });

  it("保留自定义标题和非 AUN 环境标题", () => {
    expect(aunEnvironmentDisplayLabel("我的 Mac", "mac-a.agentid.cn")).toBe("我的 Mac");
    expect(aunEnvironmentDisplayLabel("127.0.0.1", undefined)).toBe("127.0.0.1");
  });
  it("仅为环境和端口匹配的回环地址显示对应宿主 AID", () => {
    expect(aunHostAidForEnvironment(routes, "environment-a", "http://127.0.0.1:41001")).toBe(
      "mac-a.agentid.cn",
    );
    expect(aunHostAidForEnvironment(routes, "environment-b", "http://127.0.0.1:41002")).toBe(
      "linux-b.agentid.cn",
    );
    expect(
      aunHostAidForEnvironment(routes, "environment-a", "http://127.0.0.1:41002"),
    ).toBeUndefined();
  });

  it("保持普通地址和未登记环境的显示", () => {
    expect(
      aunHostAidForEnvironment(routes, "environment-a", "https://mac-a.example.test"),
    ).toBeUndefined();
    expect(
      aunHostAidForEnvironment(routes, "other-environment", "http://127.0.0.1:41001"),
    ).toBeUndefined();
  });
});
