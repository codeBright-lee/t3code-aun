import type {
  OrchestrationV2GroupDelivery,
  OrchestrationV2RunStatus,
  ChatAttachment,
  ScopedThreadRef,
} from "@t3tools/contracts";
import type { ThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import type {
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";

export function groupMemberQueuedSubmission(
  target: ScopedThreadRef,
  runId: string | null,
  queue: ThreadQueueWorkflowState | null | undefined,
) {
  const queued = queue?.queuedRuns.find(({ run }) => run.id === runId);
  if (!queued || !queue) return null;
  if (queue.canSendNow)
    return {
      type: "resume" as const,
      environmentId: target.environmentId,
      input: { threadId: target.threadId, runId: queued.run.id },
    };
  if (
    !queue.canPromoteToSteer ||
    !queue.activeRun ||
    queued.stopBlocksPromotion ||
    (queued.run.freshContext === true && !queue.promoteSkipsCompaction)
  )
    return null;
  return {
    type: "promote" as const,
    environmentId: target.environmentId,
    input: {
      threadId: target.threadId,
      queuedRunId: queued.run.id,
      targetRunId: queue.activeRun.id,
    },
  };
}

type GroupRun = {
  readonly id: string;
  readonly userMessageId: string;
  readonly status: OrchestrationV2RunStatus;
  readonly queueHeld?: boolean;
};

type GroupTurnItem = {
  readonly type: string;
  readonly runId: string | null;
  readonly messageId?: string;
  readonly text?: string;
  readonly streaming?: boolean;
  readonly requestId?: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
};

export function groupMemberUserInputSubmission(
  target: ScopedThreadRef,
  request: ThreadPendingUserInput,
  drafts: Record<string, PendingUserInputDraftAnswer>,
) {
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  return answers === null || request.responseCapability === "not_resumable"
    ? null
    : {
        environmentId: target.environmentId,
        input: { threadId: target.threadId, requestId: request.requestId, answers },
      };
}

export type BridgeGroupMemberStatus =
  | "failed"
  | "queued"
  | "paused"
  | "preparing"
  | "running"
  | "waiting"
  | "completed"
  | "stopped";

export function resolveBridgeGroupMemberPresentation(input: {
  readonly messageId: string;
  readonly delivery: OrchestrationV2GroupDelivery | undefined;
  readonly runs: ReadonlyArray<GroupRun>;
  readonly turnItems: ReadonlyArray<GroupTurnItem>;
  readonly approvals: ReadonlyArray<ThreadPendingApproval>;
  readonly userInputs?: ReadonlyArray<ThreadPendingUserInput>;
}) {
  if (input.delivery?.status === "failed") {
    return {
      status: "failed" as const,
      runId: null,
      text: "",
      attachments: [],
      streaming: false,
      approvals: [],
      userInputs: [],
    };
  }

  const run = input.runs.find((candidate) => candidate.userMessageId === input.messageId);
  if (!run) {
    return {
      status: "queued" as const,
      runId: null,
      text: "",
      attachments: [],
      streaming: false,
      approvals: [],
      userInputs: [],
    };
  }

  const runItems = input.turnItems.filter((item) => item.runId === run.id);
  const assistantItems = runItems.filter((item) => item.type === "assistant_message");
  const requestIds = new Set(
    runItems.flatMap((item) =>
      (item.type === "approval_request" || item.type === "user_input_request") &&
      item.requestId !== undefined
        ? [item.requestId]
        : [],
    ),
  );
  const approvals = input.approvals.filter((approval) => requestIds.has(approval.requestId));
  const userInputs = (input.userInputs ?? []).filter((request) =>
    requestIds.has(request.requestId),
  );
  const status: BridgeGroupMemberStatus =
    approvals.length > 0 || userInputs.length > 0 || run.status === "waiting"
      ? "waiting"
      : run.status === "preparing"
        ? "preparing"
        : run.status === "queued"
          ? run.queueHeld === true
            ? "paused"
            : "queued"
          : run.status === "starting" || run.status === "running"
            ? "running"
            : run.status === "completed"
              ? "completed"
              : run.status === "failed"
                ? "failed"
                : "stopped";

  return {
    status,
    runId: run.id,
    text: assistantItems
      .map((item) => item.text)
      .filter(Boolean)
      .join("\n\n"),
    attachments: assistantItems.flatMap((item) => item.attachments ?? []),
    streaming: assistantItems.some((item) => item.streaming === true),
    approvals,
    userInputs,
  };
}
