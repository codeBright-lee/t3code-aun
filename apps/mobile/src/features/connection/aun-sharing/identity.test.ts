import { expect, it, vi } from "vite-plus/test";
import { createPhoneIdentityStore } from "./identity";

it("reuses one device phone AID across multiple host owners", async () => {
  const values = new Map<string, string>();
  const createId = vi
    .fn(() => "0123456789abcdef0123456789abcdef")
    .mockReturnValueOnce("11111111111111111111111111111111");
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
  expect(first.aid).toBe("t3-android-11111111111111111111111111111111.agentid.cn");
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

it("does not replace corrupt identity records or failed persistence with a new identity", async () => {
  const createId = vi.fn(() => "0123456789abcdef0123456789abcdef");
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
