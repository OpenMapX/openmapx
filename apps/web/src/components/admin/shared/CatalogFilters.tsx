import SearchIcon from "@mui/icons-material/Search";

import InputAdornment from "@mui/material/InputAdornment";
import TextField from "@mui/material/TextField";
import type { ReactNode } from "react";
import { FilterBar } from "./FilterBar";

interface CatalogFiltersProps {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
  filtered: boolean;
  children: ReactNode;
  applied: string[];
}

/** Search and three common filters, sized to the available space. */
export function CatalogFilters({
  label,
  placeholder,
  value,
  onChange,
  onClear,
  filtered,
  children,
  applied,
}: CatalogFiltersProps) {
  return (
    <FilterBar
      primary={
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
      }
      applied={applied}
      onClear={filtered ? onClear : undefined}
    >
      {children}
    </FilterBar>
  );
}
