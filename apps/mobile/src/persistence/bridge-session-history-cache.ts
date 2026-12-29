import {
  ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH,
  AcpRegistrySession,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { runtime } from "../lib/runtime";
import { MobileDatabase } from "./mobile-database";

const KIND = "bridge-session-history";
const MAX_CACHED_SESSIONS = 1_024;
const Session = Schema.Struct({
  sessionId: AcpRegistrySession.fields.sessionId,
  title: AcpRegistrySession.fields.title,
  updatedAt: AcpRegistrySession.fields.updatedAt,
  importedThreadId: AcpRegistrySession.fields.importedThreadId,
  nativeHistoryPending: AcpRegistrySession.fields.nativeHistoryPending,
});
const Directory = Schema.Struct({
  sessions: Schema.Array(Session).check(Schema.isMaxLength(MAX_CACHED_SESSIONS)),
  cursor: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH)),
  ),
  fetchedAt: Schema.Number,
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Directory));
const encode = Schema.encodeEffect(Schema.fromJsonString(Directory));
export type BridgeHistorySession = typeof Session.Type;
export type BridgeHistoryDirectory = typeof Directory.Type;

export const readBridgeHistory = (environmentId: EnvironmentId, key: string) =>
  runtime.runPromise(
    MobileDatabase.pipe(
      Effect.flatMap((database) => database.loadCache(environmentId, KIND, key)),
      Effect.map((value) => Option.getOrNull(Option.flatMap(value, decode))),
      Effect.orElseSucceed(() => null),
    ),
  );

export async function saveBridgeHistory(
  environmentId: EnvironmentId,
  key: string,
  directory: BridgeHistoryDirectory,
) {
  // shortcut: cache whole pages up to the limit so a restored cursor never skips rows.
  if (directory.sessions.length > MAX_CACHED_SESSIONS) return;
  await runtime.runPromise(
    Effect.gen(function* () {
      const database = yield* MobileDatabase;
      yield* database.saveCache(environmentId, KIND, key, 1, yield* encode(directory));
    }).pipe(Effect.ignore),
  );
}
