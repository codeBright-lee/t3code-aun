import type { AunNetworkConfig, AunNetworkSnapshot, createAunNetwork } from "./network";

export type SavedAunRoute = AunNetworkConfig & {
  readonly port: number;
  readonly enabled: boolean;
  readonly environmentId?: string;
};

export type AunRouteSnapshot = AunNetworkSnapshot & {
  readonly loaded: boolean;
  readonly saved: SavedAunRoute | null;
};

function decodeSavedRoute(raw: string | null): SavedAunRoute | null {
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null) throw new Error("Invalid saved AUN route");
  const route = value as Record<string, unknown>;
  if (
    typeof route.phoneAid !== "string" ||
    !route.phoneAid.trim() ||
    typeof route.hostAid !== "string" ||
    !route.hostAid.trim() ||
    typeof route.hostDeviceId !== "string" ||
    !route.hostDeviceId.trim() ||
    typeof route.port !== "number" ||
    !Number.isInteger(route.port) ||
    route.port < 1 ||
    route.port > 65535 ||
    typeof route.enabled !== "boolean" ||
    (route.environmentId !== undefined && typeof route.environmentId !== "string")
  )
    throw new Error("Invalid saved AUN route");
  return {
    phoneAid: route.phoneAid,
    hostAid: route.hostAid,
    hostDeviceId: route.hostDeviceId,
    port: route.port,
    enabled: route.enabled,
    ...(typeof route.environmentId === "string" ? { environmentId: route.environmentId } : {}),
  };
}

