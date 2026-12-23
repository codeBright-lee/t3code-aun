import type { AunNetworkConfig, AunNetworkSnapshot, createAunNetwork } from "./network.ts";

export type SavedAunRoute = AunNetworkConfig & {
  readonly routeId: string;
  readonly port: number;
  readonly enabled: boolean;
  readonly environmentId?: string;
};

export type AunRouteSnapshot = {
  readonly loaded: boolean;
  readonly routes: ReadonlyArray<AunNetworkSnapshot & { readonly saved: SavedAunRoute }>;
  readonly error?: string;
};

function decodeRoute(value: unknown, createId: () => string): SavedAunRoute {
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
    (route.environmentId !== undefined && typeof route.environmentId !== "string") ||
    (route.routeId !== undefined && typeof route.routeId !== "string")
  )
    throw new Error("Invalid saved AUN route");
  return {
    routeId: typeof route.routeId === "string" ? route.routeId : createId(),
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
  readonly network: (
    routeId: string,
    phoneAid: string,
    prepare: () => Promise<unknown>,
  ) => ReturnType<typeof createAunNetwork>;
  readonly createId: () => string;
}) {
  const saved = new Map<string, SavedAunRoute>();
  const networks = new Map<string, ReturnType<typeof createAunNetwork>>();
  const signals = new Map<string, AbortSignal | undefined>();
  const generations = new Map<string, number>();
  const starting = new Map<string, Promise<string | undefined>>();
  const errors = new Map<string, string>();
  const subscribers = new Set<() => void>();
  let loaded = false;
  let loading: Promise<void> | undefined;
  let writing = Promise.resolve();
  let error: string | undefined;
  let state: AunRouteSnapshot = { loaded, routes: [] };

  const publish = (cause?: unknown, routeId?: string) => {
    if (routeId === undefined) {
      if (cause !== undefined) error = cause instanceof Error ? cause.message : String(cause);
    } else if (cause === undefined) errors.delete(routeId);
    else errors.set(routeId, cause instanceof Error ? cause.message : String(cause));
    state = {
      loaded,
      routes: Array.from(saved.values(), (route) => ({
        ...(networks.get(route.routeId)?.getSnapshot() ?? { status: "disabled" as const }),
        ...(errors.has(route.routeId) ? { error: errors.get(route.routeId) } : {}),
        saved: route,
      })),
      ...(error === undefined ? {} : { error }),
    };
    // 订阅者可能在通知时取消再订阅；固定本轮列表，避免遍历重复访问新订阅。
    const currentSubscribers = [...subscribers];
    for (const subscriber of currentSubscribers) subscriber();
  };
  const getNetwork = (routeId: string, phoneAid: string) => {
    let network = networks.get(routeId);
    if (!network) {
      network = dependencies.network(routeId, phoneAid, () => restoreRoute(routeId));
      network.subscribe(() => publish(undefined, routeId));
      networks.set(routeId, network);
    }
    return network;
  };
  const startNetwork = (
    routeId: string,
    network: ReturnType<typeof createAunNetwork>,
    config: AunNetworkConfig,
  ) => {
    const pending = network.start(config).finally(() => {
      if (starting.get(routeId) === pending) starting.delete(routeId);
    });
    starting.set(routeId, pending);
    return pending;
  };
  const persist = () => {
    publish();
    const value =
      saved.size === 0 ? null : JSON.stringify({ version: 2, routes: Array.from(saved.values()) });
    const pending = writing.then(() => dependencies.write(value));
    writing = pending.catch((cause: unknown) => publish(cause));
    return pending;
  };
  const load = () => {
    loading ??= dependencies
      .read()
      .then((raw) => {
        if (raw !== null) {
          const decoded: unknown = JSON.parse(raw);
          const values =
            typeof decoded === "object" &&
            decoded !== null &&
            "routes" in decoded &&
            Array.isArray(decoded.routes)
              ? decoded.routes
              : [decoded];
          for (const value of values) {
            const route = decodeRoute(value, dependencies.createId);
            if (saved.has(route.routeId)) throw new Error("Duplicate saved AUN route id");
            saved.set(route.routeId, route);
          }
        }
        loaded = true;
        publish();
      })
      .catch((cause: unknown) => {
        publish(cause);
        throw cause;
      });
    return loading;
  };
  const restoreRoute = async (routeId: string): Promise<string | undefined> => {
    await load();
    const route = saved.get(routeId);
    if (!route?.enabled) return undefined;
    const network = getNetwork(route.routeId, route.phoneAid);
    if (network.getSnapshot().status === "ready") return network.getSnapshot().origin;
    const pending = starting.get(routeId) ?? startNetwork(routeId, network, route);
    return pending;
  };
  const findByEnvironment = (environmentId: string) =>
    Array.from(saved.values()).find((route) => route.environmentId === environmentId);
  const removeEnvironment = async (environmentId: string) => {
    await load().catch(() => undefined);
    const route = findByEnvironment(environmentId);
    if (!route) return;
    generations.set(route.routeId, (generations.get(route.routeId) ?? 0) + 1);
    saved.delete(route.routeId);
    signals.delete(route.routeId);
    errors.delete(route.routeId);
    await persist();
    const network = networks.get(route.routeId);
    networks.delete(route.routeId);
    await network?.dispose();
  };

  return {
    getSnapshot: () => state,
    subscribe: (subscriber: () => void) => {
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },
    load,
    phoneAid: async () => {
      await load();
      return saved.values().next().value?.phoneAid;
    },
    restore: async () => {
      await load();
      await Promise.all(
        Array.from(saved.values(), (route) =>
          route.enabled ? restoreRoute(route.routeId) : undefined,
        ),
      );
    },
    connect: async (
      input: AunNetworkConfig & {
        readonly signal?: AbortSignal;
        readonly routeFor?: string;
        readonly createPhoneIdentity?: boolean;
      },
    ) => {
      await load();
      const existing = input.routeFor
        ? findByEnvironment(input.routeFor)
        : Array.from(saved.values()).find(
            (route) =>
              route.phoneAid === input.phoneAid &&
              route.hostAid === input.hostAid &&
              route.hostDeviceId === input.hostDeviceId,
          );
      if (
        existing &&
        (existing.phoneAid !== input.phoneAid ||
          existing.hostAid !== input.hostAid ||
          existing.hostDeviceId !== input.hostDeviceId)
      )
        throw new Error(
          "Remove the current AUN environment before changing its AID or host device",
        );
      const routeId = existing?.routeId ?? dependencies.createId();
      if (!existing && saved.has(routeId)) throw new Error("Duplicate saved AUN route id");
      const network = getNetwork(routeId, input.phoneAid);
      let pending = starting.get(routeId);
      while (pending) {
        await pending.catch(() => undefined);
        pending = starting.get(routeId);
      }
      const generation = (generations.get(routeId) ?? 0) + 1;
      generations.set(routeId, generation);
      signals.set(routeId, input.signal);
      const origin = await startNetwork(routeId, network, {
        phoneAid: input.phoneAid,
        hostAid: input.hostAid,
        hostDeviceId: input.hostDeviceId,
        ...(input.ownershipId === undefined ? {} : { ownershipId: input.ownershipId }),
        ...(input.createPhoneIdentity === undefined
          ? {}
          : { createPhoneIdentity: input.createPhoneIdentity }),
        ...(existing === undefined ? {} : { port: existing.port }),
      });
      if (generations.get(routeId) !== generation || input.signal?.aborted)
        throw new Error("AUN connection was cancelled");
      const route: SavedAunRoute = {
        routeId,
        phoneAid: input.phoneAid,
        hostAid: input.hostAid,
        hostDeviceId: input.hostDeviceId,
        port: Number(new URL(origin).port),
        enabled: true,
        ...(existing?.environmentId === undefined ? {} : { environmentId: existing.environmentId }),
      };
      saved.set(routeId, route);
      await persist();
      return origin;
    },
    bindOrigin: async (httpBaseUrl: string, environmentId: string) => {
      const url = new URL(httpBaseUrl);
      if (url.hostname !== "127.0.0.1") return;
      await load();
      const route = Array.from(saved.values()).find((value) => value.port === Number(url.port));
      if (!route) return;
      if (route.environmentId !== undefined && route.environmentId !== environmentId)
        throw new Error(
          "AUN host now reports a different environment; remove the saved AUN environment first",
        );
      saved.set(route.routeId, { ...route, environmentId });
      await persist();
    },
    canUseOrigin: async (httpBaseUrl: string) => {
      const url = new URL(httpBaseUrl);
      if (url.hostname !== "127.0.0.1") return true;
      try {
        await load();
        const route = Array.from(saved.values()).find((value) => value.port === Number(url.port));
        if (!route || url.origin !== `http://127.0.0.1:${route.port}`) return true;
        return (await getNetwork(route.routeId, route.phoneAid).reserve(route.port)) === url.origin;
      } catch (cause) {
        publish(cause);
        return false;
      }
    },
    disconnect: async (environmentId: string) => {
      await load();
      const route = findByEnvironment(environmentId);
      if (!route) return;
      generations.set(route.routeId, (generations.get(route.routeId) ?? 0) + 1);
      await networks.get(route.routeId)?.suspend();
      saved.set(route.routeId, { ...route, enabled: false });
      await persist();
    },
    setEnvironmentEnabled: async (environmentId: string, enabled: boolean) => {
      await load();
      const route = findByEnvironment(environmentId);
      if (!route) return;
      saved.set(route.routeId, { ...route, enabled });
      await persist();
      if (enabled) await restoreRoute(route.routeId);
      else {
        generations.set(route.routeId, (generations.get(route.routeId) ?? 0) + 1);
        await networks.get(route.routeId)?.suspend();
      }
    },
    removeEnvironment,
    reconcileRoutes: async (environmentId: string, httpBaseUrls: ReadonlyArray<string>) => {
      await load().catch(() => undefined);
      const route = findByEnvironment(environmentId);
      if (!route) return;
      const origin = `http://127.0.0.1:${route.port}`;
      if (!httpBaseUrls.some((url) => new URL(url).origin === origin))
        await removeEnvironment(environmentId);
    },
    resetUnpaired: async (signal?: AbortSignal, onlyRouteId?: string) => {
      await load();
      for (const routeId of new Set([...signals.keys(), ...saved.keys()])) {
        if (onlyRouteId !== undefined && routeId !== onlyRouteId) continue;
        if (saved.get(routeId)?.environmentId !== undefined) continue;
        if (signal !== undefined && signals.get(routeId) !== signal) continue;
        generations.set(routeId, (generations.get(routeId) ?? 0) + 1);
        saved.delete(routeId);
        signals.delete(routeId);
        const network = networks.get(routeId);
        networks.delete(routeId);
        await network?.dispose();
      }
      await persist();
    },
    sdkStateChanged: (routeId: string, status: string, cause?: string) => {
      const network = networks.get(routeId);
      if (status === "error") network?.fail(cause ?? "AUN connection lost");
      else if (
        status === "connected" &&
        saved.get(routeId)?.enabled &&
        network?.getSnapshot().status === "error"
      )
        void restoreRoute(routeId).catch((error) => publish(error, routeId));
    },
    reportError: (cause: unknown, routeId?: string) => publish(cause, routeId),
  };
}
