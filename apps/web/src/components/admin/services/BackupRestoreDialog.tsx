"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Link from "@mui/material/Link";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import type { AdminServiceBackup } from "@openmapx/core/api-contracts";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useId, useMemo } from "react";
import Dialog from "@/components/ui/Dialog";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { HostCommand } from "../shared/HostCommand";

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
 * What a backup holds besides the services a host restore covers, and why the
 * whole backup cannot be restored: the component kinds and the scope this
 * release does not know.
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
 * The host commands that verify and restore a backup, as `openmapx backup`
 * defines them. They are fixed text with placeholders: no backup name,
 * service ID or other server value is ever put into a command, so nothing a
 * backup is called can change what an operator copies.
 */
export const HOST_RESTORE_COMMANDS = {
  verify: "openmapx backup verify <name>",
  restore: "openmapx backup restore <name> --stop-running",
  restoreServices: "openmapx backup restore <name> --services <service> --stop-running",
} as const;

const code = (chunks: ReactNode) => <code style={{ whiteSpace: "nowrap" }}>{chunks}</code>;
/** Server values appear only as `<samp>` data, apart from the commands. */
const samp = (chunks: ReactNode) => <samp>{chunks}</samp>;

/**
 * Previews what a host restore of one backup covers and how to run it. A
 * restore replaces live data, so it runs only on the host; this dialog sends
 * no request.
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
  const tRestore = useTranslations("adminServices.backupsPage.restore");
  const tCommon = useTranslations("common");
  const format = useAdminFormat();
  const services = useMemo(() => restorableServices(backup), [backup]);
  const locale = useLocale();
  const limits = useMemo(() => backupRestoreLimits(backup), [backup]);
  const listFormat = useMemo(
    () => new Intl.ListFormat(locale, { style: "long", type: "conjunction" }),
    [locale],
  );
  const servicesHeadingId = useId();
  const wholeBackup =
    backup.restorable !== false && !limits.unknownScope && limits.unknownKinds.length === 0;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t("restoreBackupTitle")}</DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 2, pt: 0.5, overflowWrap: "anywhere" }}>
          <Typography variant="subtitle2">
            {t.rich("restoreTarget", { name: backup.name, samp })}
          </Typography>
          <Typography variant="body2" color="textSecondary">
            {format.dateTime(backup.createdAt)} ·{" "}
            {backup.scope ? t("backupsPage.table.scopeValue", { scope: backup.scope }) : "—"} ·{" "}
            {format.bytes(backup.totalBytes)}
          </Typography>
          {backup.checks?.restoreTest && !backup.checks.restoreTest.ok && (
            <Alert severity={backup.checks.restoreTest.skipped ? "warning" : "error"}>
              {tRestore("unproven")}
            </Alert>
          )}
          <Alert severity="warning">
            <Typography variant="body2">{t("restoringOverwritesCurrentServiceData")}</Typography>
            <Typography variant="body2">{tRestore("erasures")}</Typography>
          </Alert>
          {!wholeBackup && (
            <Alert severity="info">
              <Typography variant="body2">{tRestore("notRestorable")}</Typography>
              {limits.unknownKinds.length > 0 && (
                <Typography variant="body2">
                  {tRestore("unknownKinds", {
                    kinds: listFormat.format(limits.unknownKinds),
                  })}
                </Typography>
              )}
              {limits.unknownScope && (
                <Typography variant="body2">
                  {tRestore("unknownScope", { scope: limits.unknownScope })}
                </Typography>
              )}
            </Alert>
          )}
          {services.length === 0 ? (
            <Alert severity="info">{tRestore("noComponents")}</Alert>
          ) : (
            <Box>
              <Typography id={servicesHeadingId} variant="subtitle2">
                {tRestore("components")}
              </Typography>
              <Typography variant="caption" sx={{ display: "block", color: "text.secondary" }}>
                {tRestore("together")}
              </Typography>
              <Box component="ul" aria-labelledby={servicesHeadingId} sx={{ m: 0, mt: 1, pl: 2.5 }}>
                {services.map((service) => (
                  <li key={service.serviceId}>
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
                          tRestore("part", {
                            kind: part.kind,
                            volume: part.volumeId ?? "",
                            size: format.bytes(part.sizeBytes),
                          }),
                        )
                        .join(" · ")}
                    </Typography>
                  </li>
                ))}
              </Box>
            </Box>
          )}
          {limits.notOffered.length > 0 && (
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {tRestore("notOffered", {
                parts: listFormat.format(
                  limits.notOffered.map((part) => tRestore("notOfferedPart", { part })),
                ),
              })}
            </Typography>
          )}
          <Stack sx={{ gap: 1 }}>
            <Typography variant="subtitle2">{tRestore("hostTitle")}</Typography>
            <Typography variant="body2">{tRestore("hostIntro")}</Typography>
            <HostCommand command={HOST_RESTORE_COMMANDS.verify} />
            <Typography variant="body2" sx={{ fontWeight: 600 }}>
              {tRestore("stopIfFailed")}
            </Typography>
            {services.length > 0 && (
              <>
                <Typography variant="body2">{tRestore.rich("hostStop", { code })}</Typography>
                {wholeBackup && (
                  <>
                    <Typography variant="body2">{tRestore("hostRestore")}</Typography>
                    <HostCommand command={HOST_RESTORE_COMMANDS.restore} />
                  </>
                )}
                <Typography variant="body2">
                  {tRestore.rich("hostRestoreServices", { code })}
                </Typography>
                <HostCommand command={HOST_RESTORE_COMMANDS.restoreServices} />
              </>
            )}
            <Link
              href="https://docs.openmapx.org/administration/backup-and-restore/#restoring"
              target="_blank"
              rel="noopener"
              variant="body2"
            >
              {tRestore("guide")}
            </Link>
          </Stack>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{tCommon("close")}</Button>
      </DialogActions>
    </Dialog>
  );
}
