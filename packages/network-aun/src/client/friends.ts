import {
  isAunFriendHistory,
  isAunFriendPending,
  isAunFriendResponse,
  type AunFriendRequest,
} from "@t3tools/contracts";

type Send = (payload: Record<string, unknown>) => Promise<void>;
type View = {
  routeId: string;
  hostAid: string;
  requests: readonly AunFriendRequest[];
  pending: boolean;
  error: boolean;
  unconfirmed?: AunFriendRequest | undefined;
};
function sameRequest(a: AunFriendRequest, b: AunFriendRequest) {
  return a.aid === b.aid && a.requestId === b.requestId;
}
type Route = {
  view: View;
  send: Send;
  syncRequest?: { id: string; sentAt: number } | undefined;
  decision?: { id: string; sentAt: number; request: AunFriendRequest } | undefined;
};

export function createAunFriends(now = Date.now) {
  const routes = new Map<string, Route>();
  const listeners = new Set<() => void>();
  let snapshot: readonly View[] = [];
  let pendingCount = 0;
  let sequence = 0;
  const publish = () => {
    const time = now();
    const next = [...routes.values()].map((route) => {
      if (
        route.view.requests.some(
          (request) => isAunFriendPending(request) && request.expiresAt <= time,
        )
      ) {
        route.view = {
          ...route.view,
          requests: route.view.requests.map((request) =>
            isAunFriendPending(request) && request.expiresAt <= time
              ? { ...request, state: "expired" }
              : request,
          ),
        };
      }
      return route.view;
    });
    if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
    snapshot = next;
    pendingCount = next.reduce(
      (sum, route) => sum + route.requests.filter(isAunFriendPending).length,
      0,
    );
    for (const listener of listeners) listener();
  };
  const sync = async (routeId: string) => {
    const route = routes.get(routeId);
    if (!route) return;
    publish();
    if (route.syncRequest && now() - route.syncRequest.sentAt < 30000) return;
    if (route.syncRequest) {
      route.view = { ...route.view, error: true };
      publish();
    }
    const id = `friend-sync-${++sequence}`;
    route.syncRequest = { id, sentAt: now() };
    if (route.decision && now() - route.decision.sentAt >= 30000) {
      route.view = { ...route.view, pending: false, unconfirmed: route.decision.request };
      route.decision = undefined;
      publish();
    }
    try {
      await route.send({ type: "t3.aun.friends.v1", v: 1, kind: "sync", id, includeHistory: true });
    } catch {
      if (routes.get(routeId) !== route || route.syncRequest?.id !== id) return;
      route.syncRequest = undefined;
      route.view = { ...route.view, error: true };
      publish();
    }
  };
  return {
    getSnapshot: () => snapshot,
    getPendingCount: () => pendingCount,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    connect: (routeId: string, hostAid: string, send: Send) => {
      routes.set(routeId, {
        send,
        view: { routeId, hostAid, requests: [], pending: false, error: false },
      });
      publish();
      void sync(routeId);
    },
    disconnect: (routeId: string) => {
      routes.delete(routeId);
      publish();
    },
    sync,
    syncAll: () => Promise.all([...routes.keys()].map(sync)),
    receive: (routeId: string, payload: unknown) => {
      const route = routes.get(routeId);
      if (!route || !isAunFriendResponse(payload)) return;
      if (payload.kind === "snapshot") {
        if (route.syncRequest?.id !== payload.id) return;
        route.syncRequest = undefined;
        const history =
          payload.history ??
          route.view.requests.filter(
            (request) =>
              isAunFriendHistory(request) &&
              !payload.requests.some((active) => sameRequest(active, request)),
          );
        route.view = { ...route.view, requests: [...payload.requests, ...history], error: false };
      } else if (route.decision?.id === payload.id) {
        const decided = route.decision.request;
        route.decision = undefined;
        const state = payload.state;
        if (state !== "error") {
          route.syncRequest = undefined;
          route.view = {
            ...route.view,
            requests: route.view.requests.some((request) => sameRequest(request, decided))
              ? route.view.requests.map((request) =>
                  sameRequest(request, decided) && request.revision === decided.revision
                    ? { ...request, state }
                    : request,
                )
              : [...route.view.requests, { ...decided, state }],
          };
        }
        route.view = {
          ...route.view,
          pending: false,
          unconfirmed: state === "error" ? decided : undefined,
        };
        void sync(routeId);
      } else if (route.syncRequest?.id === payload.id) {
        route.syncRequest = undefined;
        route.view = { ...route.view, error: true };
      } else return;
      publish();
    },
    decide: async (routeId: string, request: AunFriendRequest, decision: "approve" | "reject") => {
      const route = routes.get(routeId);
      if (isAunFriendPending(request) && request.expiresAt <= now()) {
        publish();
        return;
      }
      if (
        !route ||
        route.decision ||
        !route.view.requests.some(
          (value) =>
            sameRequest(value, request) &&
            value.revision === request.revision &&
            !isAunFriendHistory(value),
        )
      )
        return;
      const id = `friend-decision-${++sequence}`;
      route.decision = { id, sentAt: now(), request };
      route.view = { ...route.view, pending: true, unconfirmed: undefined };
      publish();
      try {
        await route.send({
          type: "t3.aun.friends.v1",
          v: 1,
          kind: "decide",
          id,
          aid: request.aid,
          requestId: request.requestId,
          ownerAid: request.ownerAid,
          peerAid: request.peerAid,
          revision: request.revision,
          decision,
        });
      } catch {
        if (routes.get(routeId) !== route || route.decision?.id !== id) return;
        route.decision = undefined;
        route.view = { ...route.view, pending: false, unconfirmed: request };
        publish();
        void sync(routeId);
      }
    },
  };
}
