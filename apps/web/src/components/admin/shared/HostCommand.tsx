import Box from "@mui/material/Box";
import { RADIUS } from "@/integration-api/runtime/theme";

/**
 * One fixed host command, wrapped to the panel's width. A flag such as
 * `--stop-running` or a placeholder such as `<service-id>` never breaks
 * inside itself, so a narrow screen keeps each one readable without
 * horizontal scrolling. Pass only fixed text: never build a command from a
 * server value.
 */
export function HostCommand({ command }: { command: string }) {
  return (
    <Box
      component="pre"
      sx={{
        m: 0,
        p: 1.25,
        typography: "body2",
        bgcolor: "action.hover",
        borderRadius: RADIUS.card,
        whiteSpace: "pre-wrap",
        overflowWrap: "anywhere",
      }}
    >
      <code>
        {command.split(/(--[\w-]+|<[\w-]+>)/).map((part, index) =>
          part.startsWith("--") || part.startsWith("<") ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: the split of a fixed string never reorders
            <span key={index} style={{ whiteSpace: "nowrap" }}>
              {part}
            </span>
          ) : (
            part
          ),
        )}
      </code>
    </Box>
  );
}
