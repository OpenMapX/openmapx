import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import type { ReactNode } from "react";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";

/** Keeps an identifier on one line while the rows stand side by side. Stacked, it may break. */
export const IDENTIFIER = { "@container (min-width: 52.01rem)": { whiteSpace: "nowrap" } } as const;

/** Keep the same rows, focus targets and headers when an inventory needs to stack. */
export function InventoryTable({
  label,
  columns,
  children,
}: {
  label: string;
  columns: readonly string[];
  children: ReactNode;
}) {
  return (
    <TableContainer sx={{ containerType: "inline-size" }}>
      <Table
        size="small"
        role="table"
        aria-label={label}
        sx={{
          "& td, & th": { overflowWrap: "anywhere" },
          "& th": { whiteSpace: "normal" },
          "@container (max-width: 52rem)": {
            "&, & tbody": { display: "block" },
            "& thead": VISUALLY_HIDDEN,
            "& tbody tr": {
              display: "grid",
              gridTemplateColumns: "minmax(0,1fr)",
              gap: 0.875,
              p: 1.75,
            },
            "& tbody tr + tr": { borderTop: 1, borderColor: "divider" },
            "& tbody tr td": {
              display: "flex",
              gap: 1,
              p: 0,
              border: 0,
              maxWidth: "100%",
              minWidth: 0,
              alignItems: "baseline",
              flexWrap: "wrap",
              textAlign: "left",
            },
            "& tbody td:first-child": { fontWeight: 650 },
            // A right-aligned cell is reversed, which would put its value before its label.
            "& tbody tr td[data-label]": { flexDirection: "row" },
            "& td[data-label]::before": {
              content: "attr(data-label)",
              color: "text.secondary",
              fontWeight: 500,
              flex: "0 1 36%",
            },
            "& td[data-label] > *": { minWidth: 0 },
            "& .MuiChip-root": {
              maxWidth: "100%",
              whiteSpace: "normal",
              height: "auto",
              minHeight: 24,
            },
            "& .MuiChip-label": { whiteSpace: "normal", overflowWrap: "anywhere" },
            "& td:last-child": { pt: 0.5 },
          },
        }}
      >
        <TableHead role="rowgroup">
          <TableRow role="row">
            {columns.map((name, index) => (
              <TableCell
                scope="col"
                role="columnheader"
                key={name}
                align={index === columns.length - 1 ? "right" : "left"}
              >
                {name}
              </TableCell>
            ))}
          </TableRow>
        </TableHead>
        <TableBody role="rowgroup">{children}</TableBody>
      </Table>
    </TableContainer>
  );
}
