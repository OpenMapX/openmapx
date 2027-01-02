"use client";

import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import TableCell from "@mui/material/TableCell";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import type { ConditionsDecision } from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useConditionsAdmin, useConditionsError } from "@/lib/admin/conditionsAdmin";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { ErrorState } from "../shared/ErrorState";
import { IDENTIFIER, InventoryTable } from "../shared/InventoryTable";
import { useClientPagination } from "../shared/tableHooks";
import { CostReasons } from "./ConditionsCosts";
import { decisionBlockers } from "./conditionsDecision";
import { Details, ServiceDetails } from "./ServiceDetails";

const OUTCOME_COLOR = { committed: "success", restricted: "warning", refused: "error" } as const;
/** It is in force without a revision of its own, such as an export. */
const NO_REVISION = "none";
const PAGE = 50;
/** The most the service lists. */
const ALL = 200;
const none: ConditionsDecision[] = [];

/** Who decided what, why, and what came of it, on this page and on the host. */
export function DecisionsTab() {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const errorText = useConditionsError();
  const { queries } = useConditionsAdmin();
  const [limit, setLimit] = useState(PAGE);
  const query = useQuery({
    ...queries.decisions(limit),
    placeholderData: (previous) => previous,
  });
  const { paged, paginationProps } = useClientPagination(query.data ?? none);
  const who = ({ actor, actorName }: ConditionsDecision) => {
    if (actorName) return actorName;
    const [origin = "", ...rest] = actor.split(":");
    return t("decisions.actor", { origin, name: rest.join(":") || actor });
  };
  return (
    <Stack sx={{ gap: 2 }}>
      {query.isError && (
        <ErrorState message={errorText(query.error)} onRetry={() => void query.refetch()} />
      )}
      {query.isPending && <Skeleton variant="rounded" height={240} />}
      {query.data && (
        <AdminTableSurface
          title={t("decisions.title")}
          description={t("decisions.about")}
          toolbar={
            limit < ALL && query.data.length === limit ? (
              <Button size="small" onClick={() => setLimit(ALL)}>
                {t("decisions.more")}
              </Button>
            ) : undefined
          }
          pagination={<AdminTablePagination {...paginationProps} />}
        >
          <InventoryTable
            label={t("decisions.title")}
            columns={[
              t("decisions.when"),
              t("decisions.who"),
              t("decisions.what"),
              t("decisions.why"),
              t("decisions.outcome"),
            ]}
          >
            {paged.map((decision) => (
              <TableRow key={decision.id} role="row">
                <TableCell role="cell" sx={IDENTIFIER}>
                  {format.dateTime(decision.at)}
                </TableCell>
                <TableCell role="cell" data-label={t("decisions.who")}>
                  <span>{who(decision)}</span>
                </TableCell>
                <TableCell role="cell" data-label={t("decisions.what")}>
                  <Stack sx={{ gap: 0.5 }}>
                    {t("decisions.action", { action: decision.action.replaceAll("-", "_") })}
                    {!!decision.result.uncertainCost?.length && (
                      <div>
                        <strong>{t("decisions.acceptedCosts")}</strong>
                        <Details summary={t("serviceWords")}>
                          <CostReasons reasons={decision.result.uncertainCost} />
                        </Details>
                      </div>
                    )}
                    {decision.result.credentialHosts && (
                      <div>
                        <strong>{t("decisions.acceptedHosts")}</strong>
                        {Object.entries(decision.result.credentialHosts).map(([account, hosts]) => (
                          <div key={account}>
                            {t("review.sent", { account, hosts: hosts.join(", ") })}
                          </div>
                        ))}
                      </div>
                    )}
                  </Stack>
                </TableCell>
                <TableCell role="cell" data-label={t("decisions.why")}>
                  <span>{decision.reason || "—"}</span>
                </TableCell>
                <TableCell role="cell" data-label={t("decisions.outcome")} align="right">
                  <Stack sx={{ gap: 0.5, alignItems: { md: "flex-end" } }}>
                    <Chip
                      size="small"
                      color={OUTCOME_COLOR[decision.outcome]}
                      label={t("decisions.came", {
                        outcome: decision.outcome,
                        revision: String(decision.revision ?? NO_REVISION),
                      })}
                    />
                    {decisionBlockers(decision).map(({ code, feed, message }) => (
                      <Typography key={`${code}:${feed ?? ""}`} variant="caption" component="div">
                        {feed && `${feed}: `}
                        {t("blocker", { code })}
                        <ServiceDetails message={message} />
                      </Typography>
                    ))}
                  </Stack>
                </TableCell>
              </TableRow>
            ))}
          </InventoryTable>
        </AdminTableSurface>
      )}
    </Stack>
  );
}
