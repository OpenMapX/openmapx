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
import type { AdminInstalledExtension } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { type ReactNode, useRef } from "react";
import Dialog from "@/components/ui/Dialog";
import { HostCommand } from "../shared/HostCommand";
import { AdvisoryText } from "./extensionSecurity";

/**
 * The host commands that install and change extensions. Fixed text only: an
 * id, name or URL the server sends is never put into a command.
 */
export const EXTENSION_HOST_COMMANDS = {
  preview: "openmapx ext preview <id-or-url>",
  install: "openmapx ext install <id-or-url> --confirmation <fingerprint>",
  previewUpdate: "openmapx ext preview <id>",
  update: "openmapx ext update <id> --confirmation <fingerprint>",
  disable: "openmapx ext disable <id>",
  setting: "openmapx ext settings <id> --set <key>=<value>",
  secret: "openmapx ext settings <id> --set-file <key>=-",
  enable: "openmapx ext enable <id>",
  remove: "openmapx ext remove <id>",
  purge: "openmapx ext purge <id>",
} as const;

/**
 * The host commands that install and remove a standalone integration. Fixed
 * text only: an integration id, version or digest the server sends is never
 * put into a command.
 */
export const STANDALONE_HOST_COMMANDS = {
  install: "openmapx integrations install <artifact> --artifact --sha256 <sha256>",
  remove: "openmapx integrations remove <id>",
  restartApi: "openmapx services restart api",
} as const;

/** Collapsed host instructions under a summary line, like the other admin pages' host steps. */
function HostDetails({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details>
      <Typography
        component="summary"
        variant="body2"
        sx={{ cursor: "pointer", color: "primary.main" }}
      >
        {summary}
      </Typography>
      <Stack sx={{ gap: 0.75, mt: 1 }}>{children}</Stack>
    </details>
  );
}

function GuideLink() {
  const t = useTranslations("adminExtensions");
  return (
    <Link
      href="https://docs.openmapx.org/administration/community-extensions/#use-the-cli"
      target="_blank"
      rel="noopener"
      variant="body2"
    >
      {t("hostCommandsGuide")}
    </Link>
  );
}

/** How an extension is reviewed and installed on the host, by catalogue id or manifest URL. */
export function InstallOnHost() {
  const t = useTranslations("adminExtensions");
  return (
    <HostDetails summary={t("installOnHost")}>
      <Typography variant="body2">{t("installOnHostIntro")}</Typography>
      <HostCommand command={EXTENSION_HOST_COMMANDS.preview} />
      <HostCommand command={EXTENSION_HOST_COMMANDS.install} />
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        {t.rich("directInstallTrust", { strong: (chunks) => <strong>{chunks}</strong> })}
      </Typography>
      <GuideLink />
    </HostDetails>
  );
}

/**
 * How a standalone integration is installed from a reviewed prebuilt archive
 * or removed on the host, and the API restart that loads the change.
 */
export function StandaloneOnHost() {
  const t = useTranslations("adminExtensions");
  return (
    <HostDetails summary={t("standaloneOnHost")}>
      <Alert severity="warning" variant="outlined">
        <Typography variant="body2">{t("communityIntegrationCodeRunsInApi")}</Typography>
        <Typography variant="body2" sx={{ mt: 0.5 }}>
          {t("communityIntegrationCodeRunsInBrowser")}
        </Typography>
      </Alert>
      <Typography variant="body2">{t("standaloneInstallOnHost")}</Typography>
      <HostCommand command={STANDALONE_HOST_COMMANDS.install} />
      <Typography variant="body2">{t("standaloneRemoveOnHost")}</Typography>
      <HostCommand command={STANDALONE_HOST_COMMANDS.remove} />
      <Typography variant="body2">{t("standaloneRestartApi")}</Typography>
      <HostCommand command={STANDALONE_HOST_COMMANDS.restartApi} />
      <Link
        href="https://docs.openmapx.org/administration/community-extensions/#standalone-integrations"
        target="_blank"
        rel="noopener"
        variant="body2"
      >
        {t("standaloneHostGuide")}
      </Link>
    </HostDetails>
  );
}

/** How kept data is deleted on the host; it cannot be undone. */
export function PurgeOnHost() {
  const t = useTranslations("adminExtensions");
  return (
    <HostDetails summary={t("purgeOnHost")}>
      <Alert severity="warning" variant="outlined">
        <Typography variant="body2">{t("purgeOnHostIntro")}</Typography>
        <Typography variant="body2" sx={{ mt: 0.5 }}>
          {t("purgeDataRemoved")}
        </Typography>
        <Typography variant="body2" sx={{ mt: 0.5 }}>
          {t("removeDataRemains")}
        </Typography>
      </Alert>
      <HostCommand command={EXTENSION_HOST_COMMANDS.purge} />
    </HostDetails>
  );
}

