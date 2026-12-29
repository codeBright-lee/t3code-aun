import { useAtom } from "@effect/atom-react";
import { readBridgeAgents, type BridgeAgent } from "@t3tools/client-runtime/bridge-agent-selection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ProjectId,
  type ServerConfig,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  AppState,
  Pressable,
  ScrollView,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useNowMinuteMs } from "../../lib/clock";
import {
  readBridgeHistory,
  saveBridgeHistory,
  type BridgeHistoryDirectory,
  type BridgeHistorySession,
} from "../../persistence/bridge-session-history-cache";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import type { OpenThread } from "../home/HostPressurePill";

const PAGE_SIZE = 12;
const REFRESH_AFTER_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

// Navigation can unmount either history list; keep disclosure for this app session.
const computerExpanded = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.keepAlive),
);
const historyProject = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<ProjectId | null>(null).pipe(Atom.keepAlive),
);
const agentDisclosure = Atom.family((_key: string) =>
  Atom.make({ expanded: false, showSettled: false, visibleCount: PAGE_SIZE }).pipe(Atom.keepAlive),
);

function updatedTime(session: BridgeHistorySession): number {
  const time = session.updatedAt === null ? NaN : Date.parse(session.updatedAt);
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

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
  const [expanded, setExpanded] = useAtom(computerExpanded(props.environmentId));
  const [selectedProjectId, setSelectedProjectId] = useAtom(historyProject(props.environmentId));
  const project =
    props.projects.find((project) => project.id === selectedProjectId) ?? props.projects[0]!;
  const settleAfterDays = resolveProjectSettings(props.config.settings, project.id).settings
    .sidebarAutoSettleAfterDays;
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
          {agents.map((agent) => {
            const cacheKey = JSON.stringify([
              agent.instanceId,
              agent.aid,
              project.id,
              project.workspaceRoot,
            ]);
            return (
              <AgentHistory
                key={cacheKey}
                cacheKey={cacheKey}
                agent={agent}
                environmentId={props.environmentId}
                project={project}
                settleAfterDays={settleAfterDays}
                canList={props.config.providers.some(
                  (provider) =>
                    provider.instanceId === agent.instanceId &&
                    provider.nativeSessions?.canList === true,
                )}
                onOpenThread={props.onOpenThread}
              />
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

function AgentHistory(props: {
  readonly agent: BridgeAgent;
  readonly cacheKey: string;
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject;
  readonly settleAfterDays: number | null;
  readonly canList: boolean;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const list = useAtomCommand(serverEnvironment.listAcpRegistrySessions, { reportFailure: false });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const importSession = useAtomCommand(serverEnvironment.importAcpRegistrySession, {
    reportFailure: false,
  });
  const [{ expanded, showSettled, visibleCount }, setDisclosure] = useAtom(
    agentDisclosure(JSON.stringify([props.environmentId, props.cacheKey])),
  );
  const [directory, setDirectory] = useState<BridgeHistoryDirectory | null>(null);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const importingRef = useRef(false);
  const importController = useRef<AbortController | null>(null);
  const endReached = useRef(false);
  const now = useNowMinuteMs(expanded);
  const settleBefore =
    props.settleAfterDays === null
      ? Number.NEGATIVE_INFINITY
      : now - props.settleAfterDays * DAY_MS;
  const sessions = directory?.sessions ?? [];
  const isSettled = (session: BridgeHistorySession) => {
    const time = updatedTime(session);
    return time !== Number.NEGATIVE_INFINITY && time < settleBefore;
  };
  const settled = sessions.filter(isSettled);
  const recent = sessions.filter((session) => !isSettled(session));
  const visibleRecent = recent.slice(0, visibleCount);
  const visibleSettled = showSettled ? settled.slice(0, visibleCount) : [];
  const cursor = directory?.cursor ?? null;
  const hasMore =
    visibleCount < recent.length ||
    cursor !== null ||
    (showSettled && visibleCount < settled.length);

  const revealPage = () => {
    setDisclosure((value) => ({ ...value, visibleCount: value.visibleCount + PAGE_SIZE }));
  };
  const remember = async (next: BridgeHistoryDirectory) => {
    setDirectory(next);
    await saveBridgeHistory(props.environmentId, props.cacheKey, next).catch(() => undefined);
  };
  const load = async (mode: "open" | "refresh" | "more") => {
    if (request.current || importingRef.current) return;
    if (mode === "open" && directory && Date.now() - directory.fetchedAt < REFRESH_AFTER_MS) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(null);
    try {
      if (!props.canList && mode === "refresh") {
        const refreshed = await refreshProviders(
          {
            environmentId: props.environmentId,
            input: {
              instanceId: props.agent.instanceId,
              cwd: props.project.workspaceRoot,
              refreshModels: true,
            },
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        if (refreshed._tag !== "Success") {
          if (!isAtomCommandInterrupted(refreshed)) {
            const failure = squashAtomCommandFailure(refreshed);
            setError(
              failure instanceof Error ? failure.message : gt`Could not load shared conversations.`,
            );
          }
          return;
        }
        if (
          !refreshed.value.providers.some(
            (provider) =>
              provider.instanceId === props.agent.instanceId &&
              provider.nativeSessions?.canList === true,
          )
        )
          return;
      }
      if (mode === "open" && directory === null) {
        const cached = await readBridgeHistory(props.environmentId, props.cacheKey).catch(
          () => null,
        );
        if (controller.signal.aborted) return;
        if (cached !== null) {
          setDirectory(cached);
          if (Date.now() - cached.fetchedAt < REFRESH_AFTER_MS) return;
        }
      }
      if (!props.canList && mode !== "refresh") return;
      const more = mode === "more" && cursor !== null;
      const result = await list(
        {
          environmentId: props.environmentId,
          input: {
            instanceId: props.agent.instanceId,
            projectId: props.project.id,
            ...(more ? { cursor } : {}),
          },
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (result._tag === "Success") {
        const merged = new Map(
          (more ? sessions : []).map((session) => [session.sessionId, session]),
        );
        for (const session of result.value.sessions) merged.set(session.sessionId, session);
        const nextCursor = result.value.longNextCursor ?? result.value.nextCursor;
        if (more) revealPage();
        await remember({
          sessions: [...merged.values()].sort((left, right) => {
            const difference = updatedTime(right) - updatedTime(left);
            return Number.isNaN(difference) ? 0 : difference;
          }),
          cursor: more && nextCursor === cursor ? null : nextCursor,
          fetchedAt: more ? directory!.fetchedAt : Date.now(),
        });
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
  const refreshDirectory = useEffectEvent((opening = false) => {
    if (opening || (visibleCount <= PAGE_SIZE && !showSettled)) void load("open");
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh the external desktop directory only while this group and the app are visible
  useEffect(() => {
    if (!expanded) return;
    let active = true;
    void Promise.resolve().then(() => {
      if (active) refreshDirectory(true);
    });
    const refresh = () => {
      if (AppState.currentState === "active") refreshDirectory();
    };
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    const timer = setInterval(refresh, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
      subscription.remove();
      request.current?.abort();
      request.current = null;
      importController.current?.abort();
    };
  }, [expanded]);

  const open = async (session: BridgeHistorySession) => {
    if (importingRef.current) return;
    if (session.importedThreadId && !session.nativeHistoryPending) {
      props.onOpenThread({
        environmentId: props.environmentId,
        threadId: session.importedThreadId,
      });
      return;
    }
    const controller = new AbortController();
    request.current?.abort();
    request.current = null;
    setLoading(false);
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
        if (directory !== null) {
          void remember({
            ...directory,
            sessions: directory.sessions.map((item) =>
              item.sessionId === session.sessionId
                ? { ...item, importedThreadId: result.value.threadId, nativeHistoryPending: false }
                : item,
            ),
          });
        }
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

  const showMore = () => {
    if (visibleCount < recent.length || (showSettled && visibleCount < settled.length)) {
      revealPage();
    } else if (cursor !== null) {
      void load("more");
    }
  };
  const onScroll = ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
    const atEnd = contentSize.height - layoutMeasurement.height - contentOffset.y < 80;
    if (!atEnd) {
      endReached.current = false;
    } else if (!endReached.current && !loading && importing === null && !error) {
      endReached.current = true;
      showMore();
    }
  };
  const sessionButton = (session: BridgeHistorySession) => (
    <Button
      key={session.sessionId}
      label={session.title ?? gt`Untitled conversation`}
      tone="text"
      fullWidth
      loading={importing === session.sessionId}
      disabled={
        importing !== null ||
        (!canOperate && (!session.importedThreadId || session.nativeHistoryPending === true))
      }
      onPress={() => void open(session)}
    />
  );

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={props.agent.label}
        onPress={() => {
          if (expanded) setLoading(false);
          endReached.current = false;
          setDisclosure((value) => ({ ...value, expanded: !value.expanded }));
        }}
        className="min-h-11 flex-row items-center gap-2 px-2"
      >
        <AppText className="text-foreground-muted">{expanded ? "▾" : "▸"}</AppText>
        <AppText className="font-t3-medium text-foreground">{props.agent.label}</AppText>
      </Pressable>
      {expanded ? (
        <View className="gap-2 pb-3 pl-6">
          <AppText className="text-xs text-foreground-muted">{gt`Shows history currently readable on the shared desktop. Select a conversation to continue it.`}</AppText>
          <Button
            label={gt`Refresh`}
            tone="text"
            size="compact"
            loading={loading}
            disabled={importing !== null}
            onPress={() => void load("refresh")}
          />
          {!props.canList && directory === null ? (
            <AppText className="text-sm text-foreground-muted">{gt`History is not ready. Refresh to check this agent again.`}</AppText>
          ) : (
            <>
              <ScrollView
                nestedScrollEnabled
                style={{ maxHeight: 320 }}
                keyboardShouldPersistTaps="handled"
                scrollEventThrottle={100}
                onScroll={onScroll}
              >
                {visibleRecent.map(sessionButton)}
                {settled.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: showSettled }}
                    className="min-h-11 flex-row items-center gap-2 px-2"
                    onPress={() =>
                      setDisclosure((value) => ({ ...value, showSettled: !value.showSettled }))
                    }
                  >
                    <AppText accessible={false} className="text-foreground-muted">
                      {showSettled ? "▾" : "▸"}
                    </AppText>
                    <AppText className="text-sm text-foreground-muted">
                      {props.agent.label} · {gt({ context: "thread list section" })`Settled`} (
                      {settled.length}
                      {cursor === null ? "" : "+"})
                    </AppText>
                  </Pressable>
                ) : null}
                {visibleSettled.map(sessionButton)}
                {hasMore ? (
                  <Button
                    label={gt`Next page`}
                    tone="text"
                    disabled={loading || importing !== null}
                    onPress={showMore}
                  />
                ) : null}
              </ScrollView>
              {!loading && sessions.length === 0 && !error ? (
                <AppText className="text-sm text-foreground-muted">{gt`No readable conversations. Open the history list on the shared desktop, then refresh.`}</AppText>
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
