"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemText from "@mui/material/ListItemText";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { createApiClient } from "@openmapx/core";
import { type QueryKey, useMutation } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { AdminRequestError, adminErrorText } from "@/lib/admin/adminRequestError";
import { useServiceJobRegistration } from "@/lib/admin/serviceAdminJobs";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import {
  type AdminOperationContract,
  type AdminOperationField,
  type AdminOperationFormValues,
  AdminOperationInputError,
  type AdminOperationPreview,
  initialFormValues,
  previewAdminOperation,
  runAdminOperation,
} from "./adminOperationsApi";
import { UpdateHostActions, UpdatePreview } from "./UpdatePreview";
import { useOperationText } from "./useOperationText";

export interface AdminOperationCardProps {
  apiUrl: string;
  operation: AdminOperationContract;
  onQueued: (jobId: string, operation: AdminOperationContract) => void;
  onError?: (message: string) => void;
  refreshKeys?: readonly QueryKey[];
  region?: string;
}

function fieldIssue(
  error: unknown,
  field: AdminOperationField,
): { error: boolean; helperText?: string } {
  if (!(error instanceof AdminOperationInputError)) return { error: false };
  const issue = error.issues.find((candidate) => candidate.path === field.name);
  return issue ? { error: true, helperText: issue.message } : { error: false };
}

function OperationField({
  field,
  value,
  disabled,
  issue,
  onChange,
}: {
  field: AdminOperationField;
  value: string | boolean;
  disabled: boolean;
  issue: { error: boolean; helperText?: string };
  onChange: (value: string | boolean) => void;
}) {
  if (field.kind === "boolean") {
    return (
      <FormControlLabel
        control={
          <Switch
            checked={value === true}
            disabled={disabled}
            onChange={(event) => onChange(event.target.checked)}
          />
        }
        label={field.label}
      />
    );
  }
  return (
    <TextField
      size="small"
      select={field.kind === "select"}
      label={field.label}
      placeholder={field.placeholder}
      required={field.required}
      disabled={disabled}
      value={typeof value === "string" ? value : ""}
      error={issue.error}
      helperText={issue.helperText ?? field.helpText}
      onChange={(event) => onChange(event.target.value)}
    >
      {field.kind === "select"
        ? (field.options ?? []).map((option) => (
            <MenuItem key={option.value} value={option.value}>
              {option.label}
            </MenuItem>
          ))
        : null}
    </TextField>
  );
}

/**
 * Renders one catalog entry as a form. Submitting asks the server for a
 * redacted preview, shows it (with the confirmation copy for destructive
 * operations), and only then queues the job.
 */
