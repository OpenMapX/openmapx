"use client";

import EditIcon from "@mui/icons-material/Edit";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import RateReviewIcon from "@mui/icons-material/RateReview";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Divider from "@mui/material/Divider";
import Typography from "@mui/material/Typography";
import { type Place, type Review, safeHref, useSession } from "@openmapx/core";
import { usePlaceReviews, useReviewAggregate, useReviewIdentity } from "@openmapx/mangrove-react";
import { contributorsForRecords } from "@openmapx/mobility-core/contributors";
import type { ReviewAggregate as ReviewAggregateType } from "@openmapx/provider-kit/reviews";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { AuthDialog } from "@/components/auth/AuthDialog";
import { MangroveConnectDialog } from "@/components/auth/MangroveConnectDialog";
import { MangroveSetupWizard } from "@/components/auth/MangroveSetupWizard";
import { MangroveUnlockDialog } from "@/components/auth/MangroveUnlockDialog";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { EmptyState } from "@/components/ui/EmptyState";
import { QueryState } from "@/components/ui/QueryState";
import { DeleteReviewDialog } from "./reviews/DeleteReviewDialog";
import { ReportAbuseDialog } from "./reviews/ReportAbuseDialog";
import { ReviewAggregate } from "./reviews/ReviewAggregate";
import { ReviewList, ReviewListLoading } from "./reviews/ReviewList";
import { WriteReviewDialog } from "./reviews/WriteReviewDialog";

type PendingAction =
  | { kind: "write" }
  | { kind: "edit"; review: Review }
  | { kind: "delete"; review: Review }
  | { kind: "report"; review: Review }
  | null;

interface Props {
  place: Place;
}

