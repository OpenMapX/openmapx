import DevicesIcon from "@mui/icons-material/Devices";
import LogoutIcon from "@mui/icons-material/Logout";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Typography from "@mui/material/Typography";
import {
  useAccountSessions,
  useEndAccountSession,
  useEndOtherAccountSessions,
} from "@openmapx/core";
import type { AccountSession } from "@openmapx/core/account-sessions-sdk";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { QueryState } from "@/components/ui/QueryState";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import type { SetAccountMessage } from "./shared";

/** What the open question would sign out: one device, or all but this one. */
type Asked = { id: string; device: string } | "others";

export function SignedInDevicesSection({ setMessage }: { setMessage: SetAccountMessage }) {
  const t = useTranslations("account.signedInDevices");
  const tAccount = useTranslations("account");
  const dates = useDateTimeFormat();
  const query = useAccountSessions();
  const endOne = useEndAccountSession();
  const endOthers = useEndOtherAccountSessions();
  const [asked, setAsked] = useState<Asked | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const deviceName = ({ browser, system }: AccountSession) =>
    browser && system
      ? t("browserOnSystem", { browser, system })
      : (browser ?? system ?? t("unknownDevice"));

  const confirm = (confirmed: Asked) => {
    const onError = () => setAsked(null);
    const onSuccess = () => {
      // The button that opened the question is gone with the device, and the
      // heading can take the focus only once the question no longer holds it.
      flushSync(() => setAsked(null));
      headingRef.current?.focus();
      setMessage({
        type: "success",
        text:
          confirmed === "others"
            ? t("othersSignedOut")
            : t("deviceSignedOut", { device: confirmed.device }),
      });
    };
    setMessage(null);
    if (confirmed === "others") endOthers.mutate(undefined, { onSuccess, onError });
    else endOne.mutate(confirmed.id, { onSuccess, onError });
  };

  return (
    <>
      {asked && (
        <ConfirmDialog
          open
          title={
            asked === "others"
              ? t("signOutOthersTitle")
              : t("signOutDeviceTitle", { device: asked.device })
          }
          message={t("signOutWarning")}
          confirmLabel={tAccount("signOut")}
          confirmColor="error"
          loading={endOne.isPending || endOthers.isPending}
          onCancel={() => setAsked(null)}
          onConfirm={() => confirm(asked)}
        />
      )}
      <Typography
        ref={headingRef}
        tabIndex={-1}
        variant="subtitle2"
        sx={{ fontWeight: 600, mb: 1.5, outlineOffset: 4 }}
      >
        {t("title")}
      </Typography>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 1 }}>
        {t("appHint")}
      </Typography>
      <QueryState query={query} errorMessage={t("loadFailed")}>
        {(sessions) => {
          const others = sessions.some((session) => !session.current);
          // An administrator who impersonates the person may look, not sign out.
          const impersonating = sessions.some(
            (session) => session.current && session.openedByAdministrator,
          );
          return (
            <>
              <List dense disablePadding>
                {sessions.map((session) => {
                  const device = deviceName(session);
                  const since = dates.dateTime(session.createdAt);
                  return (
                    <ListItem key={session.id}>
                      <ListItemIcon sx={{ minWidth: 36 }}>
                        <DevicesIcon fontSize="small" />
                      </ListItemIcon>
                      <ListItemText
                        primary={
                          <Box
                            component="span"
                            sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}
                          >
                            {device}
                            {session.current && (
                              <Chip component="span" size="small" label={t("thisDevice")} />
                            )}
                            {session.openedByAdministrator && (
                              <Chip
                                component="span"
                                size="small"
                                color="warning"
                                label={t("openedByAdministrator")}
                              />
                            )}
                          </Box>
                        }
                        secondary={t("signedIn", { since, until: dates.date(session.expiresAt) })}
                      />
                      {!session.current && !impersonating && (
                        <Button
                          size="small"
                          color="error"
                          aria-label={t("signOutDevice", { device, since })}
                          onClick={() => setAsked({ id: session.id, device })}
                          sx={{ ml: 1, flexShrink: 0 }}
                        >
                          {tAccount("signOut")}
                        </Button>
                      )}
                    </ListItem>
                  );
                })}
              </List>
              {(impersonating || !others) && (
                <Typography variant="body2" sx={{ color: "text.secondary", mt: 1 }}>
                  {impersonating ? t("impersonating") : t("onlyThisDevice")}
                </Typography>
              )}
              {others && !impersonating && (
                <Button
                  size="small"
                  color="error"
                  startIcon={<LogoutIcon />}
                  onClick={() => setAsked("others")}
                  sx={{ mt: 1 }}
                >
                  {t("signOutOthers")}
                </Button>
              )}
            </>
          );
        }}
      </QueryState>
    </>
  );
}
