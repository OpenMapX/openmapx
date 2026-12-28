"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import DialogContent from "@mui/material/DialogContent";
import TextField from "@mui/material/TextField";
import { authClient } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";

/** Asks for the address of an expired confirmation link, which better-auth does not name. */
export function ConfirmEmailDialog({
  returnUrl,
  onClose,
}: {
  /** The page the new link leads to. */
  returnUrl: string;
  onClose: () => void;
}) {
  const t = useTranslations("auth");
  const [email, setEmail] = useState("");
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{ severity: "success" | "error"; text: string } | null>(
    null,
  );

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSending(true);
    setResult(null);
    try {
      const { error } = await authClient.sendVerificationEmail({ email, callbackURL: returnUrl });
      setResult(
        error
          ? { severity: "error", text: error.message ?? t("confirmationNotSent") }
          : { severity: "success", text: t("confirmationSent") },
      );
    } catch {
      setResult({ severity: "error", text: t("confirmationNotSent") });
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
      <DialogHeader title={t("confirmEmail")} onClose={onClose} />
      <DialogContent>
        {result && (
          <Alert severity={result.severity} sx={{ mb: 2 }}>
            {result.text}
          </Alert>
        )}
        {result?.severity !== "success" && (
          <Box component="form" onSubmit={handleSubmit}>
            <TextField
              fullWidth
              label={t("email")}
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
              size="small"
              // Room for the field's label, which the content area would cut off.
              sx={{ mt: 1, mb: 2 }}
              autoComplete="email"
              autoFocus
              slotProps={{ htmlInput: { readOnly: sending } }}
            />
            <Button type="submit" variant="contained" fullWidth loading={sending} disabled={!email}>
              {t("sendNewMessage")}
            </Button>
          </Box>
        )}
      </DialogContent>
    </Dialog>
  );
}