export function PlaceReviewsTab({ place }: Props) {
  const t = useTranslations("place");
  const [lng, lat] = place.coordinates;
  const { data: session } = useSession();
  const isSignedIn = !!session?.user?.id;
  const { canSign, publicPem, needsSetup, needsUnlock, needsConnection, isLoading } =
    useReviewIdentity();
  // `ids.osm` is only present when this place is linked to an OSM element —
  // Mangrove's metadata.osm_id is reserved for `node|way|relation/ID[/VERSION]`.
  const subject = { lat, lng, name: place.name, osmId: place.ids?.osm };

  const aggregateQuery = useReviewAggregate<ReviewAggregateType>(lat, lng, place.name, {
    osmId: place.ids?.osm,
  });
  const reviewsQuery = usePlaceReviews<Review>(lat, lng, place.name, { osmId: place.ids?.osm });

  // Mirror both rendered surfaces: the list hides its data while loading,
  // but a visible aggregate still uses rated reviews for its distribution
  // and fallback stars. Cached receipts survive registry changes and failed refreshes.
  const reviewAttributions = useMemo(() => {
    const agg = aggregateQuery.data;
    const aggregateVisible = !aggregateQuery.isLoading && agg && agg.count !== 0;
    return contributorsForRecords([
      ...(!reviewsQuery.isLoading ? (reviewsQuery.data ?? []) : []),
      ...(aggregateVisible
        ? [agg, ...(reviewsQuery.data?.filter((review) => review.stars !== undefined) ?? [])]
        : []),
    ]);
  }, [reviewsQuery.data, reviewsQuery.isLoading, aggregateQuery.data, aggregateQuery.isLoading]);

  const [writeOpen, setWriteOpen] = useState(false);
  const [editReview, setEditReview] = useState<Review | null>(null);
  const [deleteReview, setDeleteReview] = useState<Review | null>(null);
  const [reportReview, setReportReview] = useState<Review | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);

  const ownReview = reviewsQuery.data?.find((r) => publicPem && r.author.kid === publicPem) ?? null;

  const links = place.reviewLinks ?? [];

  /**
   * Attempt to run an action that needs a signed JWT. Diverts to setup or
   * unlock first when the user's Mangrove keypair is not ready. The
   * `pending` action replays once the keypair becomes available.
   */
  function gatedAction(action: PendingAction) {
    if (!action) return;
    if (isLoading) {
      setPending(action);
      return;
    }
    if (needsConnection) {
      setPending(action);
      setConnectOpen(true);
      return;
    }
    if (needsSetup) {
      setPending(action);
      setSetupOpen(true);
      return;
    }
    if (needsUnlock) {
      setPending(action);
      setUnlockOpen(true);
      return;
    }
    runAction(action);
  }

  function runAction(action: PendingAction) {
    if (!action) return;
    if (action.kind === "write") {
      setEditReview(null);
      setWriteOpen(true);
    } else if (action.kind === "edit") {
      setEditReview(action.review);
      setWriteOpen(true);
    } else if (action.kind === "delete") {
      setDeleteReview(action.review);
    } else if (action.kind === "report") {
      setReportReview(action.review);
    }
  }

  // Replay the pending action once the keypair becomes ready (post-setup/unlock).
  const identityKey = `${isLoading}:${needsConnection}:${needsSetup}:${needsUnlock}:${canSign}`;
  const [prevIdentityKey, setPrevIdentityKey] = useState(identityKey);
  if (prevIdentityKey !== identityKey) {
    setPrevIdentityKey(identityKey);
    if (pending && !isLoading && !needsConnection) {
      if (needsSetup) {
        setSetupOpen(true);
      } else if (needsUnlock) {
        setUnlockOpen(true);
      } else if (canSign) {
        const action = pending;
        setPending(null);
        runAction(action);
      }
    }
  }

  return (
    <Box sx={{ px: 2, pt: 2, pb: 2 }}>
      <MangroveConnectDialog
        open={connectOpen}
        onClose={() => {
          setConnectOpen(false);
          setPending(null);
        }}
        onLocal={() => setConnectOpen(false)}
      />
      <ReviewAggregate
        aggregate={aggregateQuery.data}
        reviews={reviewsQuery.data}
        isLoading={aggregateQuery.isLoading}
      />
      {/* Write / edit CTA — logged-out users get the same button but it
          opens the auth dialog instead of starting the gated review flow. */}
      <Box sx={{ display: "flex", justifyContent: "center", mb: 2 }}>
        <Button
          variant="tonal"
          disabled={isLoading}
          startIcon={ownReview ? <EditIcon /> : <RateReviewIcon />}
          onClick={() => {
            if (!isSignedIn) {
              setAuthOpen(true);
              return;
            }
            gatedAction(ownReview ? { kind: "edit", review: ownReview } : { kind: "write" });
          }}
        >
          {ownReview ? t("editReview") : t("writeReview")}
        </Button>
      </Box>
      {reviewsQuery.isLoading ? (
        <ReviewListLoading />
      ) : (
        <QueryState
          query={reviewsQuery}
          errorMessage={t("reviewsUnavailable")}
          isEmpty={(reviews) => !reviews.length}
          empty={<EmptyState title={t("noReviewsYet")} />}
        >
          {(reviews) => (
            <ReviewList
              reviews={reviews}
              currentUserPem={publicPem}
              onEdit={(r) => gatedAction({ kind: "edit", review: r })}
              onDelete={(r) => gatedAction({ kind: "delete", review: r })}
              onReport={(r) => gatedAction({ kind: "report", review: r })}
            />
          )}
        </QueryState>
      )}
      {links.length > 0 && (
        <>
          <Divider sx={{ mt: 2, mb: 1.5 }} />
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
              mb: 0.5,
              display: "block",
            }}
          >
            {t("findReviewsOn")}
          </Typography>
          {links.map((link) => (
            <Box
              key={link.platform}
              component="a"
              href={safeHref(link.url)}
              target="_blank"
              rel="noopener noreferrer"
              sx={{
                display: "flex",
                alignItems: "center",
                gap: 1,
                py: 1,
                mx: -2,
                px: 2,
                textDecoration: "none",
                color: "inherit",
                "&:hover": { bgcolor: "action.hover" },
              }}
            >
              <Typography variant="body2" sx={{ flex: 1 }}>
                {link.kind === "search"
                  ? t("searchReviewPlatform", { platform: link.platform })
                  : t("openReviewPlatform", { platform: link.platform })}
              </Typography>
              <OpenInNewIcon fontSize="inline" sx={{ color: "text.disabled", flexShrink: 0 }} />
            </Box>
          ))}
        </>
      )}
      {reviewAttributions.length > 0 && (
        <>
          <AttributionStrip divider attributions={reviewAttributions} variant="inline" />
        </>
      )}
      <WriteReviewDialog
        open={writeOpen}
        onClose={() => {
          setWriteOpen(false);
          setEditReview(null);
        }}
        subject={subject}
        initial={editReview}
      />
      {deleteReview && (
        <DeleteReviewDialog
          open
          onClose={() => setDeleteReview(null)}
          review={deleteReview}
          subject={subject}
        />
      )}
      {reportReview && (
        <ReportAbuseDialog open onClose={() => setReportReview(null)} review={reportReview} />
      )}
      <MangroveSetupWizard
        open={setupOpen}
        onDone={() => {
          if (pending) runAction(pending);
          setPending(null);
        }}
        onClose={() => {
          setSetupOpen(false);
          if (needsSetup) setPending(null);
        }}
      />
      <MangroveUnlockDialog
        open={unlockOpen}
        onUnlocked={() => {
          if (pending) runAction(pending);
          setPending(null);
        }}
        onClose={() => {
          setUnlockOpen(false);
          if (needsUnlock) setPending(null);
        }}
      />
      <AuthDialog open={authOpen} onClose={() => setAuthOpen(false)} />
    </Box>
  );
}
