"use client";

import Portal from "@mui/material/Portal";
import Snackbar, { type SnackbarProps } from "@mui/material/Snackbar";

const container = () => document.getElementById("bottom-notices") ?? document.body;

/** Each notice owns its timer. Flex order keeps persistent messages above short ones. */
export function BottomNotice({
  persistent = false,
  ...props
}: SnackbarProps & { persistent?: boolean }) {
  return (
    <Portal container={container}>
      <Snackbar
        {...props}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
        sx={{ order: persistent ? 0 : 1 }}
      />
    </Portal>
  );
}
