import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  deriveGroupMemberMessageId,
  type EnvironmentId,
  type ChatAttachment,
  type MessageId,
  type OrchestrationV2GroupDelivery,
  type OrchestrationV2ThreadGroupMembers,
  type ScopedThreadRef,
  type ThreadId,
  RunId,
} from "@t3tools/contracts";
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { T, useGT, Var } from "gt-react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { Menu } from "../../components/ui/Menu";
import { PendingApprovalCard } from "./PendingApprovalCard";
import {
  groupMemberQueuedSubmission,
  resolveBridgeGroupMemberPresentation,
} from "./bridge-group-member-presentation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { BridgeGroupMemberInput } from "./BridgeGroupMemberInput";
import { AssistantReplyActions } from "./AssistantReplyActions";

export function BridgeThreadGroupCards(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly members: OrchestrationV2ThreadGroupMembers;
  readonly targets: ReadonlyArray<ThreadId>;
  readonly renderReply: (
    text: string,
    threadId: ThreadId,
    attachments: ReadonlyArray<ChatAttachment>,
  ) => ReactNode;
}) {
  const parent = useAtomValue(
    environmentThreadDetails.threadAtom({
      environmentId: props.environmentId,
      threadId: props.threadId,
    }),
  );
  const deliveries =
    parent?.projection.messages.find((message) => message.id === props.messageId)
      ?.groupDeliveries ?? [];
  const targets = new Set(props.targets);
  const members = props.members.filter((member) => targets.has(member.threadId));
  if (members.length === 0) return null;
  return (
    <View className="mt-2 gap-2">
      {members.map((member) => (
        <BridgeThreadGroupMemberCard
          key={member.threadId}
          environmentId={props.environmentId}
          messageId={deriveGroupMemberMessageId(props.messageId, member.threadId)}
          member={member}
          delivery={deliveries.find((delivery) => delivery.threadId === member.threadId)}
          renderReply={props.renderReply}
        />
      ))}
    </View>
  );
}

