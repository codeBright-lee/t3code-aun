import type {
  AunEnrollmentCreateResult,
  AunNetworkSettings,
  AunNetworkStatus,
  EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { authEnvironment } from "~/state/auth";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Switch } from "../../ui/switch";
import { QRCodeSvg } from "../../ui/qr-code";
import { SettingsRow } from "../settingsLayout";

export function AunSharingSettings({
  environmentId,
  settings,
  status,
  canWriteAccess,
  canCreateEnrollment,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: AunNetworkSettings;
  readonly status?: AunNetworkStatus | undefined;
  readonly canWriteAccess: boolean;
  readonly canCreateEnrollment: boolean;
}) {
  const gt = useGT();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const createEnrollment = useAtomCommand(authEnvironment.createAunEnrollment, {
    reportFailure: false,
  });
  const [creatingQr, setCreatingQr] = useState(false);
  const [qrError, setQrError] = useState(false);
  const [enrollment, setEnrollment] = useState<
    (AunEnrollmentCreateResult & { hostAid: string; deviceId: string }) | null
  >(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the one-time QR visible only until its server expiry
  useEffect(() => {
    if (!enrollment) return;
    const timer = setTimeout(
      () => setEnrollment(null),
      Math.max(0, enrollment.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [enrollment]);
  const [draft, setDraft] = useState<{ readonly source: string; readonly value: string } | null>(
    null,
  );
  const [peerAid, setPeerAid] = useState("");
  const [saving, setSaving] = useState(false);
  const aid = draft?.source === settings.aid ? draft.value : settings.aid;
  const normalizedAid = aid.trim();
  const normalizedPeerAid = peerAid.trim();
  const canAddPeer =
    normalizedPeerAid.length > 0 &&
    settings.allowedPeers.length < 32 &&
    !settings.allowedPeers.includes(normalizedPeerAid);
  const currentStatus = status?.aid === settings.aid ? status : undefined;
  const visibleEnrollment =
    settings.enabled &&
    currentStatus?.state === "ready" &&
    enrollment !== null &&
    enrollment?.hostAid === settings.aid &&
    enrollment.deviceId === currentStatus.deviceId
      ? enrollment
      : null;
  const statusLabel = !settings.enabled
    ? gt`Off`
    : currentStatus?.state === "ready"
      ? gt`Online`
      : currentStatus?.state === "error"
        ? gt`Connection failed`
        : gt`Connecting…`;

  const save = (next: AunNetworkSettings, onSaved?: () => void) => {
    if (!canWriteAccess || saving) return;
    setSaving(true);
    updateSettings(
      { aunNetwork: next },
      {
        onSaved: () => {
          setSaving(false);
          onSaved?.();
        },
        onFailed: () => setSaving(false),
      },
    );
  };

  const generateQr = async () => {
    if (!canCreateEnrollment || creatingQr || !currentStatus?.deviceId) return;
    setCreatingQr(true);
    setQrError(false);
    setEnrollment(null);
    const result = await createEnrollment({
      environmentId,
      input: {},
    });
    if (result._tag === "Success") {
      setEnrollment({
        ...result.value,
        hostAid: settings.aid,
        deviceId: currentStatus.deviceId,
      });
    } else {
      setQrError(true);
    }
    setCreatingQr(false);
  };

  return (
    <SettingsRow
      id="aun-sharing"
      title={gt`AUN network`}
      description={gt`Share this machine with Android through AUN.`}
      status={
        <div className="space-y-1" aria-live="polite">
          <p>{statusLabel}</p>
          {settings.enabled && currentStatus?.state === "error" && currentStatus.error ? (
            <p role="alert">{currentStatus.error}</p>
          ) : null}
        </div>
      }
      control={
        <Switch
          checked={settings.enabled}
          disabled={!canWriteAccess || saving || (!settings.enabled && settings.aid.length === 0)}
          aria-label={gt`Share over AUN`}
          onCheckedChange={(enabled) => save({ ...settings, enabled })}
        />
      }
    >
      <fieldset disabled={!canWriteAccess || saving} className="grid gap-4 pt-3 pb-2">
        <form
          className="grid gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (normalizedAid.length === 0 || normalizedAid === settings.aid) return;
            save({ ...settings, aid: normalizedAid }, () => setDraft(null));
          }}
        >
          <Label htmlFor={`aun-host-aid-${environmentId}`}>
            <T>Host AID</T>
          </Label>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input
                id={`aun-host-aid-${environmentId}`}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                font="mono"
                value={aid}
                required
                maxLength={254}
                pattern="[a-z0-9_][a-z0-9_.@\-]{0,253}"
                onChange={(event) => setDraft({ source: settings.aid, value: event.target.value })}
              />
            </div>
            <Button
              type="submit"
              size="sm"
              disabled={normalizedAid.length === 0 || normalizedAid === settings.aid}
            >
              <T>Save</T>
            </Button>
          </div>
        </form>
        {currentStatus?.deviceId ? (
          <div className="grid gap-1.5">
            <Label htmlFor={`aun-host-device-${environmentId}`}>
              <T>Host device ID</T>
            </Label>
            <Input
              id={`aun-host-device-${environmentId}`}
              font="mono"
              readOnly
              value={currentStatus.deviceId}
            />
          </div>
        ) : null}
        <div className="grid gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={
              !canCreateEnrollment ||
              creatingQr ||
              currentStatus?.state !== "ready" ||
              settings.allowedPeers.length >= 32
            }
            onClick={() => void generateQr()}
          >
            <T>Connect with QR code</T>
          </Button>
          <form
            className="grid gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (!canAddPeer) return;
              save(
                { ...settings, allowedPeers: [...settings.allowedPeers, normalizedPeerAid] },
                () => setPeerAid(""),
              );
            }}
          >
            <Label htmlFor={`aun-phone-aid-${environmentId}`}>
              <T>Authorized phone AIDs</T>
            </Label>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  id={`aun-phone-aid-${environmentId}`}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  font="mono"
                  value={peerAid}
                  required
                  maxLength={254}
                  pattern="[a-z0-9_][a-z0-9_.@\-]{0,253}"
                  onChange={(event) => setPeerAid(event.target.value)}
                />
              </div>
              <Button type="submit" size="sm" disabled={!canAddPeer}>
                <T>Authorize</T>
              </Button>
            </div>
          </form>
          {settings.allowedPeers.length > 0 ? (
            <ul className="grid gap-2">
              {settings.allowedPeers.map((peer) => (
                <li key={peer} className="flex min-w-0 items-center justify-between gap-2">
                  <code className="min-w-0 text-xs break-all">{peer}</code>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive-outline"
                    aria-label={gt`Revoke AUN access for ${{ aid: peer }}`}
                    onClick={() =>
                      save({
                        ...settings,
                        allowedPeers: settings.allowedPeers.filter((entry) => entry !== peer),
                      })
                    }
                  >
                    <T>Revoke</T>
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>No phone is authorized.</T>
            </p>
          )}
        </div>
        {qrError ? (
          <p role="alert" className="text-sm text-destructive">
            <T>Could not create the QR code. Check that AUN sharing is online.</T>
          </p>
        ) : null}
        {visibleEnrollment ? (
          <div className="grid justify-items-start gap-2" aria-live="polite">
            <QRCodeSvg
              value={visibleEnrollment.qrUrl}
              size={360}
              className="h-auto max-w-full"
              marginSize={4}
              title={gt`AUN connection QR code`}
            />
            <p className="text-xs text-muted-foreground">
              <T>
                Scan in Android T3 Code's Add connection screen. This code works once and expires in
                five minutes.
              </T>
            </p>
          </div>
        ) : null}
      </fieldset>
      <p className="max-w-2xl pb-3 text-xs leading-normal text-muted-foreground">
        <T>
          Scan to exchange AIDs and connect through AUN. The phone and host can use different
          networks.
        </T>
      </p>
    </SettingsRow>
  );
}
