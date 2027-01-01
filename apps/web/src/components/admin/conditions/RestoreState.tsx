import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Link from "@mui/material/Link";
import Stack from "@mui/material/Stack";
import type { ConditionsStatus } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { HostCommand } from "../shared/HostCommand";

const GUIDE = "https://docs.openmapx.org/guides/openconditions/#on-the-host";
const INSTANCE = "docker exec <ingest-container> node dist/instance.js";
/** It reads the recovery key inside the container. The guide shows how key and copy get in and out. */
const EXPORT = `${INSTANCE} setup export --out /tmp/setup --recovery-key /tmp/recovery-key --reason "<why>"`;
const RESUME = `${INSTANCE} setup resume --previous-stopped --restrictions-current --reason "<why>"`;

/** The host names the container of every service after it. */
const CONTAINER_PREFIX = "openmapx-";

type Recovery = NonNullable<ConditionsStatus["recovery"]>;

function List({ children }: { children: ReactNode }) {
  return (
    <Box component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc" }}>
      {children}
    </Box>
  );
}

/** A fixed command, and beside it the name that goes into it: no command is built from an answer. */
function OnTheHost({ command, serviceId }: { command: string; serviceId: string }) {
  const t = useTranslations("adminConditions");
  return (
    <>
      <HostCommand command={command} />
      <div>{t("host.container", { container: `${CONTAINER_PREFIX}${serviceId}` })}</div>
      <GuideLink />
    </>
  );
}

function GuideLink() {
  const t = useTranslations("adminConditions");
  return (
    <Link href={GUIDE} target="_blank" rel="noopener noreferrer" color="inherit" variant="body2">
      {t("host.guide")}
    </Link>
  );
}

/** Says that there is no export to restore these decisions from, or only an earlier one. */
export function SetupExport({
  setup,
  serviceId,
}: {
  setup: ConditionsStatus["setup"];
  serviceId: string;
}) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  if (setup?.current) return null;
  return (
    <Alert severity="warning">
      <AlertTitle>{t(setup ? "setup.outdated" : "setup.missing")}</AlertTitle>
      <Stack sx={{ gap: 1, alignItems: "flex-start" }}>
        <div>
          {setup
            ? t("setup.outdatedWhy", {
                date: format.dateTime(setup.exportedAt),
                revision: String(setup.revision),
              })
            : t("setup.missingWhy")}
        </div>
        <OnTheHost command={EXPORT} serviceId={serviceId} />
      </Stack>
    </Alert>
  );
}

/** How far a restored instance is, what it waits for and what it cannot get back. */
export function RecoveryState({ recovery, serviceId }: { recovery: Recovery; serviceId: string }) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const { state, origin, holds, needs, products, lost } = recovery;
  const again = needs
    ? [
        ...needs.logins.map((account) => t("recovery.login", { account })),
        ...needs.credentials.map((name) => t("recovery.credential", { name })),
        ...needs.settings.map(({ name, was }) => t("recovery.setting", { name, value: was })),
        ...(needs.peers.length > 0 ? [t("recovery.peers", { peers: needs.peers.join(", ") })] : []),
        ...(needs.issuerKeys > 0 ? [t("recovery.issuerKeys", { count: needs.issuerKeys })] : []),
      ]
    : [];
  return (
    <Alert severity={state === "complete" ? "success" : "warning"}>
      <AlertTitle>{t("recovery.state", { state })}</AlertTitle>
      <Stack sx={{ gap: 1 }}>
        <div>
          {t("recovery.from", {
            origin,
            exported: format.dateTime(recovery.exportedAt),
            revision: String(recovery.exportedRevision),
            restored: format.dateTime(recovery.restoredAt),
          })}
        </div>
        {state === "held" && <div>{t("recovery.held")}</div>}
        {holds.length > 0 && (
          <div>
            {t("recovery.holds")}
            <List>
              {holds.map((hold) => (
                <li key={hold}>{t("recovery.hold", { hold })}</li>
              ))}
            </List>
          </div>
        )}
        {state === "held" && (
          <Stack sx={{ gap: 1, alignItems: "flex-start" }}>
            <div>{t("recovery.resume")}</div>
            <OnTheHost command={RESUME} serviceId={serviceId} />
          </Stack>
        )}
        {again.length > 0 && (
          <div>
            {t("recovery.needs")}
            <List>
              {again.map((need) => (
                <li key={need}>{need}</li>
              ))}
            </List>
          </div>
        )}
        {products.length > 0 && (
          <div>
            {t("recovery.products")}
            <List>
              {products.map(({ product, state: how, current, rebuilding, waiting }) => (
                <li key={product}>
                  <span lang="en">{product}</span>
                  {": "}
                  {t("recovery.product", {
                    state: how,
                    current: current.length,
                    rebuilding: rebuilding.length,
                    waiting: waiting.length,
                  })}
                  {waiting.length > 0 && (
                    <List>
                      {waiting.map(({ id, why }) => (
                        <li key={id}>
                          {`${id}: `}
                          <span lang="en">{why}</span>
                        </li>
                      ))}
                    </List>
                  )}
                </li>
              ))}
            </List>
          </div>
        )}
        {lost.length > 0 && (
          <div>
            {t("recovery.lost")}
            <List>
              {lost.map(({ what, until }) => (
                <li key={what}>
                  <span lang="en">{what}</span>
                  {until ? ` (${t("recovery.until", { date: format.dateTime(until) })})` : ""}
                </li>
              ))}
            </List>
          </div>
        )}
      </Stack>
    </Alert>
  );
}
