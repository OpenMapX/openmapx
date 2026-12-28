"use client";

import ShareLocationIcon from "@mui/icons-material/ShareLocation";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Typography from "@mui/material/Typography";
import { useNavigationStore, useSession } from "@openmapx/core";
import type { SharedLink } from "@openmapx/core/navigation";
import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ShareLinkCreated } from "@/components/share/ShareLinkCreated";
import { BottomNotice } from "@/components/ui/BottomNotice";
import Dialog from "@/components/ui/Dialog";
import { useMobileRuntimeContext } from "@/lib/mobile/MobileRuntimeProvider";
import { useNavRecordingStore } from "@/lib/navigation/navRecordingStore";
import { useNavSimStore } from "@/lib/navigation/navSimStore";
import { endedByPage } from "@/lib/navigation/trip/ArrivalShareGuard";
import { shareArrival, stopSharingArrival } from "@/lib/navigation/trip/arrivalShare";
import { ActionRow } from "./navMenuRows";

/** Only an account shares, only a trip that really takes place, and not with an app too old for it. */
function useCanShare(): boolean {
  const { isInstalledShell, handshake } = useMobileRuntimeContext();
  const signedIn = Boolean(useSession().data?.user);
  const ground = useNavigationStore((s) => s.kind === "ground");
  const simulated = useNavSimStore((s) => s.enabled) && ground;
  const replayed = useNavRecordingStore((s) => s.replay !== null);
  const known = !isInstalledShell || handshake?.capabilities.tripSharing === true;
  return signedIn && known && !simulated && !replayed;
}

/** The share of the account that is signed in. One that somebody else made here before is about to end. */
function useOwnSharing(): SharedLink | null {
  const ownerId = useSession().data?.user?.id;
  return useNavigationStore(useShallow((s) => (s.sharing?.ownerId === ownerId ? s.sharing : null)));
}

/** The row of the navigation menu. */
export function ShareArrivalRow({ onClick }: { onClick: () => void }) {
  const t = useTranslations("navigation.shareArrival");
  const shared = useOwnSharing() !== null;
  if (!useCanShare()) return null;
  return (
    <ActionRow
      icon={<ShareLocationIcon color={shared ? "primary" : undefined} />}
      label={t(shared ? "sharing" : "title")}
      onClick={onClick}
    />
  );
}

/** The sign that the trip is shared, which is seen without the menu. */
export function ArrivalSharedSign() {
  const t = useTranslations("navigation.shareArrival");
  const shared = useOwnSharing() !== null;
  return shared && <ShareLocationIcon color="primary" titleAccess={t("sharing")} />;
}

interface ShareArrivalProps {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}

/** The dialog that shares the arrival, and the notice that others can no longer follow it. */
export function ShareArrival({ open, onOpen, onClose }: ShareArrivalProps) {
  return (
    <>
      {open && <ShareArrivalDialog onClose={onClose} />}
      <ShareLostNotice onShareAgain={onOpen} />
    </>
  );
}

function ShareArrivalDialog({ onClose }: { onClose: () => void }) {
  const t = useTranslations("navigation.shareArrival");
  const tShare = useTranslations("share");
  const tCommon = useTranslations("common");
  const { commands } = useMobileRuntimeContext();
  const ownerId = useSession().data?.user?.id;
  const tripSessionId = useNavigationStore((s) => s.tripSessionId);
  const sharing = useOwnSharing();

  const { mutate, isPending, isError, data, variables } = useMutation({
    // One after the other, also when the dialog was closed and opened again meanwhile.
    scope: { id: "trip-share" },
    // Without a connection it fails now instead of sharing the trip later.
    networkMode: "always",
    gcTime: 0,
    mutationFn: async (asked: { tripSessionId: string | null; stop: SharedLink | null }) => {
      if (!commands || !ownerId) return null;
      if (asked.stop) return stopSharingArrival(commands, asked.stop);
      await shareArrival(commands, { ...asked, ownerId });
      return null;
    },
  });
  const change = (stop: SharedLink | null) => mutate({ tripSessionId, stop });

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>{t("title")}</DialogTitle>
      <DialogContent>
        {data === "unconfirmed" && (
          <Alert severity="warning" sx={{ mb: 2 }}>
            {t("stopUnconfirmed")}
            <Button
              color="inherit"
              onClick={() => change(variables.stop)}
              sx={{ display: "block", ml: -2, mt: 0.5 }}
            >
              {tCommon("retry")}
            </Button>
          </Alert>
        )}
        <Typography variant="body2" sx={{ mb: 2 }}>
          {t("explanation")}
        </Typography>
        {sharing ? (
          <ShareLinkCreated token={sharing.token} hint={t("linkReady")} />
        ) : (
          <Button fullWidth variant="contained" disabled={isPending} onClick={() => change(null)}>
            {tShare("createLink")}
          </Button>
        )}
        {isError && (
          <Typography
            role="alert"
            variant="caption"
            sx={{ color: "error.main", display: "block", mt: 0.5 }}
          >
            {variables.stop ? t("stopFailed") : tShare("createFailed")}
          </Typography>
        )}
      </DialogContent>
      <DialogActions>
        {sharing && (
          <Button color="error" disabled={isPending} onClick={() => change(sharing)}>
            {t("stop")}
          </Button>
        )}
        <Button onClick={onClose}>{tCommon("close")}</Button>
      </DialogActions>
    </Dialog>
  );
}

function ShareLostNotice({ onShareAgain }: { onShareAgain: () => void }) {
  const t = useTranslations("navigation.shareArrival");
  const tCommon = useTranslations("common");
  const tripSessionId = useNavigationStore((s) => s.tripSessionId);
  const live = useNavigationStore((s) => s.status !== "arrived" && s.status !== "idle");
  const token = useNavigationStore((s) => s.sharing?.token ?? null);
  const outdated = useNavigationStore((s) => s.sharing?.updateRequired === true);
  const canShare = useCanShare();
  const before = useRef({ tripSessionId, token });
  const [notice, setNotice] = useState({ open: false, outdated: false });

  useEffect(() => {
    const was = before.current;
    before.current = { tripSessionId, token };
    const lost =
      token === null &&
      was.token !== null &&
      was.token !== endedByPage.token &&
      was.tripSessionId === tripSessionId;
    setNotice({ open: lost || outdated, outdated });
  }, [tripSessionId, token, outdated]);

  const close = () => setNotice({ ...notice, open: false });
  return (
    <BottomNotice persistent open={notice.open && live}>
      <Alert severity="warning" onClose={close} closeText={tCommon("close")}>
        {t(notice.outdated ? "outdated" : "lost")}
        {canShare && !notice.outdated && (
          <Button
            color="inherit"
            onClick={() => {
              close();
              onShareAgain();
            }}
            sx={{ display: "block", ml: -2, mt: 0.5 }}
          >
            {t("shareAgain")}
          </Button>
        )}
      </Alert>
    </BottomNotice>
  );
}
