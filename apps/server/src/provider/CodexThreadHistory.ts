import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";

export const readCodexThreadHistory = Effect.fn("readCodexThreadHistory")(function* (
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
  threadId: string,
  knownTurnIds: ReadonlyArray<string> = [],
) {
  const known = new Set(knownTurnIds);
  const turns: Array<CodexSchema.V2ThreadTurnsListResponse["data"][number]> = [];
  const visited = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: CodexSchema.V2ThreadTurnsListResponse = yield* client.request("thread/turns/list", {
      threadId,
      cursor,
      limit: 100,
      sortDirection: "asc",
      itemsView: "summary",
    });
    // Another client's running turn appears interrupted until its completion timestamp is written.
    turns.push(
      ...page.data.filter(
        (turn) => !known.has(turn.id) && turn.status !== "inProgress" && turn.completedAt != null,
      ),
    );
    cursor = page.nextCursor ?? null;
    if (cursor !== null && visited.has(cursor))
      return yield* CodexErrors.CodexAppServerRequestError.internalError(
        "Thread history pagination repeated a cursor.",
      );
    if (cursor !== null) visited.add(cursor);
  } while (cursor !== null);
  const messages: Array<{
    turnId: string;
    itemId: string;
    role: "user" | "assistant";
    text: string;
    createdAt: number | null;
  }> = [];
  for (const turn of turns) {
    visited.clear();
    cursor = null;
    do {
      const page: CodexSchema.V2ThreadItemsListResponse = yield* client.request(
        "thread/items/list",
        {
          threadId,
          turnId: turn.id,
          cursor,
          limit: 100,
          sortDirection: "asc",
        },
      );
      for (const entry of page.data) {
        const { item } = entry;
        if (item.type !== "userMessage" && item.type !== "agentMessage") continue;
        const text =
          item.type === "userMessage"
            ? item.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
            : item.text;
        if (!text.trim()) continue;
        messages.push({
          turnId: turn.id,
          itemId: item.id,
          role: item.type === "userMessage" ? "user" : "assistant",
          text,
          createdAt: entry.startedAtMs ?? (turn.startedAt == null ? null : turn.startedAt * 1000),
        });
      }
      cursor = page.nextCursor ?? null;
      if (cursor !== null && visited.has(cursor))
        return yield* CodexErrors.CodexAppServerRequestError.internalError(
          "Thread item pagination repeated a cursor.",
        );
      if (cursor !== null) visited.add(cursor);
    } while (cursor !== null);
  }
  return messages;
});
