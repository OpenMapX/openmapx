import SearchIcon from "@mui/icons-material/Search";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import InputAdornment from "@mui/material/InputAdornment";
import TextField from "@mui/material/TextField";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

interface CatalogFiltersProps {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
  filtered: boolean;
  children: ReactNode;
  selection?: ReactNode;
}

/** Three common filters and optional bulk selection, sized to the available space. */
export function CatalogFilters({
  label,
  placeholder,
  value,
  onChange,
  onClear,
  filtered,
  children,
  selection,
}: CatalogFiltersProps) {
  const t = useTranslations("common");
  return (
    <Box sx={{ containerType: "inline-size" }}>
      <Box
        sx={{
          display: "grid",
          alignItems: "center",
          gap: 1.25,
          gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
          "& > :first-child": { gridColumn: "1 / -1" },
          "& .MuiSelect-select.MuiOutlinedInput-input": {
            height: "auto",
            minHeight: "1.4375rem",
            fontSize: "0.875rem",
            whiteSpace: "normal",
            overflowWrap: "anywhere",
          },
          "@container (max-width: 18rem)": { gridTemplateColumns: "minmax(0, 1fr)" },
          "@container (min-width: 38rem)": {
            gridTemplateColumns: selection
              ? "repeat(4, minmax(0, 1fr))"
              : "repeat(3, minmax(0, 1fr))",
          },
          "@container (min-width: 48rem)": {
            gridTemplateColumns: selection ? "1.8fr 1fr 1.2fr 1fr 1.45fr" : "2fr repeat(3, 1fr)",
            "& > :first-child": { gridColumn: "auto" },
          },
        }}
      >
        <TextField
          size="small"
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          slotProps={{
            htmlInput: { "aria-label": label },
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <SearchIcon fontSize="small" />
                </InputAdornment>
              ),
            },
          }}
        />
        {children}
        {selection}
        {filtered && (
          <Button size="small" sx={{ justifySelf: "start" }} onClick={onClear}>
            {t("clear")}
          </Button>
        )}
      </Box>
    </Box>
  );
}
