"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  deleteAdminRemoteCredential,
  putAdminRemoteCredential,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import type { AdminSetting } from "@openmapx/core/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";

type Target = NonNullable<AdminSetting["remoteCredentials"]>[number];

export function RemoteBindingCredential({
  target,
  disabled,
}: {
  target: Target;
  disabled: boolean;
}) {
  const t = useTranslations("adminSettings.remoteCredential");
  const { client, apiUrl } = useActivityClient();
  const owner = useAdminMutationOwner(client, target.bindingKey);
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [entered, setEntered] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const { generation, bindingKey } = target;
  const blocked = disabled || pending;
  const clear = () => {
    if (input.current) input.current.value = "";
    setEntered(false);
  };
  // Do not store a credential in React Query, a settings draft or mutation variables.
  const submit = async (remove: boolean) => {
    if (blocked) return;
    const token = input.current?.value;
    if (remove ? !generation : !token) return;
    clear();
    setConfirm(false);
    setPending(true);
    setFailed(false);
    try {
      if (remove && generation)
        unwrapAdminResponse(
          await deleteAdminRemoteCredential(bindingKey, { generation }, { client }),
        );
      else if (token)
        unwrapAdminResponse(
          await putAdminRemoteCredential(bindingKey, { generation, token }, { client }),
        );
    } catch {
      if (owner.active) setFailed(true);
    } finally {
      await qc.invalidateQueries({ queryKey: ["admin", "settings", apiUrl] });
      if (owner.active) setPending(false);
    }
  };
  return (
    <Paper variant="outlined" sx={{ p: 2, overflowWrap: "anywhere" }}>
      <Stack spacing={1.5}>
        <div>
          <Typography variant="subtitle2">
            {t("heading", { extension: target.extensionId, version: target.version })}
          </Typography>
          <Typography variant="body2">{target.base}</Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {target.privateAddresses.length
              ? t("addresses", { addresses: target.privateAddresses.join(", ") })
              : t("public")}
          </Typography>
        </div>
        <details>
          <Typography
            component="summary"
            variant="body2"
            sx={{ cursor: "pointer", color: "primary.main" }}
          >
            {t("operations", { integration: target.integrationId })}
          </Typography>
          <Stack spacing={0.5} sx={{ mt: 1 }}>
            {target.operations.map((operation) => (
              <Typography key={operation} component="code" variant="body2">
                {operation}
              </Typography>
            ))}
          </Stack>
        </details>
        <Typography variant="body2">{t("description")}</Typography>
        {disabled && <Alert severity="info">{t("dirty")}</Alert>}
        {target.unreadable ? (
          <Alert severity="error">{t("unreadable")}</Alert>
        ) : (
          target.failure && <Alert severity="warning">{t(target.failure)}</Alert>
        )}
        {failed && <Alert severity="error">{t("error")}</Alert>}
        {confirm ? (
          <>
            <Typography variant="body2">{t("question", { endpoint: target.base })}</Typography>
            <Stack direction="row" useFlexGap sx={{ flexWrap: "wrap" }} spacing={1}>
              <Button onClick={() => setConfirm(false)}>{t("cancel")}</Button>
              <Button
                color="error"
                variant="contained"
                disabled={blocked}
                onClick={() => void submit(true)}
              >
                {t("confirm")}
              </Button>
            </Stack>
          </>
        ) : (
          <>
            <TextField
              size="small"
              inputRef={input}
              label={t("input")}
              type="password"
              autoComplete="new-password"
              disabled={blocked}
              helperText={target.unreadable ? undefined : generation ? t("stored") : t("empty")}
              onChange={(event) => setEntered(!!event.target.value)}
            />
            <Stack direction="row" useFlexGap sx={{ flexWrap: "wrap" }} spacing={1}>
              <Button
                variant="contained"
                disabled={blocked || !entered}
                onClick={() => void submit(false)}
              >
                {generation ? t("replace") : t("save")}
              </Button>
              {entered && <Button onClick={clear}>{t("clear")}</Button>}
              {generation && (
                <Button
                  color="error"
                  disabled={blocked}
                  onClick={() => {
                    clear();
                    setConfirm(true);
                  }}
                >
                  {t("remove")}
                </Button>
              )}
            </Stack>
          </>
        )}
      </Stack>
    </Paper>
  );
}
