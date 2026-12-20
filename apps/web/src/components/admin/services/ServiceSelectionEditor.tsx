"use client";
import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import MuiLink from "@mui/material/Link";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useServiceSelection, useServicesList } from "@/hooks/useServices";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { HostCommand } from "../shared/HostCommand";

/**
 * The host commands that change the selection, as `openmapx services`
 * defines them. They are fixed text with a placeholder: no service ID or
 * other server value is ever put into a command.
 */
export const HOST_SELECTION_COMMANDS = {
  enable: "openmapx services enable <service-id>",
  disable: "openmapx services disable <service-id>",
  start: "openmapx services start <service-id>",
} as const;

/**
 * The persistent service selection, read-only. The operator changes it on the
 * host; this view sends no request that changes it.
 */
export function ServiceSelectionEditor() {
  const { apiUrl } = useActivityClient();
  return <SelectionView key={apiUrl} />;
}
function SelectionView() {
  const t = useTranslations("adminServices");
  const tCommon = useTranslations("common");
  const selection = useServiceSelection();
  const services = useServicesList();
  const ids = (list: string[] | undefined) => (list?.length ? list.join(", ") : tCommon("none"));
  const requested = selection.data?.requestedIds ?? [];
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack sx={{ gap: 1.5 }}>
        <Typography component="h2" variant="subtitle1" sx={{ fontWeight: 650 }}>
          {t("serviceSelection")}
        </Typography>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("persistentRootsDetermineEnabledServices")}
        </Typography>
        {selection.data?.source === "env" && (
          <Alert severity="warning">
            {t("selectionControlledByHost", { envVar: selection.data.envVarName })}
          </Alert>
        )}
        {selection.isError && (
          <Alert
            severity="error"
            action={<Button onClick={() => void selection.refetch()}>{tCommon("retry")}</Button>}
          >
            {t("failedToLoadServiceSelection")}
          </Alert>
        )}
        {selection.data && (
          <Stack sx={{ gap: 0.5, overflowWrap: "anywhere" }}>
            <Typography variant="body2">
              {t("requestedValue", { value: ids(selection.data.requestedIds) })}
            </Typography>
            <Typography variant="body2">
              {t("effectiveValue", { value: ids(selection.data.effectiveIds) })}
            </Typography>
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("sourceValue", { value: selection.data.source })}
            </Typography>
          </Stack>
        )}
        {!!selection.data?.warnings.length && (
          <Alert severity="warning">{selection.data.warnings.join("; ")}</Alert>
        )}
        {!!selection.data?.missingIds.length && (
          <Alert severity="error">
            {t("missingServiceIds", { missingIds: selection.data.missingIds.join(", ") })}
          </Alert>
        )}
        <Stack sx={{ gap: 0.75 }}>
          <Typography variant="body2">{t("changeSelectionOnHost")}</Typography>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("hostSelectionEnable")}
          </Typography>
          <HostCommand command={HOST_SELECTION_COMMANDS.enable} />
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("hostSelectionDisable")}
          </Typography>
          <HostCommand command={HOST_SELECTION_COMMANDS.disable} />
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("hostSelectionStart")}
          </Typography>
          <HostCommand command={HOST_SELECTION_COMMANDS.start} />
          <MuiLink
            href="https://docs.openmapx.org/install/managing-services/#service-selection"
            target="_blank"
            rel="noopener"
            variant="body2"
          >
            {t("serviceSelectionGuide")}
          </MuiLink>
        </Stack>
        <Accordion disableGutters variant="outlined">
          <AccordionSummary>{t("servicesAndMembership")}</AccordionSummary>
          <AccordionDetails sx={{ p: 0 }}>
            {services.isError && <Alert severity="error">{t("serviceMembershipCouldNotBe")}</Alert>}
            <TableContainer sx={{ maxHeight: 360 }}>
              <Table size="small" stickyHeader>
                <TableHead>
                  <TableRow>
                    <TableCell>{t("service")}</TableCell>
                    <TableCell>{t("membership")}</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {(services.data?.services ?? []).map((service) => {
                    const root = requested.includes(service.id);
                    return (
                      <TableRow key={service.id}>
                        <TableCell>
                          <Button
                            component={Link}
                            href={`/admin/system/services/${encodeURIComponent(service.id)}`}
                            size="small"
                          >
                            {service.name}
                          </Button>
                          <Typography
                            variant="caption"
                            sx={{ color: "text.secondary", display: "block" }}
                          >
                            {service.id}
                          </Typography>
                        </TableCell>
                        <TableCell>
                          {root
                            ? t("root")
                            : service.enabled
                              ? t("requiredDependency")
                              : t("disabled")}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableContainer>
          </AccordionDetails>
        </Accordion>
      </Stack>
    </Paper>
  );
}
