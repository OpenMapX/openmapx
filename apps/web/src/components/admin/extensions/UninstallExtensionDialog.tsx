"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormLabel from "@mui/material/FormLabel";
import Radio from "@mui/material/Radio";
import RadioGroup from "@mui/material/RadioGroup";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import Dialog from "@/components/ui/Dialog";

export type UninstallDataChoice = "keep" | "remove";

/**
 * What deleting an extension's data removes and what it leaves, and the
 * acknowledgement a deletion needs: the same for an uninstall that removes
 * the data and for removing data kept earlier.
 */
function DeletionConsequences({
  removed,
  acknowledged,
  onAcknowledge,
}: {
  removed: "removeDataRemoved" | "purgeDataRemoved";
  acknowledged: boolean;
  onAcknowledge: (value: boolean) => void;
}) {
  const t = useTranslations("adminExtensions");
  return (
    <Alert severity="error" variant="outlined">
      <Typography variant="body2">{t(removed)}</Typography>
      <Typography variant="body2" sx={{ mt: 0.5 }}>
        {t("removeDataRemains")}
      </Typography>
      <FormControlLabel
        sx={{ mt: 1, alignItems: "flex-start" }}
        control={
          <Checkbox
            checked={acknowledged}
            onChange={(event) => onAcknowledge(event.target.checked)}
            sx={{ pt: 0.25 }}
          />
        }
        label={<Typography variant="body2">{t("removeDataConfirm")}</Typography>}
      />
    </Alert>
  );
}

/**
 * Uninstalling asks what happens to the extension's data, with nothing
 * chosen in advance. Removing it cannot be undone, so it needs an explicit
 * acknowledgement; keeping it is refused while erasures of that data are owed.
 */
export function UninstallExtensionDialog({
  open,
  name,
  pendingErasures,
  busy = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  name: string;
  pendingErasures: number;
  busy?: boolean;
  onConfirm: (choice: UninstallDataChoice) => void;
  onClose: () => void;
}) {
  const opening = useOpening(open);
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <UninstallChoice
        key={opening}
        name={name}
        pendingErasures={pendingErasures}
        busy={busy}
        onConfirm={onConfirm}
        onClose={onClose}
      />
    </Dialog>
  );
}

/**
 * Counts openings: keyed by it, a dialog's form starts empty each time it
 * opens and keeps its content while it fades out.
 */
function useOpening(open: boolean): number {
  const [opening, setOpening] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOpening(opening + 1);
  }
  return opening;
}

function UninstallChoice({
  name,
  pendingErasures,
  busy,
  onConfirm,
  onClose,
}: {
  name: string;
  pendingErasures: number;
  busy: boolean;
  onConfirm: (choice: UninstallDataChoice) => void;
  onClose: () => void;
}) {
  const t = useTranslations("adminExtensions");
  const tCommon = useTranslations("common");
  const labelId = useId();
  const [choice, setChoice] = useState<UninstallDataChoice | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const keepBlocked = pendingErasures > 0;
  const ready = choice === "keep" ? !keepBlocked : choice === "remove" && acknowledged;
  return (
    <>
      <DialogTitle>{t("uninstallTitle", { name })}</DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 2 }}>
          <Typography variant="body2">{t("uninstallIntro")}</Typography>
          <FormControl>
            <FormLabel id={labelId}>{t("dataChoice")}</FormLabel>
            <RadioGroup
              aria-labelledby={labelId}
              value={choice ?? ""}
              onChange={(event) => {
                setChoice(event.target.value as UninstallDataChoice);
                // An acknowledgement belongs to the deletion it was given for.
                setAcknowledged(false);
              }}
            >
              <FormControlLabel
                value="keep"
                disabled={keepBlocked}
                sx={{ alignItems: "flex-start", mb: 1 }}
                control={<Radio sx={{ pt: 0.25 }} />}
                label={<Typography variant="body2">{t("keepData", { name })}</Typography>}
              />
              <FormControlLabel
                value="remove"
                sx={{ alignItems: "flex-start" }}
                control={<Radio sx={{ pt: 0.25 }} />}
                label={<Typography variant="body2">{t("removeData")}</Typography>}
              />
            </RadioGroup>
          </FormControl>
          {keepBlocked && (
            <Alert severity="warning">{t("keepDataBlocked", { count: pendingErasures })}</Alert>
          )}
          {choice === "remove" && (
            <DeletionConsequences
              removed="removeDataRemoved"
              acknowledged={acknowledged}
              onAcknowledge={setAcknowledged}
            />
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          {tCommon("cancel")}
        </Button>
        <Button
          variant="contained"
          color="error"
          disabled={!ready || busy}
          onClick={() => {
            if (choice && ready && !busy) onConfirm(choice);
          }}
        >
          {t(choice === "remove" ? "uninstallRemoveData" : "uninstallKeepData")}
        </Button>
      </DialogActions>
    </>
  );
}

/** Deleting the data an uninstalled extension left behind, behind the same acknowledgement. */
export function PurgeExtensionDataDialog({
  open,
  name,
  busy = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  name: string;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const opening = useOpening(open);
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <PurgeConfirmation
        key={opening}
        name={name}
        busy={busy}
        onConfirm={onConfirm}
        onClose={onClose}
      />
    </Dialog>
  );
}

function PurgeConfirmation({
  name,
  busy,
  onConfirm,
  onClose,
}: {
  name: string;
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("adminExtensions");
  const tCommon = useTranslations("common");
  const [acknowledged, setAcknowledged] = useState(false);
  return (
    <>
      <DialogTitle>{t("purgeTitle", { name })}</DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 2 }}>
          <Typography variant="body2">{t("purgeIntro", { name })}</Typography>
          <DeletionConsequences
            removed="purgeDataRemoved"
            acknowledged={acknowledged}
            onAcknowledge={setAcknowledged}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          {tCommon("cancel")}
        </Button>
        <Button
          variant="contained"
          color="error"
          disabled={!acknowledged || busy}
          onClick={() => {
            if (acknowledged && !busy) onConfirm();
          }}
        >
          {t("purgeConfirmButton")}
        </Button>
      </DialogActions>
    </>
  );
}
