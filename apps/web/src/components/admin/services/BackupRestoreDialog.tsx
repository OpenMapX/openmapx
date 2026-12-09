"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormGroup from "@mui/material/FormGroup";
import FormHelperText from "@mui/material/FormHelperText";
import FormLabel from "@mui/material/FormLabel";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import Typography from "@mui/material/Typography";
import * as sdk from "@openmapx/core/api-admin-sdk";
import type { AdminServiceBackup } from "@openmapx/core/api-contracts";
import { useMutation } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { serviceOrThrow } from "@/lib/admin/serviceAdmin";
import { useServiceJobRegistration } from "@/lib/admin/serviceAdminJobs";
import { useAdminMutationKey, useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { useActivityClient } from "../activity/activityQueries";
import { useAdminToast } from "../shared/AdminToast";

interface RestorableService {
  serviceId: string;
  parts: { kind: "database" | "volume"; volumeId?: string; sizeBytes: number }[];
}

/**
 * The services a backup can restore, from its `database` and `volume`
 * components in manifest order. The recovery kit, the extension state and
 * kinds this release does not know are never offered.
 */
export function restorableServices(backup: AdminServiceBackup): RestorableService[] {
  const services = new Map<string, RestorableService>();
  for (const component of backup.components ?? []) {
    if (component.kind !== "database" && component.kind !== "volume") continue;
    if (!component.serviceId) continue;
    const entry = services.get(component.serviceId) ?? {
      serviceId: component.serviceId,
      parts: [],
    };
    entry.parts.push({
      kind: component.kind,
      ...(component.volumeId ? { volumeId: component.volumeId } : {}),
      sizeBytes: component.sizeBytes,
    });
    services.set(component.serviceId, entry);
  }
  return [...services.values()];
}

const KNOWN_KINDS = new Set(["database", "volume", "recovery-kit", "extension-state"]);
const KNOWN_SCOPES = new Set(["instance", "services"]);

/**
 * What a backup holds besides the services the dialog offers, and why the
 * whole backup cannot be restored: the component kinds and the scope this
 * release does not know, the only causes the operations agent reports.
 */
export function backupRestoreLimits(backup: AdminServiceBackup) {
  const kinds = new Set((backup.components ?? []).map((component) => component.kind));
  const unknownKinds = [...kinds].filter((kind) => !KNOWN_KINDS.has(kind));
  const unknownScope = backup.scope && !KNOWN_SCOPES.has(backup.scope) ? backup.scope : null;
  const notOffered = [
    ...(kinds.has("recovery-kit") ? (["kit"] as const) : []),
    ...(kinds.has("extension-state") ? (["extension"] as const) : []),
    ...(unknownKinds.length > 0 ? (["unknown"] as const) : []),
  ];
  return { unknownKinds, unknownScope, notOffered };
}

/**
 * Restores the services the administrator ticks from one backup. The dialog
 * sends exactly the ticked services' ids; every service starts ticked.
 */
export function BackupRestoreDialog({
  backup,
  open,
  onClose,
}: {
  backup: AdminServiceBackup;
  open: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("adminServices");
  const tCommon = useTranslations("common");
  const format = useAdminFormat();
  const { client, apiUrl } = useActivityClient();
  const register = useServiceJobRegistration();
  const showToast = useAdminToast();
  const intent = useAdminMutationKey(client);
  const services = useMemo(() => restorableServices(backup), [backup]);
  const [selected, setSelected] = useState<readonly string[]>(() =>
    services.map((service) => service.serviceId),
  );
  const [stopRunning, setStopRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const serviceIds = services
    .map((service) => service.serviceId)
    .filter((serviceId) => selected.includes(serviceId));
  const owner = useAdminMutationOwner(
    client,
    JSON.stringify([backup.name, serviceIds, stopRunning]),
  );
  const locale = useLocale();
  const limits = useMemo(() => backupRestoreLimits(backup), [backup]);
  const listFormat = useMemo(
    () => new Intl.ListFormat(locale, { style: "long", type: "conjunction" }),
    [locale],
  );

  const restore = useMutation({
    retry: false,
    mutationFn: async (payload: { serviceIds: string[]; stopRunning: boolean }) => {
      const execution = owner;
      const key = intent.forIntent(JSON.stringify([backup.name, payload]));
      if (execution.active) setError(null);
      try {
        const result = await serviceOrThrow(
          sdk.restoreAdminServiceBackup(
            backup.name,
            { "idempotency-key": key },
            { serviceIds: payload.serviceIds, stopRunning: payload.stopRunning },
            { client },
          ),
        );
        register({ client, apiUrl, jobId: result.jobId, effect: { kind: "backups" } });
        if (execution.active) {
          showToast(t("restoreQueued", { name: backup.name, jobId: result.jobId }));
          onClose();
        }
        intent.complete(key);
      } catch (failure) {
        if (execution.active) {
          const message = adminErrorText(failure, t("restoreFailed"));
          setError(message);
          showToast(message, "error");
        }
        throw failure;
      }
    },
  });

  const toggle = (serviceId: string, checked: boolean) =>
    setSelected((current) =>
      checked ? [...current, serviceId] : current.filter((id) => id !== serviceId),
    );

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t("restoreBackupTitle")}</DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 2, pt: 0.5 }}>
          <Alert severity="warning">{t("restoringOverwritesCurrentServiceData")}</Alert>
          <Typography variant="body2">
            {t.rich("restoreTarget", {
              name: backup.name,
              strong: (chunks) => <strong>{chunks}</strong>,
            })}
          </Typography>
          {backup.restorable === false && (
            <Alert severity="info">
              <Typography variant="body2">{t("backupsPage.restore.notRestorable")}</Typography>
              {limits.unknownKinds.length > 0 && (
                <Typography variant="body2">
                  {t("backupsPage.restore.unknownKinds", {
                    kinds: listFormat.format(limits.unknownKinds),
                  })}
                </Typography>
              )}
              {limits.unknownScope && (
                <Typography variant="body2">
                  {t("backupsPage.restore.unknownScope", { scope: limits.unknownScope })}
                </Typography>
              )}
            </Alert>
          )}
          {services.length === 0 ? (
            <Alert severity="info">{t("backupsPage.restore.noComponents")}</Alert>
          ) : (
            <FormControl component="fieldset" variant="standard" error={serviceIds.length === 0}>
              <FormLabel component="legend">{t("backupsPage.restore.components")}</FormLabel>
              <Typography variant="caption" sx={{ display: "block", color: "text.secondary" }}>
                {t("backupsPage.restore.together")}
              </Typography>
              <FormGroup>
                {services.map((service) => (
                  <FormControlLabel
                    key={service.serviceId}
                    control={
                      <Checkbox
                        checked={selected.includes(service.serviceId)}
                        onChange={(event) => toggle(service.serviceId, event.target.checked)}
                      />
                    }
                    label={
                      <span>
                        <Typography component="span" variant="body2" sx={{ fontWeight: 600 }}>
                          {service.serviceId}
                        </Typography>
                        <Typography
                          component="span"
                          variant="caption"
                          sx={{ display: "block", color: "text.secondary" }}
                        >
                          {service.parts
                            .map((part) =>
                              t("backupsPage.restore.part", {
                                kind: part.kind,
                                volume: part.volumeId ?? "",
                                size: format.bytes(part.sizeBytes),
                              }),
                            )
                            .join(" · ")}
                        </Typography>
                      </span>
                    }
                  />
                ))}
              </FormGroup>
              {serviceIds.length === 0 && (
                <FormHelperText>{t("backupsPage.restore.noneSelected")}</FormHelperText>
              )}
            </FormControl>
          )}
          {limits.notOffered.length > 0 && (
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("backupsPage.restore.notOffered", {
                parts: listFormat.format(
                  limits.notOffered.map((part) =>
                    t("backupsPage.restore.notOfferedPart", { part }),
                  ),
                ),
              })}
            </Typography>
          )}
          <FormControlLabel
            control={
              <Switch checked={stopRunning} onChange={(e) => setStopRunning(e.target.checked)} />
            }
            label={t("stopCurrentlyRunningTargetServices")}
          />
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={restore.isPending}>
          {tCommon("cancel")}
        </Button>
        <Button
          variant="contained"
          color="warning"
          disabled={restore.isPending || serviceIds.length === 0}
          onClick={() => restore.mutate({ serviceIds, stopRunning })}
        >
          {restore.isPending ? t("queueing") : t("restore")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
