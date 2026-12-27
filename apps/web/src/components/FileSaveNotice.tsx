"use client";

import Alert from "@mui/material/Alert";
import Portal from "@mui/material/Portal";
import Snackbar from "@mui/material/Snackbar";
import { useTranslations } from "next-intl";
import { useLayoutEffect } from "react";
import { answerFileSave, dropFileSaves, useFileSaveStore } from "@/stores/fileSaveStore";
import { ConfirmDialog } from "./ui/ConfirmDialog";

/**
 * Tells the user of the phone app why a file was not saved, and asks for the
 * tap that saves it. The file's own screen may be gone by then.
 *
 * Mount it inside the session boundary: a file belongs to the session that
 * asked for it and is dropped with it.
 */
export function FileSaveNotice() {
  const t = useTranslations("fileSave");
  const tCommon = useTranslations("common");
  const problem = useFileSaveStore((state) => state.problem);
  const question = useFileSaveStore((state) => state.question);
  useLayoutEffect(() => dropFileSaves, []);

  const short = problem === "cancelled" || problem === "busy";
  const close = () => useFileSaveStore.setState({ problem: null });
  return (
    <>
      {question && (
        <ConfirmDialog
          open
          title={t("question", { name: question.name })}
          message={t("ready")}
          confirmLabel={t("save")}
          onConfirm={() => answerFileSave(true)}
          onCancel={() => answerFileSave(false)}
        />
      )}
      {problem && (
        // A new node at the end of the page, so an open dialog does not hide it.
        <Portal key={problem}>
          <Snackbar
            open
            autoHideDuration={short ? 6000 : null}
            onClose={(_event, reason) => {
              if (reason !== "clickaway") close();
            }}
            anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
            // Takes the place of a failed change's notice (see `providers.tsx`).
            data-mutation-notice
            sx={{ "&&": { bottom: "calc(var(--omx-safe-bottom) + 12px)" } }}
          >
            <Alert
              variant="filled"
              severity={short ? "info" : "error"}
              onClose={close}
              closeText={tCommon("close")}
            >
              {t(problem)}
            </Alert>
          </Snackbar>
        </Portal>
      )}
    </>
  );
}
