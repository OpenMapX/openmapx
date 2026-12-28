"use client";
import Box from "@mui/material/Box";
import type { SxProps, Theme } from "@mui/material/styles";
import { mergeAttributionDetails } from "@openmapx/core/attribution";
import {
  type ReactNode,
  type RefObject,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { DetailChromeContext } from "@/components/panels/sheet/mobileSheetShared";
import { useMatchingMapCredits } from "@/lib/visibleMapCredits";
import { AttributionDetails } from "./AttributionDetails";
import { AttributionRow } from "./AttributionRow";
import {
  AttributionGroupContext,
  type AttributionGroupContribution,
  type AttributionGroupPlacement,
} from "./attributionGroupContext";
import { type NoticeScope, projectSharedCredits } from "./sharedNotices";

interface AttributionGroupStore {
  members: Map<string, string>;
  refCounts: Map<string, number>;
  mutationSeq: number;
  notify: (() => void) | null;
  register: (id: string, snapshot: string | null) => void;
}

function createAttributionGroupStore(): AttributionGroupStore {
  const store: AttributionGroupStore = {
    members: new Map(),
    refCounts: new Map(),
    mutationSeq: 0,
    notify: null,
    register(id, snapshot) {
      const prev = store.members.get(id);
      if ((prev ?? null) === snapshot) return;
      let uniqueChanged = false;
      if (prev !== undefined) {
        const nextCount = (store.refCounts.get(prev) ?? 1) - 1;
        if (nextCount <= 0) {
          store.refCounts.delete(prev);
          uniqueChanged = true;
        } else {
          store.refCounts.set(prev, nextCount);
        }
      }
      if (snapshot) {
        store.members.set(id, snapshot);
        const prevCount = store.refCounts.get(snapshot) ?? 0;
        if (prevCount === 0) uniqueChanged = true;
        store.refCounts.set(snapshot, prevCount + 1);
      } else {
        store.members.delete(id);
      }
      if (uniqueChanged) {
        store.mutationSeq += 1;
        store.notify?.();
      }
    },
  };
  return store;
}

/** Leaf subscriber so unique-credit updates re-render only the footer, never traversing group children. */
function AttributionDetailsFooter({
  store,
  owner,
  shareNotices,
  placement,
  label,
  footerSx,
}: {
  store: AttributionGroupStore;
  owner: RefObject<HTMLDivElement | null>;
  shareNotices?: NoticeScope;
  placement?: AttributionGroupPlacement;
  label?: string;
  footerSx?: SxProps<Theme>;
}) {
  const outlet = useContext(DetailChromeContext)?.listCreditsOutlet;
  const pendingFlushRef = useRef(false);
  const [version, setVersion] = useState(() => store.mutationSeq);
  const versionRef = useRef(version);
  versionRef.current = version;

  useLayoutEffect(() => {
    const flush = () => {
      if (pendingFlushRef.current) return;
      pendingFlushRef.current = true;
      setVersion(() => {
        pendingFlushRef.current = false;
        return store.mutationSeq;
      });
    };
    store.notify = flush;
    if (store.mutationSeq !== versionRef.current) flush();
    return () => {
      if (store.notify === flush) store.notify = null;
      pendingFlushRef.current = false;
    };
  }, [store]);

  const { entries, logos, sharedNotices, mapEligible } = useMemo(() => {
    void version;
    const values = Array.from(
      store.refCounts.keys(),
      (snapshot) => JSON.parse(snapshot) as AttributionGroupContribution,
    );
    return {
      entries: mergeAttributionDetails(values.flatMap((value) => value.entries)),
      logos: values.flatMap((value) => value.logos),
      sharedNotices: [...new Set(values.flatMap((value) => value.sharedNotices ?? []))],
      mapEligible: values.every((value) => value.mapEligible),
    };
  }, [store, version]);

  const map = useMatchingMapCredits(sharedNotices.length > 0);
  const { notices, covered } = useMemo(
    () => projectSharedCredits(sharedNotices, entries, mapEligible, map),
    [sharedNotices, entries, mapEligible, map],
  );

  if (!entries.length && !logos.length) return null;

  const compact = shareNotices === "journey" && notices.length > 0;
  return (
    <AttributionDetails
      iconOnly={compact}
      entries={entries}
      logos={logos}
      fallbackFocusTarget={owner}
      renderTrigger={(trigger, open) => {
        if (covered && !open) return null;
        const row = (
          <AttributionRow
            inset
            notices={notices}
            label={label}
            action={trigger}
            sx={[
              compact && { flexWrap: "nowrap", px: 1, columnGap: 0.5, textWrap: "balance" },
              notices.length > 0 && {
                position: "sticky",
                bottom: 0,
                zIndex: 1,
                bgcolor: "background.paper",
                borderTop: 1,
                borderColor: "divider",
              },
              ...(Array.isArray(footerSx) ? footerSx : footerSx ? [footerSx] : []),
            ]}
          />
        );
        // The sheet's own scrollport can extend below the screen until
        // fully expanded. Only a visible notice needs the pinned slot.
        return placement === "footer" && notices.length && outlet ? createPortal(row, outlet) : row;
      }}
    />
  );
}

/** Share one disclosure. Opt into a reviewed scope to also share eligible visible notices. */
export function AttributionDetailsGroup({
  children,
  placement,
  shareNotices,
  label,
  footerSx,
  active = true,
}: {
  children: ReactNode;
  placement?: AttributionGroupPlacement;
  shareNotices?: NoticeScope;
  active?: boolean;
  label?: string;
  footerSx?: SxProps<Theme>;
}) {
  const storeRef = useRef<AttributionGroupStore | null>(null);
  if (!storeRef.current) storeRef.current = createAttributionGroupStore();
  const store = storeRef.current;
  const owner = useRef<HTMLDivElement>(null);
  // Keep context identity stable so row updates do not broadcast re-renders to siblings.
  const context = useMemo(
    () => ({ register: store.register, shareNotices }),
    [store, shareNotices],
  );
  return (
    <Box ref={owner} sx={{ display: "contents" }}>
      <AttributionGroupContext.Provider value={active ? context : null}>
        {children}
      </AttributionGroupContext.Provider>
      {active && (
        <AttributionDetailsFooter
          store={store}
          owner={owner}
          shareNotices={shareNotices}
          placement={placement}
          label={label}
          footerSx={footerSx}
        />
      )}
    </Box>
  );
}
