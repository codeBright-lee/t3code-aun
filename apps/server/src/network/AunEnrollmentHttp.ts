import {
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as AuthHttp from "../auth/http.ts";
import * as AunEnrollment from "./AunEnrollment.ts";

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, {
      "cache-control": "no-store",
      pragma: "no-cache",
    }),
  ),
);

// The HTTP request instrumentation owns these spans.
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "aun",
  Effect.fnUntraced(function* (handlers) {
    const enrollment = yield* AunEnrollment.AunEnrollment;
    return handlers.handle(
      "createEnrollment",
      Effect.fnUntraced(function* (args) {
        yield* noStore;
        yield* AuthHttp.annotateEnvironmentRequest(args.endpoint.name);
        const principal = yield* AuthHttp.requireEnvironmentScope(AuthAccessWriteScope);
        for (const scope of AuthStandardClientScopes) {
          if (!principal.scopes.has(scope))
            return yield* AuthHttp.failEnvironmentScopeRequired(scope);
        }
        return yield* enrollment.create(args.payload).pipe(
          Effect.catchTags({
            AunEnrollmentUnavailableError: () =>
              AuthHttp.failEnvironmentInvalidRequest("aun_enrollment_unavailable"),
            AunEnrollmentInternalError: () => AuthHttp.failEnvironmentInternal("internal_error"),
          }),
        );
      }),
    );
  }),
);
