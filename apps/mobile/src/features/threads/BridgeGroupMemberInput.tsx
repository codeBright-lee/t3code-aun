import type { ScopedThreadRef } from "@t3tools/contracts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { seedUserInputDraftAnswers } from "@t3tools/client-runtime/state/thread-requests";
import {
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, Var } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SymbolView } from "../../components/ui/AppSymbol";
import { threadEnvironment } from "../../state/threads";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { groupMemberUserInputSubmission } from "./bridge-group-member-presentation";

export function BridgeGroupMemberInput(props: {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly request: ThreadPendingUserInput;
}) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(props.request.questions, {}),
  );
  const [responding, setResponding] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const submission = groupMemberUserInputSubmission(props.threadRef, props.request, drafts);
  const disabled =
    responding || !canRespond || props.request.responseCapability === "not_resumable";
  const submit = (dismissRequest = false) => {
    if (
      disabled ||
      inFlight.current ||
      !readEnvironmentScope(props.threadRef.environmentId, AuthOrchestrationOperateScope) ||
      (!dismissRequest && submission === null)
    )
      return;
    inFlight.current = true;
    setResponding(true);
    setError(null);
    const request = dismissRequest
      ? dismiss({
          environmentId: props.threadRef.environmentId,
          input: { threadId: props.threadRef.threadId, requestId: props.request.requestId },
        })
      : respond(submission!);
    void request
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const failure = squashAtomCommandFailure(result);
          setError(failure instanceof Error ? failure.message : gt`Failed to submit response.`);
        }
      })
      .catch((error: unknown) => {
        setError(error instanceof Error ? error.message : gt`Failed to submit response.`);
      })
      .finally(() => {
        inFlight.current = false;
        setResponding(false);
      });
  };

  return (
    <View className="gap-3 rounded-xl border border-border bg-card-alt p-3">
      <Text className="font-t3-semibold text-sm text-foreground">
        <T>
          Reply to <Var>{props.title}</Var>
        </T>
      </Text>
      {props.request.questions.map((question) => (
        <View key={question.id} className="gap-2">
          {question.header ? (
            <Text className="font-t3-medium text-xs text-foreground-secondary">
              {question.header}
            </Text>
          ) : null}
          <Text selectable className="text-sm text-foreground">
            {question.question}
          </Text>
          {question.options.map((option) => {
            const value = option.value ?? option.label;
            const checked = isPendingUserInputOptionSelected(question, drafts[question.id], value);
            return (
              <Pressable
                key={value}
                accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                accessibilityLabel={option.label}
                accessibilityState={{ checked, disabled }}
                disabled={disabled}
                onPress={() =>
                  setDrafts((current) => ({
                    ...current,
                    [question.id]: togglePendingUserInputOptionSelection(
                      question,
                      current[question.id],
                      value,
                    ),
                  }))
                }
                className="min-h-11 flex-row items-center gap-2 rounded-lg border border-border-subtle px-3 py-2 active:bg-subtle"
              >
                <SymbolView
                  name={checked ? "checkmark.circle.fill" : "circle"}
                  size={18}
                  tintColorClassName="accent-primary-text"
                />
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="text-sm text-foreground">{option.label}</Text>
                  {option.description ? (
                    <Text className="text-xs text-foreground-muted">{option.description}</Text>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
          {question.allowCustomAnswer === false ? null : (
            <AppTextInput
              accessibilityLabel={question.question}
              value={drafts[question.id]?.customAnswer ?? ""}
              multiline
              editable={!disabled}
              onChangeText={(value) =>
                setDrafts((current) => ({
                  ...current,
                  [question.id]: setPendingUserInputCustomAnswer(
                    question,
                    current[question.id],
                    value,
                  ),
                }))
              }
              className="min-h-11 rounded-lg border border-border px-3 py-2 text-sm text-foreground"
            />
          )}
        </View>
      ))}
      <Button
        label={gt`Submit response`}
        disabled={disabled || submission === null}
        loading={responding}
        onPress={() => void submit()}
        fullWidth
      />
      {props.request.dismissible ? (
        <Button
          label={gt`Dismiss`}
          disabled={disabled}
          onPress={() => void submit(true)}
          fullWidth
        />
      ) : null}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
      {props.request.responseCapability === "not_resumable" ? (
        <Text className="text-xs text-foreground-muted">
          <T>The provider process for this request is no longer available.</T>
        </Text>
      ) : null}
    </View>
  );
}