export function createAunRouteManager(dependencies: {
  readonly read: () => Promise<string | null>;
  readonly write: (value: string | null) => Promise<void>;
  readonly network: (prepare: () => Promise<unknown>) => ReturnType<typeof createAunNetwork>;
}) {
  let saved: SavedAunRoute | null = null;
  let loaded = false;
  let loading: Promise<void> | undefined;
  let restoring: Promise<string | undefined> | undefined;
  let generation = 0;
  let connectionSignal: AbortSignal | undefined;
  let writing = Promise.resolve();
  let network: ReturnType<typeof createAunNetwork> | undefined;
  let state: AunRouteSnapshot = { status: "disabled", loaded, saved };
  const subscribers = new Set<() => void>();
  const publish = (error?: unknown) => {
    state = {
      ...(network?.getSnapshot() ?? { status: "disabled" as const }),
      ...(error === undefined
        ? {}
        : {
            status: "error" as const,
            error: error instanceof Error ? error.message : String(error),
          }),
      loaded,
      saved,
    };
    for (const subscriber of subscribers) subscriber();
  };
  const getNetwork = () => {
    if (!network) {
      network = dependencies.network(restore);
      network.subscribe(() => publish());
    }
    return network;
  };
  const load = () => {
    loading ??= dependencies
      .read()
      .then((raw) => {
        saved = decodeSavedRoute(raw);
        loaded = true;
        publish();
      })
      .catch((error: unknown) => {
        publish(error);
        throw error;
      });
    return loading;
  };
  const persist = (route: SavedAunRoute | null) => {
    saved = route;
    publish();
    const serialized = route === null ? null : JSON.stringify(route);
    const pending = writing.then(() => dependencies.write(serialized));
    writing = pending.catch((error: unknown) => {
      publish(error);
    });
    return pending;
  };
  const restore = async (): Promise<string | undefined> => {
    await load();
    if (!saved?.enabled) return undefined;
    const active = getNetwork();
    if (active.getSnapshot().status === "ready") return active.getSnapshot().origin;
    restoring ??= active.start(saved).finally(() => {
      restoring = undefined;
    });
    return restoring;
  };
  const disconnect = async () => {
    ++generation;
    await load();
    const stopped = network?.suspend();
    if (saved !== null) await persist({ ...saved, enabled: false });
    await stopped;
  };
  const bindEnvironment = async (environmentId: string) => {
    await load();
    if (saved === null) throw new Error("AUN is not connected");
    if (saved.environmentId !== undefined && saved.environmentId !== environmentId)
      throw new Error(
        "AUN host now reports a different environment; remove the saved AUN environment first",
      );
    await persist({ ...saved, environmentId });
  };
  const removeEnvironment = async (environmentId: string) => {
    await load().catch(() => undefined);
    if (saved?.environmentId !== environmentId) return;
    ++generation;
    const stopped = network?.suspend();
    await persist(null);
    await stopped;
  };

  return {
    getSnapshot: () => state,
    subscribe: (subscriber: () => void) => {
      subscribers.add(subscriber);
      return () => {
        subscribers.delete(subscriber);
      };
    },
    load,
    restore,
    connect: async (input: AunNetworkConfig & { readonly signal?: AbortSignal }) => {
      const currentGeneration = ++generation;
      connectionSignal = input.signal;
      await load();
      if (
        saved?.environmentId !== undefined &&
        (saved.hostAid !== input.hostAid ||
          saved.hostDeviceId !== input.hostDeviceId ||
          saved.phoneAid !== input.phoneAid)
      )
        throw new Error(
          "Remove the current AUN environment before changing its AID or host device",
        );
      if (restoring) await restoring;
      if (generation !== currentGeneration) throw new Error("AUN connection was cancelled");
      const origin = await getNetwork().start({
        ...input,
        ...(saved === null ? {} : { port: saved.port }),
      });
      if (generation !== currentGeneration) throw new Error("AUN connection was cancelled");
      if (input.signal?.aborted) {
        await getNetwork().suspend();
        throw new Error("AUN connection was cancelled");
      }
      const port = Number(new URL(origin).port);
      await persist({
        phoneAid: input.phoneAid,
        hostAid: input.hostAid,
        hostDeviceId: input.hostDeviceId,
        port,
        enabled: true,
        ...(saved?.environmentId === undefined ? {} : { environmentId: saved.environmentId }),
      });
      if (
        input.signal?.aborted &&
        generation === currentGeneration &&
        saved?.environmentId === undefined
      ) {
        const stopped = getNetwork().suspend();
        await persist(null);
        await stopped;
        throw new Error("AUN connection was cancelled");
      }
      if (generation !== currentGeneration) throw new Error("AUN connection was cancelled");
      return origin;
    },
    bindEnvironment,
    bindOrigin: async (httpBaseUrl: string, environmentId: string) => {
      if (new URL(httpBaseUrl).hostname !== "127.0.0.1") return;
      await load();
      if (saved !== null && new URL(httpBaseUrl).origin === `http://127.0.0.1:${saved.port}`)
        await bindEnvironment(environmentId);
    },
    disconnect,
    canUseOrigin: async (httpBaseUrl: string) => {
      const url = new URL(httpBaseUrl);
      if (url.hostname !== "127.0.0.1") return true;
      try {
        await load();
        if (saved === null || url.origin !== `http://127.0.0.1:${saved.port}`) return true;
        return (await getNetwork().reserve(saved.port)) === url.origin;
      } catch (error) {
        publish(error);
        return false;
      }
    },
    setEnvironmentEnabled: async (environmentId: string, enabled: boolean) => {
      await load().catch(() => undefined);
      if (saved?.environmentId !== environmentId) return;
      if (!enabled) return disconnect();
      await persist({ ...saved, enabled: true });
      await restore();
    },
    removeEnvironment,
    reconcileRoutes: async (environmentId: string, httpBaseUrls: ReadonlyArray<string>) => {
      await load().catch(() => undefined);
      if (saved?.environmentId !== environmentId) return;
      const origin = `http://127.0.0.1:${saved.port}`;
      if (!httpBaseUrls.some((url) => new URL(url).origin === origin))
        await removeEnvironment(environmentId);
    },
    resetUnpaired: async (signal?: AbortSignal) => {
      await load();
      if (signal !== undefined && signal !== connectionSignal) return;
      if (saved?.environmentId !== undefined)
        throw new Error(
          "Remove the current AUN environment before changing its AID or host device",
        );
      ++generation;
      connectionSignal = undefined;
      const stopped = network?.suspend();
      await persist(null);
      await stopped;
    },
    sdkStateChanged: (status: string, error?: string) => {
      if (status === "error") network?.fail(error ?? "AUN connection lost");
      else if (
        status === "connected" &&
        saved?.enabled &&
        network?.getSnapshot().status === "error"
      )
        void restore().catch((cause: unknown) => publish(cause));
    },
    reportError: (error: unknown) => publish(error),
  };
}
