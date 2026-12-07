import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";

import { readCodexThreadHistory } from "./CodexThreadHistory.ts";

it.effect(
  "reads completed external turns across pages without loading or executing the thread",
  () =>
    Effect.gen(function* () {
      const client = yield* CodexClient.CodexAppServerClient;
      const history = yield* readCodexThreadHistory(client, "native", ["t3-turn"]);
      expect(
        history.map(({ turnId, itemId, role, text }) => ({ turnId, itemId, role, text })),
      ).toEqual([
        { turnId: "app-turn", itemId: "question", role: "user", text: "Continue in App" },
        { turnId: "app-turn", itemId: "answer", role: "assistant", text: "App answer" },
      ]);
    }).pipe(
      Effect.provide(
        CodexReplay.layerReplay({
          provider: "codex",
          protocol: "codex.app-server",
          version: "test",
          scenario: "external-history",
          entries: [
            {
              type: "expect_outbound",
              frame: {
                id: 1,
                method: "thread/turns/list",
                params: {
                  threadId: "native",
                  cursor: null,
                  limit: 100,
                  sortDirection: "asc",
                  itemsView: "summary",
                },
              },
            },
            {
              type: "emit_inbound",
              frame: {
                id: 1,
                result: {
                  data: [{ id: "t3-turn", status: "completed", items: [] }],
                  nextCursor: "next",
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                id: 2,
                method: "thread/turns/list",
                params: {
                  threadId: "native",
                  cursor: "next",
                  limit: 100,
                  sortDirection: "asc",
                  itemsView: "summary",
                },
              },
            },
            {
              type: "emit_inbound",
              frame: {
                id: 2,
                result: {
                  data: [
                    {
                      id: "app-turn",
                      status: "completed",
                      items: [],
                      startedAt: 1791324000,
                      completedAt: 1791324010,
                    },
                    { id: "running", status: "inProgress", items: [] },
                    {
                      id: "running-in-other-client",
                      status: "interrupted",
                      completedAt: null,
                      items: [],
                    },
                  ],
                  nextCursor: null,
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                id: 3,
                method: "thread/items/list",
                params: {
                  threadId: "native",
                  turnId: "app-turn",
                  cursor: null,
                  limit: 100,
                  sortDirection: "asc",
                },
              },
            },
            {
              type: "emit_inbound",
              frame: {
                id: 3,
                result: {
                  data: [
                    {
                      turnId: "app-turn",
                      item: {
                        id: "question",
                        type: "userMessage",
                        content: [{ type: "text", text: "Continue in App" }],
                      },
                    },
                    {
                      turnId: "app-turn",
                      item: {
                        id: "answer",
                        type: "agentMessage",
                        text: "App answer",
                        phase: "final_answer",
                      },
                    },
                  ],
                  nextCursor: null,
                },
              },
            },
          ],
        }),
      ),
    ),
);
