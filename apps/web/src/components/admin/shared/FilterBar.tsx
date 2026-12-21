"use client";

import FilterListIcon from "@mui/icons-material/FilterList";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import { useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";

/** One set of controls at every width, including while navigation is opening. */
export function FilterBar({
  primary,
  children,
  applied,
  onClear,
  alwaysVisible,
}: {
  primary: ReactNode;
  children: ReactNode;
  applied: readonly string[];
  onClear?: () => void;
  alwaysVisible?: ReactNode;
}) {
  const t = useTranslations("adminShared");
  const common = useTranslations("common");
  const id = useId();
  const [open, setOpen] = useState(false);
  const labels = applied.filter(Boolean);
  return (
    <Box sx={{ containerType: "inline-size" }}>
      <Box
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 1,
          flexWrap: "wrap",
          "& .MuiSelect-select.MuiOutlinedInput-input": {
            height: "auto",
            minHeight: "1.4375rem",
            fontSize: "0.875rem",
            whiteSpace: "normal",
            overflowWrap: "anywhere",
          },
        }}
      >
        <Box sx={{ flex: "1 1 12rem", minWidth: 0, "& > *": { width: "100%", minWidth: 0 } }}>
          {primary}
        </Box>
        <Button
          startIcon={<FilterListIcon />}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          sx={{ "@container (min-width: 46rem)": { display: "none" }, px: 1 }}
        >
          {labels.length ? t("filterCount", { count: labels.length }) : t("filtersLabel")}
        </Button>
        <Box
          id={id}
          sx={{
            display: "grid",
            "@container (width < 46rem)": { display: open ? "grid" : "none" },
            flex: "1 0 100%",
            minWidth: 0,
            gap: 1,
            gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 12rem),1fr))",
            "@container (min-width: 46rem)": {
              display: "grid",
              flex: "3 1 30rem",
              gridTemplateColumns: "repeat(3,minmax(0,1fr))",
            },
            "& > .MuiFormControl-root": { minWidth: 0 },
          }}
        >
          {children}
        </Box>
        {alwaysVisible}
        {!open && labels.length > 0 && (
          <Box
            sx={{
              fontSize: "0.8125rem",
              color: "text.secondary",
              overflowWrap: "anywhere",
              "@container (min-width: 46rem)": { display: "none" },
            }}
          >
            {labels.join(" · ")}
          </Box>
        )}
        {onClear && (
          <Button onClick={onClear} size="small" color="inherit">
            {common("clear")}
          </Button>
        )}
      </Box>
    </Box>
  );
}
