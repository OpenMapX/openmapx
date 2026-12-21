"use client";
import {
  createContext,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useContext,
  useState,
} from "react";

interface Filters {
  search: string;
  origin: "all" | "built-in" | "community";
  enabled: "all" | "enabled" | "disabled";
  status: "all" | "enabled" | "disabled" | "unhealthy" | "unconfigured";
  domain: string;
  capability: string;
  unhealthy: boolean;
}

const initial: Filters = {
  search: "",
  origin: "all",
  enabled: "all",
  status: "all",
  domain: "all",
  capability: "",
  unhealthy: false,
};
const FilterContext = createContext<[Filters, Dispatch<SetStateAction<Filters>>] | null>(null);

/** Lives only while browsing one catalog and its details. Never carry bulk targets with filters. */
export function CatalogFilterProvider({ children }: { children: ReactNode }) {
  const state = useState(initial);
  return <FilterContext.Provider value={state}>{children}</FilterContext.Provider>;
}

export function useCatalogFilters() {
  const local = useState(initial);
  const [filters, setFilters] = useContext(FilterContext) ?? local;
  return {
    filters,
    updateFilters: (changes: Partial<Filters>) =>
      setFilters((current) => ({ ...current, ...changes })),
    resetFilters: () => setFilters(initial),
  };
}
