import { expect, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";

import {
  groupMemberUserInputSubmission,
  resolveBridgeGroupMemberPresentation,
} from "./bridge-group-member-presentation";

const approval = {
  requestId: RuntimeRequestId.make("request-1"),
  requestKind: "permission",
  createdAt: "2026-12-16T00:00:00.000Z",
  responseCapability: "live",
} as const;

it("keeps elicitation option values and responses bound to the original member", () => {
  const request = {
    requestId: RuntimeRequestId.make("request-elicitation"),
    createdAt: "2026-12-16T00:00:00.000Z",
    responseCapability: "live" as const,
    dismissible: false,
    questions: [
      {
        id: "approval",
        header: "Workbuddy",
        question: "Spend credits?",
        multiSelect: false,
        required: true,
        allowCustomAnswer: false,
        options: [{ label: "Allow", value: "original-option-id", description: "" }],
      },
    ],
  };
  const presentation = resolveBridgeGroupMemberPresentation({
    messageId: "member-message",
    delivery: undefined,
    runs: [{ id: "matching-run", userMessageId: "member-message", status: "waiting" }],
    turnItems: [
      { type: "user_input_request", runId: "matching-run", requestId: request.requestId },
    ],
    approvals: [],
    userInputs: [request],
  });
  expect(presentation.userInputs).toEqual([request]);
  expect(presentation.status).toBe("waiting");
  const target = {
    environmentId: EnvironmentId.make("original-environment"),
    threadId: ThreadId.make("workbuddy"),
  };
  const submission = groupMemberUserInputSubmission(target, request, {
    approval: { selectedOptionValues: ["original-option-id"] },
  });
  expect(submission).toEqual({
    environmentId: target.environmentId,
    input: {
      threadId: target.threadId,
      requestId: request.requestId,
      answers: { approval: "original-option-id" },
    },
  });
});

it("keeps each group card scoped to the run started by its member message", () => {
  const presentation = resolveBridgeGroupMemberPresentation({
    messageId: "member-message",
    delivery: {
      threadId: ThreadId.make("member"),
      messageId: MessageId.make("member-message"),
      status: "accepted",
    },
    runs: [
      { id: "matching-run", userMessageId: "member-message", status: "running" },
      { id: "later-run", userMessageId: "later-message", status: "completed" },
    ],
    turnItems: [
      { type: "user_message", messageId: "member-message", runId: "matching-run" },
      {
        type: "assistant_message",
        messageId: "reply",
        runId: "matching-run",
        text: "正在生成",
        streaming: true,
      },
      {
        type: "assistant_message",
        messageId: "later-reply",
        runId: "later-run",
        text: "后续任务的回复",
        streaming: false,
      },
      { type: "approval_request", runId: "later-run", requestId: "request-1" },
    ],
    approvals: [approval],
  });

  expect(presentation).toEqual({
    status: "running",
    runId: "matching-run",
    text: "正在生成",
    attachments: [],
    streaming: true,
    approvals: [],
    userInputs: [],
  });
});

it("shows the matching approval while its member run waits", () => {
  const presentation = resolveBridgeGroupMemberPresentation({
    messageId: "member-message",
    delivery: {
      threadId: ThreadId.make("member"),
      messageId: MessageId.make("member-message"),
      status: "accepted",
    },
    runs: [{ id: "matching-run", userMessageId: "member-message", status: "waiting" }],
    turnItems: [
      { type: "user_message", messageId: "member-message", runId: "matching-run" },
      { type: "approval_request", runId: "matching-run", requestId: "request-1" },
    ],
    approvals: [approval],
  });

  expect(presentation).toEqual({
    status: "waiting",
    runId: "matching-run",
    text: "",
    attachments: [],
    streaming: false,
    approvals: [approval],
    userInputs: [],
  });
});

it("distinguishes a failed delivery from a member's queued message", () => {
  expect(
    resolveBridgeGroupMemberPresentation({
      messageId: "failed-message",
      delivery: {
        threadId: ThreadId.make("member"),
        messageId: MessageId.make("failed-message"),
        status: "failed",
        error: "offline",
      },
      runs: [],
      turnItems: [],
      approvals: [],
    }),
  ).toEqual({
    status: "failed",
    runId: null,
    text: "",
    attachments: [],
    streaming: false,
    approvals: [],
    userInputs: [],
  });

  expect(
    resolveBridgeGroupMemberPresentation({
      messageId: "queued-message",
      delivery: {
        threadId: ThreadId.make("member"),
        messageId: MessageId.make("queued-message"),
        status: "accepted",
      },
      runs: [],
      turnItems: [],
      approvals: [],
    }),
  ).toEqual({
    status: "queued",
    runId: null,
    text: "",
    attachments: [],
    streaming: false,
    approvals: [],
    userInputs: [],
  });
});
