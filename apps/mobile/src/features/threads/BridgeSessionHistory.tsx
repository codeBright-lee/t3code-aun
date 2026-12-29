import { readBridgeAgents, type BridgeAgent } from "@t3tools/client-runtime/bridge-agent-selection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AcpRegistrySession,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AppState, Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import type { OpenThread } from "../home/HostPressurePill";

export function BridgeSessionHistory(props: {
  readonly visible: boolean;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly onOpenThread: OpenThread;
}) {
  const configs = useServerConfigs();
  if (!props.visible) return null;
  return (
    <View>
      {props.environmentIds.map((environmentId) => {
        const config = configs.get(environmentId);
        const projects = props.projects.filter(
          (project) => project.environmentId === environmentId,
        );
        return config && projects.length > 0 ? (
          <EnvironmentHistory
            key={environmentId}
            config={config}
            environmentId={environmentId}
            projects={projects}
            onOpenThread={props.onOpenThread}
          />
        ) : null;
      })}
    </View>
  );
}

function EnvironmentHistory(props: {
  readonly config: ServerConfig;
  readonly environmentId: EnvironmentId;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const [expanded, setExpanded] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState(props.projects[0]!.id);
  const project =
    props.projects.find((project) => project.id === selectedProjectId) ?? props.projects[0]!;
  const agents = readBridgeAgents(props.config.settings);
  if (!canRead || agents.length === 0) return null;
  return (
    <View className="px-3">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        className="min-h-11 flex-row items-center gap-2 px-2"
      >
        <AppText accessible={false} className="text-foreground-muted">
          {expanded ? "▾" : "▸"}
        </AppText>
        <View className="min-w-0 flex-1">
          <AppText className="font-t3-medium text-foreground" numberOfLines={1}>
            {props.config.environment.label}
          </AppText>
          <AppText className="text-xs text-foreground-muted">{gt`Shared agent history`}</AppText>
        </View>
      </Pressable>
      {expanded ? (
        <View className="pb-1 pl-4">
          {props.projects.length > 1 ? (
            <View className="max-w-full self-start px-2 py-1">
              <ListFilterMenu
                label={project.title}
                accessibilityLabel={gt`Project for imported conversations`}
                actions={props.projects.map((candidate) => ({
                  id: candidate.id,
                  title: candidate.title,
                  state: candidate.id === project.id ? "on" : "off",
                }))}
                onSelect={(id) => {
                  const selected = props.projects.find((candidate) => candidate.id === id);
                  if (selected) setSelectedProjectId(selected.id);
                }}
              />
            </View>
          ) : null}
          {agents.map((agent) => (
            <AgentHistory
              key={JSON.stringify([agent.instanceId, agent.aid, project.id])}
              agent={agent}
              environmentId={props.environmentId}
              project={project}
              canList={props.config.providers.some(
                (provider) =>
                  provider.instanceId === agent.instanceId &&
                  provider.nativeSessions?.canList === true,
              )}
              onOpenThread={props.onOpenThread}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function AgentHistory(props: {
  readonly agent: BridgeAgent;
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject;
  readonly canList: boolean;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const list = useAtomCommand(serverEnvironment.listAcpRegistrySessions, { reportFailure: false });
  const importSession = useAtomCommand(serverEnvironment.importAcpRegistrySession, {
    reportFailure: false,
  });
  const [expanded, setExpanded] = useState(false);
  const [sessions, setSessions] = useState<ReadonlyArray<AcpRegistrySession>>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const importingRef = useRef(false);
  const importController = useRef<AbortController | null>(null);

  const load = async (more = false) => {
    if (request.current || importingRef.current || !props.canList) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(null);
    try {
      const result = await list(
        {
          environmentId: props.environmentId,
          input: {
            instanceId: props.agent.instanceId,
            projectId: props.project.id,
            ...(more && cursor !== null ? { cursor } : {}),
          },
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (result._tag === "Success") {
        setSessions(result.value.sessions);
        setCursor(result.value.longNextCursor ?? result.value.nextCursor);
      } else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error ? failure.message : gt`Could not load shared conversations.`,
        );
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  };
  const refreshDirectory = useEffectEvent(() => {
    void load();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh the external desktop directory only while this group and the app are visible
  useEffect(() => {
    if (!expanded) return;
    const refresh = () => {
      if (AppState.currentState === "active") refreshDirectory();
    };
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    const timer = setInterval(refresh, 30_000);
    return () => {
      clearInterval(timer);
      subscription.remove();
      request.current?.abort();
      request.current = null;
      importController.current?.abort();
    };
  }, [expanded]);

  const open = async (session: AcpRegistrySession) => {
    if (importingRef.current) return;
    if (session.importedThreadId && !session.nativeHistoryPending) {
      props.onOpenThread({
        environmentId: props.environmentId,
        threadId: session.importedThreadId,
      });
      return;
    }
    const controller = new AbortController();
    importingRef.current = true;
    importController.current = controller;
    setImporting(session.sessionId);
    setError(null);
    try {
      const result = await importSession(
        {
          environmentId: props.environmentId,
          input: {
            instanceId: props.agent.instanceId,
            projectId: props.project.id,
            sessionId: session.sessionId,
            ...(session.title === null ? {} : { title: session.title }),
            ...(session.updatedAt === null ? {} : { updatedAt: session.updatedAt }),
          },
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (result._tag === "Success") {
        setSessions((previous) =>
          previous.map((item) =>
            item.sessionId === session.sessionId
              ? { ...item, importedThreadId: result.value.threadId, nativeHistoryPending: false }
              : item,
          ),
        );
        props.onOpenThread({ environmentId: props.environmentId, threadId: result.value.threadId });
      } else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? failure.message
            : gt`Could not import this conversation. Retry to continue the same import.`,
        );
      }
    } finally {
      importingRef.current = false;
      importController.current = null;
      setImporting(null);
    }
  };

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={props.agent.label}
        onPress={() => {
          if (!expanded) void load();
          setExpanded((value) => !value);
        }}
        className="min-h-11 flex-row items-center gap-2 px-2"
      >
        <AppText className="text-foreground-muted">{expanded ? "▾" : "▸"}</AppText>
        <AppText className="font-t3-medium text-foreground">{props.agent.label}</AppText>
      </Pressable>
      {expanded ? (
        <View className="gap-2 pb-3 pl-6">
          <AppText className="text-xs text-foreground-muted">{gt`Shows history currently readable on the shared desktop. Select a conversation to continue it.`}</AppText>
          {!props.canList ? (
            <AppText className="text-sm text-foreground-muted">{gt`Update Agent Bridge on this computer and refresh the provider connection to enable history.`}</AppText>
          ) : (
            <>
              <Button
                label={gt`Refresh`}
                tone="text"
                size="compact"
                loading={loading}
                disabled={importing !== null}
                onPress={() => void load()}
              />
              {sessions.slice(0, 100).map((session) => (
                <Button
                  key={session.sessionId}
                  label={session.title ?? gt`Untitled conversation`}
                  tone="text"
                  fullWidth
                  loading={importing === session.sessionId}
                  disabled={
                    loading ||
                    importing !== null ||
                    (!canOperate &&
                      (!session.importedThreadId || session.nativeHistoryPending === true))
                  }
                  onPress={() => void open(session)}
                />
              ))}
              {!loading && sessions.length === 0 && !error ? (
                <AppText className="text-sm text-foreground-muted">{gt`No readable conversations. Open the history list on the shared desktop, then refresh.`}</AppText>
              ) : null}
              {cursor !== null ? (
                <Button
                  label={gt`Next page`}
                  tone="text"
                  disabled={loading || importing !== null}
                  onPress={() => void load(true)}
                />
              ) : null}
            </>
          )}
          {error ? (
            <AppText accessibilityRole="alert" className="text-sm text-danger">
              {error}
            </AppText>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
