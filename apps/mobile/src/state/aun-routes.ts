import { Atom } from "effect/reactivity";

import { aunRoutes } from "../features/connection/aun-sharing/service";

export const aunRouteSnapshotAtom = Atom.make((get) => {
  const unsubscribe = aunRoutes.subscribe(() => get.refreshSelf());
  get.addFinalizer(() => {
    unsubscribe();
  });
  return aunRoutes.getSnapshot();
}).pipe(Atom.withLabel("mobile:aun-route-snapshot"));
