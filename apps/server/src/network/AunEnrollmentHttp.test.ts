import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as AuthHttp from "../auth/http.ts";
import * as AunEnrollment from "./AunEnrollment.ts";
import * as AunEnrollmentHttp from "./AunEnrollmentHttp.ts";

class TestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.aun) {}

it.effect("requires issuance and delegated scopes and prevents caching the QR credential", () =>
  Effect.gen(function* () {
    for (const missing of [
      undefined,
      AuthAccessWriteScope,
      AuthStandardClientScopes.find((scope) => scope !== AuthAccessWriteScope)!,
    ]) {
      let creations = 0;
      const scopes = new Set<AuthEnvironmentScope>(
        AuthStandardClientScopes.filter((scope) => scope !== missing),
      );
      const routes = HttpApiBuilder.layer(TestApi).pipe(
        Layer.provide(AunEnrollmentHttp.layer),
        Layer.provide(
          Layer.succeed(AunEnrollment.AunEnrollment, {
            create: () =>
              Effect.sync(() => {
                creations++;
                return { qrUrl: "t3code://aun-pair#test", expiresAt: 300_000 };
              }),
          }),
        ),
        Layer.provide(
          Layer.succeed(EnvironmentAuthenticatedAuth, (handler) =>
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              if (!request.headers.authorization)
                return yield* AuthHttp.failEnvironmentAuthInvalid("invalid_credential");
              return yield* handler.pipe(
                Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                  sessionId: AuthSessionId.make("test-session"),
                  subject: "test-client",
                  method: "bearer-access-token",
                  scopes,
                }),
              );
            }),
          ),
        ),
        Layer.provide(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
      );
      yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        (server) =>
          Effect.promise(async () => {
            for (const authorized of [true, false]) {
              const response = await server.handler(
                new Request("http://linux.test/api/aun/enrollment", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    ...(authorized ? { authorization: "Bearer test" } : {}),
                  },
                  body: JSON.stringify({}),
                }),
              );
              expect(response.status).toBe(!authorized ? 401 : missing === undefined ? 200 : 403);
              if (authorized) expect(response.headers.get("cache-control")).toBe("no-store");
            }
            expect(creations).toBe(missing === undefined ? 1 : 0);
          }),
        (server) => Effect.promise(() => server.dispose()),
      );
    }
  }),
);
