"use client";
import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import MuiLink from "@mui/material/Link";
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
  const effective = selection.data?.effectiveIds ?? [];
  const dependencies = effective.filter((id) => !requested.includes(id));
  const excluded = requested.filter((id) => !effective.includes(id));
  const differences =
    selection.data && !selection.isError && !services.isError
      ? services.data?.services
          .filter((service) => effective.includes(service.id) !== service.enabled)
          .map((service) => service.id)
      : [];

  return (
    <Box component="section" sx={{ overflowWrap: "anywhere" }}>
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
        {!!selection.data?.warnings.length && (
          <Alert severity="warning">{selection.data.warnings.join("; ")}</Alert>
        )}
        {!!selection.data?.missingIds.length && (
          <Alert severity="error">
            {t("missingServiceIds", { missingIds: selection.data.missingIds.join(", ") })}
          </Alert>
        )}
        {excluded.length > 0 && (
          <Alert severity="warning">{t("excludedValue", { value: ids(excluded) })}</Alert>
        )}
        {!!differences?.length && (
          <Alert severity="warning">{t("selectionDifference", { value: ids(differences) })}</Alert>
        )}
        {selection.data && (
          <Stack sx={{ gap: 0.5, overflowWrap: "anywhere" }}>
            <Typography variant="body2">
              {t("requestedValue", { value: ids(selection.data.requestedIds) })}
            </Typography>
            <Typography variant="body2">
              {t("dependenciesValue", { value: ids(dependencies) })}
            </Typography>
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("sourceValue", { value: selection.data.source })}
            </Typography>
          </Stack>
        )}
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
                            : !selection.data
                              ? t("failedToLoadServiceSelection")
                              : effective.includes(service.id)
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
        <Stack sx={{ gap: 0.75 }}>
          <Typography variant="body2">{t("changeSelectionOnHost")}</Typography>
          {(
            [
              ["enable", "hostSelectionEnable", "enableImpact"],
              ["disable", "hostSelectionDisable", "disableImpact"],
              ["start", "hostSelectionStart", "startImpact"],
            ] as const
          ).map(([action, label, impact]) => (
            <Box key={action} component="details">
              <Typography
                variant="subtitle2"
                component="summary"
                sx={{ cursor: "pointer", py: 0.75 }}
              >
                {t(label)}
              </Typography>
              <Typography variant="body2" color="textSecondary" sx={{ mb: 1 }}>
                {t(impact)}
              </Typography>
              <HostCommand command={HOST_SELECTION_COMMANDS[action]} />
            </Box>
          ))}
          <MuiLink
            href="https://docs.openmapx.org/install/managing-services/#service-selection"
            target="_blank"
            rel="noopener"
            variant="body2"
          >
            {t("serviceSelectionGuide")}
          </MuiLink>
        </Stack>
      </Stack>
    </Box>
  );
}
