import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { deriveThreadStructureRuntime } from "@t3tools/client-runtime/state/thread-execution";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadGroupMembers,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import ChatView from "../ChatView";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { BackgroundThreadContext } from "./backgroundThread";

export function ThreadGroupRecipients(props: {
  readonly members: OrchestrationV2ThreadGroupMembers;
  readonly targets: ReadonlyArray<ThreadId>;
  readonly onChange: (targets: ReadonlyArray<ThreadId>) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const selected = new Set(props.targets);
  return (
    <div className="flex items-center gap-2 px-3 py-2">
      <Popover>
        <PopoverTrigger render={<Button variant="outline" size="xs" disabled={props.disabled} />}>
          {gt`Recipients: ${{ count: props.targets.length }}`}
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" width="md">
          <div className="space-y-3">
            <PopoverTitle>
              <T>Choose Agents</T>
            </PopoverTitle>
            <p className="text-xs text-muted-foreground">
              <T>
                Selected Agents receive the group message. Each has its own conversation and queue.
              </T>
            </p>
            <div className="max-h-64 space-y-1 overflow-y-auto">
              {props.members.map((member) => (
                <label
                  key={member.threadId}
                  className="flex cursor-pointer items-center gap-3 rounded-md px-1 py-2 text-sm"
                >
                  <Checkbox
                    checked={selected.has(member.threadId)}
                    disabled={props.disabled}
                    onCheckedChange={(checked) =>
                      props.onChange(
                        props.members
                          .filter((candidate) =>
                            candidate.threadId === member.threadId
                              ? checked
                              : selected.has(candidate.threadId),
                          )
                          .map((candidate) => candidate.threadId),
                      )
                    }
                  />
                  <span className="min-w-0 truncate">{member.label}</span>
                </label>
              ))}
            </div>
          </div>
        </PopoverPopup>
      </Popover>
      <p className="min-w-0 truncate text-xs text-muted-foreground">
        {props.members
          .filter((member) => selected.has(member.threadId))
          .map((member) => member.label)
          .join(", ") || gt`Choose at least one Agent`}
      </p>
    </div>
  );
}

export function ThreadGroupMembers(props: {
  readonly parentRef: ScopedThreadRef;
  readonly members: OrchestrationV2ThreadGroupMembers;
  readonly parentPanel: SideChatParentPanel;
}) {
  const parent = useQuietThreadProjection(props.parentRef)?.projection;
  return (
    <div
      data-testid="thread-group-members"
      className="grid min-h-0 flex-1 auto-rows-[minmax(24rem,1fr)] grid-cols-1 gap-3 overflow-y-auto border-t border-border p-3 xl:grid-cols-2"
    >
      {props.members.map((member) => (
        <ThreadGroupMember
          key={member.threadId}
          parentRef={props.parentRef}
          member={member}
          broadcast={parent?.messages.findLast((message) =>
            message.groupTargets?.includes(member.threadId),
          )}
          parentPanel={props.parentPanel}
        />
      ))}
    </div>
  );
}

function ThreadGroupMember(props: {
  readonly parentRef: ScopedThreadRef;
  readonly member: OrchestrationV2ThreadGroupMembers[number];
  readonly broadcast: OrchestrationV2ConversationMessage | undefined;
  readonly parentPanel: SideChatParentPanel;
}) {
  const gt = useGT();
  const memberRef = scopeThreadRef(props.parentRef.environmentId, props.member.threadId);
  const shell = useQuietThreadShell(memberRef);
  const projection = useQuietThreadProjection(memberRef)?.projection;
  const runtime = shell?.runtime ?? (projection ? deriveThreadStructureRuntime(projection) : null);
  const delivery = props.broadcast?.groupDeliveries?.find(
    (delivery) => delivery.threadId === props.member.threadId,
  );
  const status =
    delivery?.status === "failed"
      ? gt`Failed`
      : shell?.hasPendingApprovals ||
          shell?.hasPendingUserInput ||
          projection?.runtimeRequests.some((request) => request.status === "pending")
        ? gt`Needs your reply`
        : runtime?.status === "failed"
          ? gt`Failed`
          : runtime?.status === "queued"
            ? gt`Queued`
            : runtime?.status === "running" ||
                runtime?.status === "starting" ||
                runtime?.status === "preparing"
              ? gt`Working`
              : gt`Ready`;
  return (
    <section
      data-side-chat-pane={props.member.threadId}
      data-group-member={props.member.threadId}
      aria-label={props.member.label}
      className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-background"
    >
      <header className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{props.member.label}</h2>
        <span role="status" className="shrink-0 text-xs text-muted-foreground">
          {status}
        </span>
      </header>
      {delivery?.status === "failed" && (
        <div
          role="alert"
          data-group-message={props.broadcast?.id}
          className="shrink-0 space-y-1 border-b border-border px-3 py-2 text-sm text-destructive"
        >
          <p>{delivery.error}</p>
          <blockquote className="max-h-24 overflow-y-auto border-l-2 border-border pl-2 text-xs whitespace-pre-wrap text-muted-foreground">
            {props.broadcast?.text}
          </blockquote>
        </div>
      )}
      <BackgroundThreadContext value>
        <ComposerHandleContext value={null}>
          <ChatView
            environmentId={memberRef.environmentId}
            threadId={memberRef.threadId}
            routeKind="server"
            embedded={props.parentPanel}
          />
        </ComposerHandleContext>
      </BackgroundThreadContext>
    </section>
  );
}
