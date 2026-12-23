import { expect, it, vi } from "vite-plus/test";
import { createPhoneIdentityStore } from "./identity.ts";

it("为新手机生成六位小写字母数字 AID，并在并发和不同宿主间复用", async () => {
  const values = new Map<string, string>();
  const createId = vi.fn(() => "abc123").mockReturnValueOnce("1a2b3c");
  const storage = {
    read: async (owner: string) => values.get(owner) ?? null,
    write: async (owner: string, aid: string) => {
      values.set(owner, aid);
    },
    createId,
  };
  const identities = createPhoneIdentityStore(storage);
  const [first, retry] = await Promise.all([
    identities.get("linux.agentid.cn"),
    identities.get("linux.agentid.cn"),
  ]);
  expect(first.aid).toBe("t3a-1a2b3c.agentid.cn");
  expect(first.aid).toMatch(/^t3a-[a-z0-9]{6}\.agentid\.cn$/u);
  expect(first.existing).toBe(false);
  expect(retry).toEqual({ aid: first.aid, existing: true });
  expect(createId).toHaveBeenCalledTimes(1);
  expect(await identities.get("other.agentid.cn")).toEqual({ aid: first.aid, existing: true });
  expect(await createPhoneIdentityStore(storage).get("other.agentid.cn")).toEqual({
    aid: first.aid,
    existing: true,
  });
  expect(createId).toHaveBeenCalledTimes(1);
});

it.each(["t3-android-0123456789abcdef0123456789abcdef.agentid.cn", "t3a-abc123.agentid.cn"])(
  "完整保留已注册身份 %s 及宿主授权",
  async (aid) => {
    for (const source of ["device", "owner", "route"] as const) {
      const values = new Map(
        source === "route" ? [] : [[source === "device" ? "__device__" : "linux.agentid.cn", aid]],
      );
      const createId = vi.fn(() => "def456");
      const store = createPhoneIdentityStore({
        read: async (owner) => values.get(owner) ?? null,
        write: async (owner, value) => {
          values.set(owner, value);
        },
        createId,
      });
      expect(await store.get("linux.agentid.cn", source === "route" ? aid : undefined)).toEqual({
        aid,
        existing: true,
      });
      expect(values.get("__device__")).toBe(aid);
      expect(await store.get("other.agentid.cn")).toEqual({ aid, existing: true });
      expect(createId).not.toHaveBeenCalled();
    }
  },
);

it.each(["abc12", "abc1234", "ABC123", "abc-12", "0123456789abcdef0123456789abcdef"])(
  "拒绝不符合短名格式的随机值 %s",
  async (id) => {
    const write = vi.fn();
    const store = createPhoneIdentityStore({ read: async () => null, write, createId: () => id });
    await expect(store.get("linux.agentid.cn")).rejects.toThrow("AUN 身份随机值无效");
    expect(write).not.toHaveBeenCalled();
  },
);

it("身份记录损坏或保存失败时不替换为新身份", async () => {
  const createId = vi.fn(() => "abc123");
  const identities = createPhoneIdentityStore({
    read: async () => "invalid aid",
    write: vi.fn(),
    createId,
  });
  await expect(identities.get("linux.agentid.cn")).rejects.toThrow(/identity/i);
  expect(createId).not.toHaveBeenCalled();
  const failing = createPhoneIdentityStore({
    read: async () => null,
    write: async () => {
      throw new Error("storage unavailable");
    },
    createId,
  });
  await expect(failing.get("linux.agentid.cn")).rejects.toThrow("storage unavailable");
});
