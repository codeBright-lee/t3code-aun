import {
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
  setRoutesInCatalog,
  removeCatalogValue,
  replaceCatalogValue,
  Persistence,
  ThreadTriageOutboxStore,
} from "@t3tools/client-runtime/platform";
import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  ConnectionTransientError,
  CredentialStore,
  ProfileStore,
  PullRequestRoutingPermissions,
  makePullRequestRoutingPermissions,
} from "@t3tools/client-runtime/connection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { mobileThreadTriageOutboxStore } from "../state/thread-triage-outbox-storage";
import * as CatalogStore from "./catalog-store";
import { aunRoutes } from "../features/connection/aun-sharing/service";

function targetPersistenceError(
  operation:
    | "list-targets"
    | "list-disabled-targets"
    | "register-connection"
    | "set-connection-routes"
    | "remove-connection"
    | "set-connection-enabled",
  error: ConnectionTransientError,
) {
  return new Persistence.ConnectionPersistenceError({
    operation,
    message: error.message,
  });
}

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const catalog = yield* CatalogStore.make();
    const githubRoutingPermissions = yield* makePullRequestRoutingPermissions({
      read: catalog.read.pipe(Effect.map((document) => document.githubRoutingPermissions ?? [])),
      write: (githubRoutingPermissions) =>
        catalog.update((document) => ({ ...document, githubRoutingPermissions })),
    });
    const reconcileAunRoutes = Effect.fn("mobile.connectionStorage.reconcileAunRoutes")(function* (
      environmentId: string,
    ) {
      const document = yield* catalog.read;
      const httpBaseUrls = document.profiles.flatMap((profile) =>
        profile.environmentId === environmentId && profile._tag === "BearerConnectionProfile"
          ? [profile.httpBaseUrl]
          : [],
      );
      yield* Effect.tryPromise({
        try: () => aunRoutes.reconcileRoutes(environmentId, httpBaseUrls),
        catch: (cause) =>
          new ConnectionTransientError({ reason: "network", detail: String(cause) }),
      });
    });

    const targetStore = Persistence.ConnectionTargetStore.of({
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError((error) => targetPersistenceError("list-targets", error)),
      ),
      listDisabled: catalog.read.pipe(
        Effect.map((document) => document.disabledEnvironmentIds),
        Effect.mapError((error) => targetPersistenceError("list-disabled-targets", error)),
      ),
    });
    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
        function* (registration, routes) {
          if (registration._tag === "BearerConnectionRegistration") {
            yield* Effect.tryPromise({
              try: () =>
                aunRoutes.bindOrigin(
                  registration.profile.httpBaseUrl,
                  registration.target.environmentId,
                ),
              catch: (cause) =>
                new ConnectionTransientError({ reason: "network", detail: String(cause) }),
            });
          }
          yield* catalog.update((document) =>
            registerConnectionInCatalog(document, registration, routes),
          );
          yield* reconcileAunRoutes(registration.target.environmentId);
        },
        (effect) =>
          effect.pipe(
            Effect.mapError((error) => targetPersistenceError("register-connection", error)),
          ),
      ),
      setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
        (environmentId, routes) =>
          catalog
            .update((document) => setRoutesInCatalog(document, environmentId, routes))
            .pipe(
              Effect.andThen(reconcileAunRoutes(environmentId)),
              Effect.mapError((error) => targetPersistenceError("set-connection-routes", error)),
            ),
      ),
      remove: Effect.fn("Persistence.ConnectionRegistrationStore.remove")((environmentId) =>
        catalog
          .update((document) => removeConnectionFromCatalog(document, environmentId))
          .pipe(
            Effect.andThen(
              Effect.tryPromise({
                try: () => aunRoutes.removeEnvironment(environmentId),
                catch: (cause) =>
                  new ConnectionTransientError({ reason: "network", detail: String(cause) }),
              }),
            ),
            Effect.mapError((error) => targetPersistenceError("remove-connection", error)),
          ),
      ),
      setEnabled: Effect.fn("Persistence.ConnectionRegistrationStore.setEnabled")(
        (environmentId, enabled) =>
          catalog
            .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
            .pipe(
              Effect.andThen(
                Effect.tryPromise({
                  try: () => aunRoutes.setEnvironmentEnabled(environmentId, enabled),
                  catch: (cause) =>
                    new ConnectionTransientError({ reason: "network", detail: String(cause) }),
                }),
              ),
              Effect.mapError((error) => targetPersistenceError("set-connection-enabled", error)),
            ),
      ),
    });
    const profileStore = ProfileStore.make({
      get: Effect.fn("mobile.connectionStorage.getProfile")(function* (connectionId) {
        const document = yield* catalog.read;
        const profile = document.profiles.find(
          (candidate) => candidate.connectionId === connectionId,
        );
        const found = Option.fromUndefinedOr(profile);
        if (profile === undefined || profile._tag !== "BearerConnectionProfile") return found;
        const allowed = yield* Effect.tryPromise({
          try: () => aunRoutes.canUseOrigin(profile.httpBaseUrl),
          catch: (cause) =>
            new ConnectionTransientError({ reason: "network", detail: String(cause) }),
        });
        return allowed ? found : Option.none();
      }),
      put: (profile) =>
        catalog.update((document) => ({
          ...document,
          profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, profile),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          profiles: removeCatalogValue(
            document.profiles,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const credentialStore = CredentialStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      put: (connectionId, credential) =>
        catalog.update((document) => ({
          ...document,
          credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId,
            credential,
          }),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          credentials: removeCatalogValue(
            document.credentials,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const remoteTokenStore = TokenStore.make({
      get: (environmentId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.remoteDpopTokens.find((token) => token.environmentId === environmentId),
            ),
          ),
        ),
      put: (token) => catalog.update((document) => putRemoteDpopTokenInCatalog(document, token)),
      remove: (environmentId) =>
        catalog.update((document) => ({
          ...document,
          remoteDpopTokens: removeCatalogValue(
            document.remoteDpopTokens,
            (value) => value.environmentId,
            environmentId,
          ),
        })),
    });
    return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
      Context.add(PullRequestRoutingPermissions, githubRoutingPermissions),
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, remoteTokenStore),
      Context.add(ThreadTriageOutboxStore, mobileThreadTriageOutboxStore),
    );
  }),
);
