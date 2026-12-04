export function createPhoneIdentityStore(storage: {
  read: (owner: string) => Promise<string | null>;
  write: (owner: string, aid: string) => Promise<void>;
  createId: () => string;
}) {
  const pending = new Map<string, Promise<string>>();
  return {
    get: (owner: string) => {
      let value = pending.get(owner);
      if (!value) {
        value = (async () => {
          const saved = await storage.read(owner);
          if (saved !== null) {
            if (!/^t3-android-[a-f0-9]{32}\.agentid\.cn$/u.test(saved))
              throw new Error("Invalid saved AUN phone identity");
            return saved;
          }
          const id = storage.createId();
          if (!/^[a-f0-9]{32}$/u.test(id)) throw new Error("Invalid AUN identity randomness");
          const aid = `t3-android-${id}.agentid.cn`;
          await storage.write(owner, aid);
          return aid;
        })().catch((error: unknown) => {
          pending.delete(owner);
          throw error;
        });
        pending.set(owner, value);
      }
      return value;
    },
  };
}
