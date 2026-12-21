import Stack from "@mui/material/Stack";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import type { MouseEventHandler, ReactNode } from "react";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";
import { TableSkeleton } from "./TableSkeleton";

interface CatalogColumns {
  leading?: ReactNode;
  name: ReactNode;
  status: ReactNode;
  runtime?: ReactNode;
  details?: ReactNode;
  meta?: ReactNode;
  trailing?: ReactNode;
}

/**
 * Keep each control in one DOM position as a catalog changes width. A narrow
 * table puts the status and metadata under the name, leaving the two edges
 * for selection and actions. Explicit roles preserve the table hierarchy for
 * browsers that infer semantics from the CSS display type.
 */
export function AdminCatalogTable({
  label,
  columns,
  loading = false,
  stickyHeader = false,
  children,
}: {
  label: string;
  columns: CatalogColumns;
  loading?: boolean;
  stickyHeader?: boolean;
  children: ReactNode;
}) {
  return (
    <TableContainer sx={{ containerType: "inline-size" }}>
      <Table
        aria-label={label}
        stickyHeader={stickyHeader}
        role="table"
        size="small"
        sx={{
          "& th, & td": { overflowWrap: "anywhere" },
          "& [data-column=leading]": { width: 36, textAlign: "center", pr: 0 },
          "& [data-column=trailing]": { width: "1%", textAlign: "center" },
          "& tbody tr:last-child th": { borderBottom: 0 },
          "& .MuiChip-root": { height: "auto", minHeight: 24, maxWidth: "100%" },
          "& .MuiChip-label": { whiteSpace: "normal", overflowWrap: "anywhere" },
          "@container (max-width: 44rem)": {
            "&, & thead, & tbody": { display: "block" },
            "& tr": {
              display: "grid",
              gridTemplateColumns: "auto minmax(0, 1fr) auto",
              alignItems: "center",
              px: 1.5,
              py: 1.25,
              rowGap: 0.75,
            },
            "& thead tr": { py: 0.5, minHeight: 40, bgcolor: "action.hover" },
            "& thead tr, & tbody tr:not(:last-child)": {
              borderBottom: 1,
              borderColor: "divider",
            },
            "& [data-column]": {
              p: 0,
              border: 0,
              minWidth: 0,
              width: "auto",
              bgcolor: "transparent",
            },
            "& [data-column=leading]": { gridArea: "1 / 1", pr: 1.25, minWidth: 20 },
            "& [data-column=name]": { gridArea: "1 / 2 / 2 / -1" },
            "& tr:has([data-column=trailing]) [data-column=name]": { gridColumnEnd: 3 },
            "& [data-column=trailing]": { gridArea: "1 / 3", textAlign: "right" },
            "& thead [data-column=status], & thead [data-column=runtime], & thead [data-column=details], & thead [data-column=meta]:not(:has(.MuiTableSortLabel-root))":
              VISUALLY_HIDDEN,
            // Keep every sort control available when column headings collapse.
            "& thead tr:has(.MuiTableSortLabel-root) [data-column=leading], & thead tr:has(.MuiTableSortLabel-root) [data-column=trailing]":
              VISUALLY_HIDDEN,
            "& thead tr:has(.MuiTableSortLabel-root) [data-column=name]": {
              gridArea: "1 / 1 / 2 / 3",
            },
            "& thead [data-column=meta]:has(.MuiTableSortLabel-root)": { gridArea: "1 / 3" },
            "& .MuiTableSortLabel-root": { minHeight: 40 },
            "& tbody [data-column=status]": { gridArea: "2 / 2 / 3 / -1" },
            "& tbody [data-column=runtime]": { gridArea: "3 / 2 / 4 / -1" },
            "& tbody tr:has([data-column=runtime]) :is([data-column=details],[data-column=meta])": {
              gridRow: "4",
            },
            "& tbody [data-column=details]": { gridArea: "3 / 2" },
            "& tbody [data-column=meta]": { gridArea: "3 / 3", pl: 1, textAlign: "right" },
            "& td[colspan]": { gridColumn: "1 / -1", border: 0 },
          },
        }}
      >
        <TableHead role="rowgroup">
          <AdminCatalogRow header {...columns} />
        </TableHead>
        {loading ? (
          <TableSkeleton columns={Object.keys(columns).length} rows={6} />
        ) : (
          <TableBody role="rowgroup">{children}</TableBody>
        )}
      </Table>
    </TableContainer>
  );
}

const columnOrder = [
  "leading",
  "name",
  "status",
  "runtime",
  "details",
  "meta",
  "trailing",
] as const;

export function AdminCatalogRow({
  header = false,
  selected,
  onClick,
  ...cells
}: CatalogColumns & {
  header?: boolean;
  selected?: boolean;
  onClick?: MouseEventHandler<HTMLTableRowElement>;
}) {
  return (
    <TableRow
      role="row"
      hover={!header}
      selected={selected}
      onClick={onClick}
      sx={{ cursor: onClick ? "pointer" : undefined }}
    >
      {columnOrder.map((column) => {
        if (!Object.hasOwn(cells, column)) return null;
        const rowHeader = column === "name";
        return (
          <TableCell
            key={column}
            component={header || rowHeader ? "th" : "td"}
            scope={header ? "col" : rowHeader ? "row" : undefined}
            role={header ? "columnheader" : rowHeader ? "rowheader" : "cell"}
            data-column={column}
          >
            {cells[column]}
          </TableCell>
        );
      })}
    </TableRow>
  );
}

export function AdminCatalogIdentity({
  children,
  id,
  version,
  badge,
}: {
  children: ReactNode;
  id: string;
  version?: string | null;
  badge?: ReactNode;
}) {
  return (
    <Stack sx={{ gap: 0.25 }}>
      <Typography
        variant="body2"
        sx={{
          fontWeight: 650,
          "& a": { textDecoration: "none", color: "text.primary", display: "block" },
          "& a:hover, & a:focus-visible": {
            textDecoration: "underline",
            color: "primary.main",
            textUnderlineOffset: "3px",
          },
        }}
      >
        {children}
      </Typography>
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        <span>{id}</span>
        {version && (
          <>
            {" · v"}
            <span>{version}</span>
          </>
        )}
      </Typography>
      {badge}
    </Stack>
  );
}
