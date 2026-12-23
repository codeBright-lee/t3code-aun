import {
  isAunFriendResponse,
  type AunFriendRequest,
  type AunFriendResponse,
} from "@t3tools/contracts";

type Send = (payload: Record<string, unknown>) => Promise<void>;
type DecisionState = Extract<AunFriendResponse, { kind: "result" }>["state"];
type View = {
  routeId: string;
  hostAid: string;
  requests: readonly AunFriendRequest[];
  pending: boolean;
  error: boolean;
  notice?: DecisionState | undefined;
};
type Route = {
  view: View;
  send: Send;
  syncRequest?: { id: string; sentAt: number } | undefined;
  decision?: { id: string; sentAt: number } | undefined;
};

export function createAunFriends(now = Date.now) {
  const routes = new Map<string, Route>();
  const listeners = new Set<() => void>();
  let snapshot: readonly View[] = [];
  let sequence = 0;
  const publish = () => {
    const next = [...routes.values()].map((route) => route.view);
    if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const sync = async (routeId: string) => {
    const route = routes.get(routeId);
    if (!route) return;
    if (route.syncRequest && now() - route.syncRequest.sentAt < 30000) return;
    if (route.syncRequest) {
      route.view = { ...route.view, error: true };
      publish();
    }
    const id = `friend-sync-${++sequence}`;
    route.syncRequest = { id, sentAt: now() };
    if (route.decision && now() - route.decision.sentAt >= 30000) {
      route.decision = undefined;
      route.view = { ...route.view, pending: false, error: true, notice: "error" };
      publish();
    }
    try {
      await route.send({ type: "t3.aun.friends.v1", v: 1, kind: "sync", id });
    } catch {
      if (routes.get(routeId) !== route) return;
      route.syncRequest = undefined;
      route.view = { ...route.view, error: true };
      publish();
    }
  };
  return {
    getSnapshot: () => snapshot,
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
    receive: (routeId: string, payload: unknown) => {
      const route = routes.get(routeId);
      if (!route || !isAunFriendResponse(payload)) return;
      if (payload.kind === "snapshot") {
        if (route.syncRequest?.id !== payload.id) return;
        route.syncRequest = undefined;
        route.view = {
          ...route.view,
          requests: payload.requests.filter(
            (request) => request.state === "processing" || request.expiresAt > now(),
          ),
          error: false,
        };
      } else if (route.decision?.id === payload.id) {
        route.decision = undefined;
        route.view = {
          ...route.view,
          pending: false,
          error: payload.state === "error",
          notice: payload.state,
        };
        if (payload.state !== "error") void sync(routeId);
      } else if (route.syncRequest?.id === payload.id) {
        route.syncRequest = undefined;
        route.view = { ...route.view, error: true };
      } else return;
      publish();
    },
    decide: async (routeId: string, request: AunFriendRequest, decision: "approve" | "reject") => {
      const route = routes.get(routeId);
      if (
        !route ||
        route.decision ||
        (request.state !== "processing" && request.expiresAt <= now()) ||
        !route.view.requests.some(
          (value) =>
            value.aid === request.aid &&
            value.requestId === request.requestId &&
            value.revision === request.revision,
        )
      )
        return;
      const id = `friend-decision-${++sequence}`;
      route.decision = { id, sentAt: now() };
      route.view = { ...route.view, pending: true, error: false, notice: undefined };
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
        if (routes.get(routeId) !== route) return;
        route.decision = undefined;
        route.view = { ...route.view, pending: false, error: true, notice: "error" };
        publish();
      }
    },
  };
}
