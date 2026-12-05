import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as AunAgent from "../../../network/AunAgent.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { AunToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(AunToolkit, {
  aun: McpToolAccess.writesWithCapability(({ request }) =>
    Effect.gen(function* () {
      const agent = yield* AunAgent.AunAgent;
      return yield* agent
        .execute(request)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
  ),
});