export function AdminOperationCard(props: AdminOperationCardProps) {
  return <OperationView key={JSON.stringify([props.apiUrl, props.operation])} {...props} />;
}
function OperationView({
  apiUrl,
  operation,
  onQueued,
  onError,
  refreshKeys,
  region,
}: AdminOperationCardProps) {
  const t = useTranslations("adminServices");
  const tCommon = useTranslations("common");
  const operationText = useOperationText();
  const client = useMemo(
    () => createApiClient({ baseUrl: apiUrl, credentials: "include" }),
    [apiUrl],
  );
  const owner = useAdminMutationOwner(client);
  const register = useServiceJobRegistration();
  const [values, setValues] = useState<AdminOperationFormValues>(() =>
    initialFormValues(operation),
  );
  const [preview, setPreview] = useState<AdminOperationPreview | null>(null);
  const update = operation.id === "update";
  const confirmable = !update || (operation.version === 2 && !!preview?.update?.steps.length);
  const destructive = operation.risk === "destructive";

  const previewMutation = useMutation({
    retry: false,
    mutationFn: async () => {
      const execution = owner;
      try {
        runMutation.reset();
        const result = await previewAdminOperation(client, operation.id, values);
        if (execution.active) setPreview(result);
      } catch (error) {
        if (execution.active && !(error instanceof AdminOperationInputError))
          onError?.(adminErrorText(error, t("previewFailed")));
        throw error;
      }
    },
  });
  const runMutation = useMutation({
    retry: false,
    mutationFn: async () => {
      const execution = owner;
      const effect = { kind: "operations", refreshKeys } as const;
      try {
        if (!confirmable) return;
        const jobId = await runAdminOperation(
          client,
          operation.id,
          update
            ? {
                ...values,
                previewDigest: preview?.update?.digest ?? "",
                confirmationToken: preview?.update?.confirmationToken ?? "",
              }
            : values,
        );
        register({ client, apiUrl, jobId, effect });
        if (execution.active) {
          setPreview(null);
          onQueued(jobId, operation);
        }
      } catch (error) {
        if (execution.active) {
          onError?.(adminErrorText(error, t("operationFailed")));
        }
        throw error;
      }
    },
  });

  const busy = previewMutation.isPending || runMutation.isPending;
  const unconfirmed =
    runMutation.error instanceof AdminRequestError && runMutation.error.unconfirmed;
  const requiredMissing = operation.fields.some(
    (field) =>
      field.required &&
      typeof values[field.name] === "string" &&
      !String(values[field.name]).trim(),
  );

  return (
    <Box component="section" sx={{ overflowWrap: "anywhere" }} data-operation-id={operation.id}>
      <Stack spacing={1.5}>
        <div>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            {operation.title}
          </Typography>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {operation.description}
          </Typography>
        </div>
        {region && operation.fields.some((field) => field.name === "region") && (
          <Button
            size="small"
            sx={{ alignSelf: "start" }}
            disabled={busy || !!preview}
            onClick={() => setValues((current) => ({ ...current, region }))}
          >
            {t("useRegion", { region })}
          </Button>
        )}
        {operation.fields.map((field) => (
          <OperationField
            key={field.name}
            field={field}
            value={values[field.name] ?? (field.kind === "boolean" ? false : "")}
            disabled={busy || !!preview}
            issue={fieldIssue(runMutation.error ?? previewMutation.error, field)}
            onChange={(value) => setValues((current) => ({ ...current, [field.name]: value }))}
          />
        ))}
        {previewMutation.error && !(previewMutation.error instanceof AdminOperationInputError) && (
          <Alert severity="error">
            {adminErrorText(previewMutation.error, t("previewFailed"))}
          </Alert>
        )}
        {operation.id === "download-osm" && (
          <Typography variant="body2">{t("downloadImpact")}</Typography>
        )}
        <Button
          variant="contained"
          color={destructive ? "warning" : "primary"}
          onClick={() => previewMutation.mutate()}
          disabled={busy || requiredMissing}
        >
          {update ? t("refreshPreview") : t("queueTitle", { title: operation.title })}
        </Button>
      </Stack>

      <Dialog
        open={preview !== null}
        onClose={() => setPreview(null)}
        busy={busy}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>
          {update
            ? t("operations.update.title")
            : (operation.confirmation?.title ?? t("queueTitle", { title: operation.title }))}
        </DialogTitle>
        <DialogContent>
          {runMutation.isError && (
            <Alert severity="error">
              {adminErrorText(runMutation.error, t("operationFailed"))}
            </Alert>
          )}
          <Stack sx={{ gap: 1.5, pt: 0.5, overflowWrap: "anywhere" }}>
            <Typography variant="caption" color="textSecondary">
              {t("operationId", { id: operation.id })}
            </Typography>
            {previewMutation.error &&
              !(previewMutation.error instanceof AdminOperationInputError) && (
                <Alert severity="error">
                  {adminErrorText(previewMutation.error, t("previewFailed"))}
                </Alert>
              )}
            {operation.id === "download-osm" && (
              <Typography variant="body2">{t("downloadImpact")}</Typography>
            )}
            {destructive && operation.confirmation && (
              <Alert severity="warning">{operation.confirmation.message}</Alert>
            )}
            {update ? (
              operation.version === 2 && preview?.update ? (
                <>
                  <UpdatePreview
                    update={preview.update}
                    failFast={preview.input.failFast === true}
                  />
                  <UpdateHostActions
                    builds={preview.update.builds}
                    followUp={preview.update.followUp}
                  />
                </>
              ) : (
                <Alert severity="warning">{t("refreshMissing")}</Alert>
              )
            ) : (
              <>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("thisJobWill")}
                </Typography>
                <List dense disablePadding>
                  {(preview ? operationText.steps(operation.id, preview) : []).map((line) => (
                    <ListItem key={line} disableGutters>
                      <ListItemText primary={line} />
                    </ListItem>
                  ))}
                </List>
              </>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPreview(null)} disabled={busy}>
            {confirmable ? tCommon("cancel") : tCommon("close")}
          </Button>
          {confirmable && (
            <Button
              variant="contained"
              color={destructive ? "warning" : "primary"}
              disabled={busy || (update && runMutation.isError && !unconfirmed)}
              onClick={() => runMutation.mutate()}
            >
              {runMutation.isPending ? t("queueing") : tCommon("confirm")}
            </Button>
          )}
        </DialogActions>
      </Dialog>
    </Box>
  );
}
