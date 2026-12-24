import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import type { ReactNode } from "react";

/** Says that there is nothing here yet, and what to do about it. For successful answers only. */
export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <Box
      sx={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 1,
        px: 3,
        py: 4,
        textAlign: "center",
      }}
    >
      {icon && (
        <Box aria-hidden sx={{ display: "flex", color: "text.secondary" }}>
          {icon}
        </Box>
      )}
      <Typography variant="subtitle2" component="p">
        {title}
      </Typography>
      {children && (
        <Typography variant="body2" component="div" sx={{ color: "text.secondary" }}>
          {children}
        </Typography>
      )}
      {action}
    </Box>
  );
}
