import type { EnvironmentPresentation, NetworkStatus } from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import { createEnvironmentSummaryAtoms } from "@t3tools/client-runtime/state/presentation";
import { Atom } from "effect/reactivity";

import { projectWorkspaceConnectionState } from "./workspaceModel";
import {
  aunEnvironmentDisplayLabel,
  aunHostAidForEnvironment,
} from "../features/connection/aun-sharing/environment-display";
import type { AunRouteSnapshot } from "../features/connection/aun-sharing/route-manager";

export function createWorkspaceConnectionAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly networkStatusValueAtom: Atom.Atom<NetworkStatus>;
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>;
  readonly aunRouteSnapshotAtom?: Atom.Atom<AunRouteSnapshot>;
}) {
  const summaries = createEnvironmentSummaryAtoms(input);
  const routeSnapshotAtom = input.aunRouteSnapshotAtom;
  const environmentsAtom =
    routeSnapshotAtom === undefined
      ? summaries.environmentsAtom
      : Atom.make((get) => {
          const environments = get(summaries.environmentsAtom);
          const routes = get(routeSnapshotAtom).routes;
          return environments.map((environment) => {
            const secondaryLabel = aunHostAidForEnvironment(
              routes,
              environment.environmentId,
              environment.displayUrl,
            );
            return secondaryLabel === undefined
              ? environment
              : {
                  ...environment,
                  secondaryLabel,
                  displayLabel: aunEnvironmentDisplayLabel(
                    environment.environmentLabel,
                    secondaryLabel,
                  ),
                };
          });
        }).pipe(Atom.withLabel("mobile:workspace-environment-summaries"));
  const isReadyAtom = input.catalogValueAtom.pipe(Atom.map((catalog) => catalog.isReady));
  const stateAtom = Atom.make((get) =>
    projectWorkspaceConnectionState({
      isReady: get(isReadyAtom),
      networkStatus: get(input.networkStatusValueAtom),
      environments: get(environmentsAtom),
    }),
  ).pipe(Atom.withLabel("mobile:workspace-connection-state"));
  return { environmentsAtom, stateAtom, isReadyAtom };
}
