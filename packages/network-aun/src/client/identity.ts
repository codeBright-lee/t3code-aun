const DEVICE_IDENTITY = "__device__";
const isPhoneAid = (value: string) =>
  /^(?:t3a-[a-z0-9]{6}|t3-android-[a-f0-9]{32})\.agentid\.cn$/u.test(value);

export function createPhoneIdentityStore(storage: {
  read: (owner: string) => Promise<string | null>;
  write: (owner: string, aid: string) => Promise<void>;
  createId: () => string;
}) {
  let pending: Promise<{ aid: string; existing: boolean }> | undefined;
  return {
    get: (legacyOwner: string, existingAid?: string) => {
      const cached = pending !== undefined;
      pending ??= (async () => {
        const saved = await storage.read(DEVICE_IDENTITY);
        if (saved !== null) {
          if (!isPhoneAid(saved)) throw new Error("Invalid saved AUN phone identity");
          return { aid: saved, existing: true };
        }
        const legacy = existingAid ?? (await storage.read(legacyOwner));
        if (legacy !== null) {
          if (!isPhoneAid(legacy)) throw new Error("Invalid saved AUN phone identity");
          await storage.write(DEVICE_IDENTITY, legacy);
          return { aid: legacy, existing: true };
        }
        const id = storage.createId();
        if (!/^[a-z0-9]{6}$/u.test(id)) throw new Error("AUN 身份随机值无效");
        const aid = `t3a-${id}.agentid.cn`;
        await storage.write(legacyOwner, aid);
        await storage.write(DEVICE_IDENTITY, aid);
        return { aid, existing: false };
      })().catch((cause: unknown) => {
        pending = undefined;
        throw cause;
      });
      return pending.then((result) => (cached ? { ...result, existing: true } : result));
    },
  };
}