function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Stack component="section" aria-label={title} sx={{ gap: 0.75 }}>
      <Typography variant="subtitle2" component="h3">
        {title}
      </Typography>
      {children}
    </Stack>
  );
}

/**
 * The host commands that apply to one installed extension in the state shown:
 * update when the catalogue has a newer version, disable or enable, and the
 * two ways to uninstall it. Enable is not offered while a security advisory
 * covers the installed version, and keeping data is not offered while
 * erasures of that data are still owed.
 */
function ManageSteps({ ext }: { ext: AdminInstalledExtension }) {
  const t = useTranslations("adminExtensions");
  const advised = ext.critical !== null || ext.advisoryKey !== null;
  const keepBlocked = ext.pendingErasures > 0;
  return (
    <Stack sx={{ gap: 2.5 }}>
      <Typography variant="body2">
        {t.rich("manageOnHostIntro", {
          id: ext.id,
          code: (chunks) => (
            <Box component="code" sx={{ overflowWrap: "anywhere" }}>
              {chunks}
            </Box>
          ),
        })}
      </Typography>
      {advised && (
        <Alert severity="error">
          {ext.critical ? (
            <AdvisoryText
              reason={ext.critical.reason}
              maxVersion={ext.critical.maxVersion ?? null}
            />
          ) : (
            <Typography variant="body2">{t("advisoryReasonUnavailable")}</Typography>
          )}
          <Typography variant="body2" sx={{ mt: 0.5, fontWeight: 600 }}>
            {t(ext.enabled ? "advisoryRunningCode" : "hostEnableRefused")}
          </Typography>
        </Alert>
      )}
      {ext.hasUpdate === true && (
        <Step title={t("update")}>
          <Typography variant="body2">{t("hostUpdate")}</Typography>
          <HostCommand command={EXTENSION_HOST_COMMANDS.previewUpdate} />
          <HostCommand command={EXTENSION_HOST_COMMANDS.update} />
        </Step>
      )}
      {ext.enabled ? (
        <Step title={t("disable")}>
          <Typography variant="body2">{t("hostDisable")}</Typography>
          <HostCommand command={EXTENSION_HOST_COMMANDS.disable} />
        </Step>
      ) : (
        ext.disabledReason !== "incompatible" &&
        !advised && (
          <Step title={t("enable")}>
            <HostCommand command={EXTENSION_HOST_COMMANDS.enable} />
          </Step>
        )
      )}
      <Step title={t("uninstall")}>
        {keepBlocked ? (
          <Alert severity="warning">{t("keepDataBlocked", { count: ext.pendingErasures })}</Alert>
        ) : (
          <>
            <Typography variant="body2">{t("hostRemove")}</Typography>
            <HostCommand command={EXTENSION_HOST_COMMANDS.remove} />
            <Alert severity="warning" variant="outlined">
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {t("hostRemoveData")}
              </Typography>
              <Typography variant="body2" sx={{ mt: 0.5 }}>
                {t("removeDataRemoved")}
              </Typography>
              <Typography variant="body2" sx={{ mt: 0.5 }}>
                {t("removeDataRemains")}
              </Typography>
            </Alert>
            <HostCommand command={EXTENSION_HOST_COMMANDS.purge} />
          </>
        )}
      </Step>
      <GuideLink />
    </Stack>
  );
}

/** The host commands for one installed extension, in a dialog of their own. */
export function ManageOnHostDialog({
  ext,
  onClose,
}: {
  ext: AdminInstalledExtension | null;
  onClose: () => void;
}) {
  const t = useTranslations("adminExtensions");
  const tCommon = useTranslations("common");
  // The last extension stays shown while the dialog fades out.
  const last = useRef(ext);
  if (ext) last.current = ext;
  const shown = ext ?? last.current;
  return (
    <Dialog open={ext !== null} onClose={onClose} fullWidth maxWidth="sm" scroll="paper">
      {shown && (
        <>
          <DialogTitle>{t("manageOnHostTitle", { name: shown.name })}</DialogTitle>
          <DialogContent dividers>
            <ManageSteps ext={shown} />
          </DialogContent>
          <DialogActions>
            <Button onClick={onClose}>{tCommon("close")}</Button>
          </DialogActions>
        </>
      )}
    </Dialog>
  );
}