function BridgeThreadGroupMemberCard(props: {
  readonly environmentId: EnvironmentId;
  readonly messageId: MessageId;
  readonly member: OrchestrationV2ThreadGroupMembers[number];
  readonly delivery: OrchestrationV2GroupDelivery | undefined;
  readonly renderReply: (
    text: string,
    threadId: ThreadId,
    attachments: ReadonlyArray<ChatAttachment>,
  ) => ReactNode;
}) {
  const gt = useGT();
  const threadRef: ScopedThreadRef = {
    environmentId: props.environmentId,
    threadId: props.member.threadId,
  };
  const detail = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const queue = useAtomValue(environmentThreadDetails.queueWorkflowAtom(threadRef));
  const projection = detail?.projection;
  const presentation = resolveBridgeGroupMemberPresentation({
    messageId: props.messageId,
    delivery: props.delivery,
    runs: projection?.runs ?? [],
    turnItems: projection?.turnItems ?? [],
    approvals: pending?.approvals ?? [],
    userInputs: pending?.userInputs ?? [],
  });
  const statusLabel =
    presentation.status === "failed"
      ? gt`未完成`
      : presentation.status === "queued"
        ? gt`排队中`
        : presentation.status === "paused"
          ? gt`Queue paused`
          : presentation.status === "preparing"
            ? gt`启动中`
            : presentation.status === "running"
              ? gt`运行中`
              : presentation.status === "waiting"
                ? gt`需要确认`
                : presentation.status === "completed"
                  ? gt`已完成`
                  : gt`已停止`;
  const isActive = presentation.status === "preparing" || presentation.status === "running";
  const isQueued = presentation.status === "queued" || presentation.status === "paused";
  const canStop = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const stop = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const cancelQueued = useAtomCommand(threadEnvironment.cancelQueuedRun, { reportFailure: false });
  const promoteQueued = useAtomCommand(threadEnvironment.promoteQueuedRun, {
    reportFailure: false,
  });
  const resumeQueued = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    reportFailure: false,
  });
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const queuedSubmission = groupMemberQueuedSubmission(threadRef, presentation.runId, queue);
  const canSendQueued = canStop && !stopping && queuedSubmission !== null;
  return (
    <View className="gap-2 rounded-2xl border border-border-subtle bg-grouped-card p-3.5">
      <View className="flex-row items-center justify-between gap-3">
        <Text className="min-w-0 flex-1 font-t3-semibold text-sm text-foreground" numberOfLines={1}>
          {props.member.label}
        </Text>
        <Text
          className={
            presentation.status === "failed"
              ? "text-xs text-danger-foreground"
              : "text-xs text-foreground-muted"
          }
          accessibilityLiveRegion="polite"
        >
          {statusLabel}
        </Text>
        {isQueued && presentation.runId !== null ? (
          <Menu
            accessibilityLabel={gt`Actions for queued message ${{ number: 1 }}`}
            actions={[
              {
                id: "steer",
                title: queue?.canSendNow ? gt`Send now` : gt`Insert into current turn`,
                image: "arrow.up",
                attributes: { disabled: !canSendQueued },
              },
            ]}
            onPressAction={() => {
              if (
                !canSendQueued ||
                !queuedSubmission ||
                !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
              )
                return;
              setStopping(true);
              setStopError(null);
              const command =
                queuedSubmission.type === "resume"
                  ? resumeQueued(queuedSubmission)
                  : promoteQueued(queuedSubmission);
              void command
                .then((result) => {
                  if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
                    setStopError(gt`Could not send queued message`);
                })
                .finally(() => setStopping(false));
            }}
          >
            <IconButton
              icon="ellipsis"
              accessibilityLabel={gt`Actions for queued message ${{ number: 1 }}`}
            />
          </Menu>
        ) : null}
      </View>
      {props.delivery?.status === "failed" ? (
        <Text className="text-sm text-danger-foreground">{props.delivery.error}</Text>
      ) : presentation.text.length > 0 || presentation.attachments.length > 0 ? (
        props.renderReply(presentation.text, props.member.threadId, presentation.attachments)
      ) : isActive ? (
        <View className="flex-row items-center gap-2">
          <AppActivityIndicator size="small" />
          <Text className="text-xs text-foreground-muted">
            <T>Waiting for the Agent's reply…</T>
          </Text>
        </View>
      ) : presentation.status === "paused" ? (
        <Text className="text-xs text-foreground-muted">
          <T>This message is paused and has not been sent.</T>
        </Text>
      ) : presentation.status === "queued" ? (
        <Text className="text-xs text-foreground-muted">
          <T>This message is queued for this Agent.</T>
        </Text>
      ) : null}
      {props.delivery?.status !== "failed" ? (
        <AssistantReplyActions text={presentation.text} />
      ) : null}
      {presentation.approvals.map((approval) => (
        <GroupMemberApproval
          key={approval.requestId}
          threadRef={threadRef}
          title={props.member.label}
          approval={approval}
        />
      ))}
      {presentation.userInputs.map((request) => (
        <BridgeGroupMemberInput
          key={request.requestId}
          threadRef={threadRef}
          title={props.member.label}
          request={request}
        />
      ))}
      {presentation.status === "waiting" &&
      presentation.approvals.length === 0 &&
      presentation.userInputs.length === 0 ? (
        <Text className="text-xs text-foreground-muted">
          <T>This Agent is waiting for input.</T>
        </Text>
      ) : null}
      {(isActive || presentation.status === "waiting" || isQueued) &&
      presentation.runId !== null ? (
        <Button
          label={isQueued ? gt`Remove queued message` : gt`Stop Agent`}
          accessibilityLabel={
            isQueued ? gt`Remove queued message` : gt`Stop ${{ label: props.member.label }}`
          }
          disabled={!canStop || stopping}
          loading={stopping}
          size="compact"
          tone="danger"
          onPress={() => {
            if (
              stopping ||
              !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
            )
              return;
            setStopping(true);
            setStopError(null);
            const target = {
              environmentId: props.environmentId,
              input: { threadId: props.member.threadId, runId: RunId.make(presentation.runId!) },
            };
            void (isQueued ? cancelQueued(target) : stop(target))
              .then((result) => {
                if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
                  setStopError(
                    isQueued ? gt`Could not remove queued message` : gt`Could not stop agent`,
                  );
              })
              .finally(() => setStopping(false));
          }}
        />
      ) : null}
      {stopError === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {stopError}
        </Text>
      )}
    </View>
  );
}

function GroupMemberApproval(props: {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly approval: ThreadPendingApproval;
}) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <View className="gap-2">
      <Text className="font-t3-medium text-xs text-foreground-secondary">
        <T>
          Approval from <Var>{props.title}</Var>
        </T>
      </Text>
      <PendingApprovalCard
        canOperateThread={canRespond}
        approval={props.approval}
        respondingApprovalId={responding ? props.approval.requestId : null}
        onRespond={async (requestId, decision) => {
          if (
            !canRespond ||
            responding ||
            !readEnvironmentScope(props.threadRef.environmentId, AuthOrchestrationOperateScope)
          )
            return;
          setResponding(true);
          setError(null);
          const result = await respond({
            environmentId: props.threadRef.environmentId,
            input: { threadId: props.threadRef.threadId, requestId, decision },
          });
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            const failure = squashAtomCommandFailure(result);
            setError(
              failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
            );
          }
          setResponding(false);
          return result;
        }}
      />
      {error === null ? null : (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="text-sm text-danger-foreground"
        >
          {error}
        </Text>
      )}
    </View>
  );
}
