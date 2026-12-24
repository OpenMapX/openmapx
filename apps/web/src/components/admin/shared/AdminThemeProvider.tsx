"use client";

import GlobalStyles from "@mui/material/GlobalStyles";
import { createTheme, type Theme, ThemeProvider, useTheme } from "@mui/material/styles";
import { type ReactNode, useMemo } from "react";

/**
 * Admin-only Material theme. The public map deliberately has a different
 * density and surface model, so dashboard defaults live in this nested theme
 * instead of being repeated as `sx` props across every admin page.
 */
export function AdminThemeProvider({ children }: { children: ReactNode }) {
  const parentTheme = useTheme();
  const adminTheme = useMemo(
    () =>
      createTheme(parentTheme, {
        shape: { borderRadius: 10 },
        typography: {
          h5: { fontSize: "1.5rem", letterSpacing: "-0.02em", lineHeight: 1.35, fontWeight: 700 },
          h6: { fontSize: "1.125rem", lineHeight: 1.4, fontWeight: 700 },
          subtitle1: { fontSize: "1rem", lineHeight: 1.45, fontWeight: 650 },
          body2: { fontSize: "0.875rem", lineHeight: 1.5 },
          caption: { fontSize: "0.8125rem", lineHeight: 1.45 },
        },
        components: {
          MuiAlert: {
            defaultProps: { variant: "outlined" },
            styleOverrides: {
              root: {
                borderRadius: 8,
                alignItems: "flex-start",
                flexWrap: "wrap",
                columnGap: 9,
                padding: "4px 12px",
                "&.MuiAlert-outlined, &.MuiAlert-standard": {
                  "&.MuiAlert-colorError": { "--alert-accent": "var(--mui-palette-error-main)" },
                  "&.MuiAlert-colorWarning": {
                    "--alert-accent": "var(--mui-palette-warning-main)",
                  },
                  "&.MuiAlert-colorSuccess": {
                    "--alert-accent": "var(--mui-palette-success-main)",
                  },
                  "&.MuiAlert-colorInfo": { "--alert-accent": "var(--mui-palette-info-main)" },
                  backgroundColor: "color-mix(in srgb, var(--alert-accent) 8%, transparent)",
                  borderColor: "color-mix(in srgb, var(--alert-accent) 32%, transparent)",
                  color: "var(--mui-palette-text-primary)",
                },
              },
              icon: { marginRight: 0, fontSize: 20, paddingBlock: 6 },
              message: {
                flex: "1 1 10rem",
                paddingBlock: 6,
                fontSize: "0.875rem",
                lineHeight: 1.45,
                minWidth: 0,
                overflowWrap: "anywhere",
                maxWidth: "78ch",
              },
              action: {
                marginLeft: "auto",
                padding: 0,
                alignSelf: "center",
                marginRight: 0,
                maxWidth: "100%",
                flexWrap: "wrap",
              },
            },
          },
          MuiButtonBase: {
            styleOverrides: {
              root: {
                "&.Mui-focusVisible": {
                  outline: "2px solid var(--mui-palette-primary-main, currentColor)",
                  outlineOffset: -2,
                },
              },
            },
          },
          MuiButton: {
            defaultProps: { size: "small", disableElevation: true },
            styleOverrides: {
              root: {
                minHeight: 32,
                minWidth: 32,
                maxWidth: "100%",
                padding: "5px 10px",
                borderRadius: 6,
                textTransform: "none",
                fontSize: "0.8125rem",
                lineHeight: 1.45,
                fontWeight: 600,
                // Unlike "anywhere", this keeps a button in a row as wide as its words.
                overflowWrap: "break-word",
                "&:not(.MuiButton-fullWidth)": { width: "fit-content" },
                "&.MuiButton-text": { paddingInline: 7 },
                "&.MuiButton-colorWarning:not(.MuiButton-contained, .Mui-disabled)": {
                  color: "var(--mui-palette-Alert-warningColor)",
                },
                "&.MuiButton-colorInfo:not(.MuiButton-contained, .Mui-disabled)": {
                  color: "var(--mui-palette-Alert-infoColor)",
                },
                "& .MuiButton-startIcon": { marginRight: 6 },
                "& .MuiButton-endIcon": { marginLeft: 6 },
                "& .MuiButton-icon > :first-of-type": { fontSize: 17 },
                // Keep touch targets in normal flow. Only inset the paint, so adjacent
                // actions never claim the same strip of pixels, even on a wrapped row.
                "@media (pointer: coarse)": {
                  minHeight: 44,
                  minWidth: 44,
                  "&.MuiButton-contained, &.MuiButton-outlined": {
                    isolation: "isolate",
                    paddingBlock: 10,
                    backgroundColor: "transparent",
                    border: 0,
                    "&::before": {
                      content: '""',
                      position: "absolute",
                      inset: "5px 0",
                      zIndex: -1,
                      pointerEvents: "none",
                      borderRadius: "inherit",
                    },
                  },
                  "&.MuiButton-contained::before": {
                    backgroundColor: "var(--variant-containedBg)",
                  },
                  "&.MuiButton-outlined::before": {
                    border: "1px solid var(--variant-outlinedBorder, currentColor)",
                    backgroundColor: "var(--variant-outlinedBg, transparent)",
                  },
                  "&.Mui-disabled": {
                    "--variant-containedBg": "var(--mui-palette-action-disabledBackground)",
                    "--variant-outlinedBorder": "var(--mui-palette-action-disabledBackground)",
                  },
                },
              },
            },
          },
          MuiCard: {
            defaultProps: { elevation: 0 },
            styleOverrides: {
              root: ({ theme }: { theme: Theme }) => ({
                borderColor: (theme.vars ?? theme).palette.divider,
                borderRadius: 12,
              }),
            },
          },
          MuiCardContent: {
            styleOverrides: {
              root: { padding: 16, "&:last-child": { paddingBottom: 16 } },
            },
          },
          MuiChip: {
            defaultProps: { size: "small" },
            styleOverrides: {
              root: { height: 23, borderRadius: 6, fontWeight: 550, fontSize: "0.75rem" },
              filled: {
                "&.MuiChip-colorWarning": {
                  backgroundColor:
                    "color-mix(in srgb, var(--mui-palette-warning-main) 15%, transparent)",
                  color: "var(--mui-palette-Alert-warningColor)",
                },
                "&.MuiChip-colorInfo": {
                  backgroundColor:
                    "color-mix(in srgb, var(--mui-palette-info-main) 15%, transparent)",
                  color: "var(--mui-palette-Alert-infoColor)",
                },
              },
              outlined: {
                "&.MuiChip-colorInfo": { color: "var(--mui-palette-Alert-infoColor)" },
                "&.MuiChip-colorWarning": { color: "var(--mui-palette-Alert-warningColor)" },
                "&.MuiChip-colorError": { color: "var(--mui-palette-Alert-errorColor)" },
                "&.MuiChip-colorSuccess": { color: "var(--mui-palette-Alert-successColor)" },
              },
              labelSmall: { paddingInline: 8 },
            },
          },
          MuiDialog: {
            styleOverrides: {
              paper: {
                borderRadius: 16,
                "@media (prefers-reduced-motion: reduce)": {
                  transition: "none !important",
                  animation: "none !important",
                },
              },
              root: {
                "@media (prefers-reduced-motion: reduce)": {
                  "& *": { transition: "none !important", animation: "none !important" },
                },
              },
            },
          },
          MuiPopover: {
            styleOverrides: {
              root: {
                "@media (prefers-reduced-motion: reduce)": {
                  "& *": { transition: "none !important", animation: "none !important" },
                },
              },
            },
          },
          MuiDialogActions: {
            styleOverrides: { root: { padding: "8px 20px 16px" } },
          },
          MuiDialogContent: {
            styleOverrides: { root: { padding: "12px 20px" } },
          },
          MuiDialogTitle: {
            styleOverrides: { root: { padding: "18px 20px 8px", fontSize: "1.125rem" } },
          },
          MuiFormControl: {
            defaultProps: { size: "small" },
            styleOverrides: { root: { maxWidth: "100%" } },
          },
          MuiFormHelperText: {
            styleOverrides: {
              root: { fontSize: "0.8125rem", maxWidth: "68ch", lineHeight: 1.5, marginTop: 5 },
            },
          },
          MuiAccordion: { styleOverrides: { root: { "&.Mui-expanded": { marginBlock: 0 } } } },
          MuiFormControlLabel: {
            styleOverrides: { root: { "@media (pointer: coarse)": { minHeight: 44 } } },
          },
          MuiInputBase: {
            styleOverrides: { root: { "@media (pointer: coarse)": { minHeight: 44 } } },
          },
          MuiListItemButton: {
            styleOverrides: { root: { "@media (pointer: coarse)": { minHeight: 44 } } },
          },
          MuiDrawer: {
            styleOverrides: {
              paper: {
                "@media (prefers-reduced-motion: reduce)": { transition: "none !important" },
              },
            },
          },
          MuiIconButton: {
            defaultProps: { size: "small" },
            styleOverrides: {
              root: {
                borderRadius: 6,
                width: "fit-content",
                minWidth: 32,
                minHeight: 32,
                "& .MuiSvgIcon-root": { fontSize: 18 },
                "@media (pointer: coarse)": { minHeight: 44, minWidth: 44 },
              },
            },
          },
          MuiPaper: {
            defaultProps: { elevation: 0 },
            styleOverrides: {
              outlined: ({ theme }: { theme: Theme }) => ({
                borderColor: (theme.vars ?? theme).palette.divider,
                borderRadius: 12,
              }),
            },
          },
          MuiTab: {
            defaultProps: { disableRipple: true },
            styleOverrides: {
              root: {
                minHeight: 40,
                "@media (pointer: coarse)": { minHeight: 44 },
                minWidth: 0,
                padding: "8px 12px",
                textTransform: "none",
                fontSize: "0.8125rem",
                fontWeight: 600,
              },
            },
          },
          MuiTable: { defaultProps: { size: "small", stickyHeader: false } },
          MuiTableCell: {
            styleOverrides: {
              root: ({ theme }: { theme: Theme }) => ({
                padding: "8px 12px",
                fontVariantNumeric: "tabular-nums",
                borderColor: (theme.vars ?? theme).palette.divider,
                fontSize: "0.8125rem",
              }),
              head: ({ theme }: { theme: Theme }) => ({
                backgroundColor: (theme.vars ?? theme).palette.action.hover,
                color: (theme.vars ?? theme).palette.text.primary,
                fontSize: "0.8125rem",
                fontWeight: 700,
                letterSpacing: "0.015em",
                whiteSpace: "nowrap",
              }),
            },
          },
          MuiTablePagination: {
            styleOverrides: {
              root: ({ theme }: { theme: Theme }) => ({
                borderTop: `1px solid ${(theme.vars ?? theme).palette.divider}`,
              }),
              toolbar: {
                minHeight: "44px !important",
                paddingInline: 12,
                textTransform: "none",
                lineHeight: 1.4,
                fontWeight: 600,
                flexWrap: "wrap",
                justifyContent: "flex-end",
                rowGap: 4,
                paddingBlock: 4,
              },
              selectRoot: { marginRight: 12 },
              actions: { marginLeft: 8 },
              selectLabel: { margin: 0 },
              displayedRows: { margin: 0 },
            },
          },
          MuiTableRow: {
            styleOverrides: {
              root: ({ theme }: { theme: Theme }) => ({
                "&.MuiTableRow-hover:hover": {
                  backgroundColor: (theme.vars ?? theme).palette.action.hover,
                },
                "&:last-child td": { borderBottom: 0 },
              }),
            },
          },
          MuiTabs: {
            defaultProps: {
              variant: "scrollable",
              scrollButtons: "auto",
              allowScrollButtonsMobile: true,
            },
            styleOverrides: {
              root: ({ theme }: { theme: Theme }) => ({
                minHeight: 40,
                borderBottom: `1px solid ${(theme.vars ?? theme).palette.divider}`,
              }),
              indicator: { height: 3, borderRadius: "3px 3px 0 0" },
            },
          },
          MuiTextField: { defaultProps: { size: "small" } },
          MuiToggleButton: {
            defaultProps: { size: "small" },
            styleOverrides: {
              root: {
                minHeight: 32,
                fontSize: "0.8125rem",
                padding: "4px 10px",
                textTransform: "none",
                "@media (pointer: coarse)": { minHeight: 44 },
              },
            },
          },
          MuiToggleButtonGroup: {
            styleOverrides: { root: { maxWidth: "100%", flexWrap: "wrap", rowGap: 4 } },
          },
          MuiToolbar: { styleOverrides: { dense: { minHeight: 48 } } },
          MuiTooltip: { defaultProps: { arrow: true, enterDelay: 450 } },
        },
      }),
    [parentTheme],
  );

  return (
    <ThemeProvider theme={adminTheme}>
      <GlobalStyles
        styles={{
          "@media (prefers-reduced-motion: reduce)": {
            ".omx-admin, .omx-admin *": {
              transitionDuration: "0.01ms !important",
              animationDuration: "0.01ms !important",
              scrollBehavior: "auto !important",
            },
          },
        }}
      />
      {children}
    </ThemeProvider>
  );
}
