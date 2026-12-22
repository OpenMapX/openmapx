"use client";

import CloseIcon from "@mui/icons-material/Close";
import PhotoCameraOutlinedIcon from "@mui/icons-material/PhotoCameraOutlined";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogContentText from "@mui/material/DialogContentText";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import Rating from "@mui/material/Rating";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { CALLER_SHOWS_ERRORS, type Review, safeHref } from "@openmapx/core";
import {
  EXPERIENCE_CONTEXT_GEO,
  fingerprintPem,
  type GeoExperienceContext,
} from "@openmapx/mangrove-client";
import {
  type SubmitReviewInput,
  useMangroveCurrentUser,
  useReviewIdentity,
  useSubmitReview,
  useUploadReviewImage,
} from "@openmapx/mangrove-react";
import { useTranslations } from "next-intl";
import { type ReactNode, useRef, useState } from "react";
import { MangroveConnectDialog } from "@/components/auth/MangroveConnectDialog";
import { MangroveSetupWizard } from "@/components/auth/MangroveSetupWizard";
import { MangroveUnlockDialog } from "@/components/auth/MangroveUnlockDialog";
import Dialog from "@/components/ui/Dialog";
import {
  mobileFullScreenDialogPaperSx,
  useFullScreenOnMobile,
} from "@/integration-api/runtime/useFullScreenOnMobile";
import { saveReviewDraft } from "./reviewDraft";
import { proxiedThumbnailUrl, type ReviewThumbnail } from "./reviewThumbnail";
import { useWriteReviewDialogEffects } from "./useWriteReviewDialogEffects";

type Experience = GeoExperienceContext;

interface Props {
  open: boolean;
  onClose: () => void;
  subject: { lat: number; lng: number; name: string; osmId?: string };
  /** Pre-filled values when editing an existing review. */
  initial?: Review | null;
}

const EXPERIENCES: readonly Experience[] = EXPERIENCE_CONTEXT_GEO;

const EXPERIENCE_I18N_KEY: Record<Experience, string> = {
  business: "experienceBusiness",
  family: "experienceFamily",
  "couple/date": "experienceCoupleDate",
  sightseeing: "experienceSightseeing",
  friends: "experienceFriends",
};
const LICENSES = ["CC-BY-4.0", "CC-BY-SA-4.0"] as const;
const LICENSE_URLS: Record<(typeof LICENSES)[number], string> = {
  "CC-BY-4.0": "https://creativecommons.org/licenses/by/4.0/",
  "CC-BY-SA-4.0": "https://creativecommons.org/licenses/by-sa/4.0/",
};
const MANGROVE_HOME_URL = "https://mangrove.reviews/";
const MANGROVE_TERMS_URL = "https://mangrove.reviews/terms";
const MANGROVE_PRIVACY_URL = "https://mangrove.reviews/terms#2-privacy-policy";
const MAX_OPINION = 1000;
const MAX_PHOTOS = 5;

const linkSx = {
  color: "primary.main",
  textDecoration: "underline",
  "&:hover": { textDecoration: "underline" },
};

function ReviewConsent({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <FormControlLabel
      control={
        <Checkbox size="small" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      }
      sx={{
        alignItems: "flex-start",
        m: 0,
        gap: 1,
        "& .MuiCheckbox-root": { p: 0, mt: "1px" },
      }}
      label={
        <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
          {children}
          <Box component="span" sx={{ color: "error.main", ml: 0.5 }} aria-hidden="true">
            *
          </Box>
        </Typography>
      }
    />
  );
}

function consentLink(href: string) {
  return (chunks: ReactNode) => (
    <Box component="a" href={safeHref(href)} target="_blank" rel="noopener noreferrer" sx={linkSx}>
      {chunks}
    </Box>
  );
}

export function WriteReviewDialog({ open, onClose, subject, initial }: Props) {
  const t = useTranslations("place");
  const tc = useTranslations("common");
  const fullScreen = useFullScreenOnMobile();
  const {
    mode,
    canSign,
    publicPem,
    needsConnection,
    needsSetup,
    needsUnlock,
    isLoading: keypairLoading,
  } = useReviewIdentity();
  const user = useMangroveCurrentUser();
  const nickname = user?.nickname?.trim().slice(0, 50);
  const fingerprint = publicPem ? fingerprintPem(publicPem) : null;
  const publishingAsName = nickname || (fingerprint ? `User ${fingerprint}` : null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [localOpen, setLocalOpen] = useState(false);
  const ta = useTranslations("account");
  const draftKey = JSON.stringify([user?.id, user?.authorityId, subject, initial?.id]);
  const submit = useSubmitReview(CALLER_SHOWS_ERRORS);
  const upload = useUploadReviewImage(CALLER_SHOWS_ERRORS);

  const [stars, setStars] = useState<number | null>(initial?.stars ?? null);
  const [opinion, setOpinion] = useState(initial?.opinion ?? "");
  const [images, setImages] = useState<ReviewThumbnail[]>(initial?.images ?? []);
  const [experience, setExperience] = useState<Experience | null>(
    (initial?.metadata?.experienceContext as Experience | undefined) ?? null,
  );
  const [isAffiliated, setIsAffiliated] = useState(!!initial?.metadata?.isAffiliated);
  const [license, setLicense] = useState<"CC-BY-4.0" | "CC-BY-SA-4.0">(
    initial?.metadata?.license ?? "CC-BY-4.0",
  );
  // Consents must be re-confirmed per submission — every signed JWT is a
  // fresh publishing action that gets broadcast to Mangrove under the chosen
  // license. We never carry consent forward, even when editing.
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [acceptedPrivacy, setAcceptedPrivacy] = useState(false);
  const [acceptedPublication, setAcceptedPublication] = useState<string | null>(null);
  const [selectedPhotos, setSelectedPhotos] = useState<File[]>([]);

  // Keep the draft and consents scoped to this dialog and session.
  const lastResetRef = useRef<string | null>(null);
  const resetKey = open ? draftKey : "closed";
  if (lastResetRef.current !== resetKey) {
    lastResetRef.current = resetKey;
    setSelectedPhotos([]);
    setAcceptedTerms(false);
    setAcceptedPrivacy(false);
    setAcceptedPublication(null);
    if (!open) {
      setStars(null);
      setOpinion("");
      setImages([]);
      setExperience(null);
      setIsAffiliated(false);
      setLicense("CC-BY-4.0");
    } else {
      setStars(initial?.stars ?? null);
      setOpinion(initial?.opinion ?? "");
      setImages(initial?.images ?? []);
      setExperience((initial?.metadata?.experienceContext as Experience | undefined) ?? null);
      setIsAffiliated(!!initial?.metadata?.isAffiliated);
      setLicense(initial?.metadata?.license ?? "CC-BY-4.0");
    }
  }

  useWriteReviewDialogEffects({
    open,
    draftKey,
    onRestoreDraft: (draft) => {
      setStars(draft.stars);
      setOpinion(draft.opinion);
      setImages(draft.images);
      setExperience(draft.experience as Experience | null);
      setIsAffiliated(draft.isAffiliated);
      setLicense(draft.license);
    },
    resetSubmit: submit.reset,
    resetUpload: upload.reset,
  });

  function saveBeforeReconnect() {
    saveReviewDraft(window.sessionStorage, draftKey, {
      stars,
      opinion,
      images,
      experience,
      isAffiliated,
      license,
    });
  }

  function uploadSelectedPhotos() {
    // Per-call callbacks detach when this dialog closes. Don't append a late
    // photo to a different draft or start the next upload after dismissal.
    function uploadNext(index: number) {
      const file = selectedPhotos[index];
      if (!file) return;
      upload.mutate(file, {
        onSuccess: ({ src, previewSrc }) => {
          setImages((prev) => [...prev, { src, previewSrc }]);
          uploadNext(index + 1);
        },
      });
    }
    setSelectedPhotos([]);
    uploadNext(0);
  }

  function removeImage(src: string) {
    setImages((prev) => prev.filter((i) => i.src !== src));
  }

  const review: SubmitReviewInput = {
    subject,
    nickname,
    stars: stars ?? undefined,
    opinion: opinion.trim() || undefined,
    // Older drafts and edited reviews can have filenames in their labels.
    images: images.length ? images.map(({ src }) => ({ src })) : undefined,
    experience: experience ?? undefined,
    isAffiliated: isAffiliated || undefined,
    license,
    action: initial ? "edit" : undefined,
    editTargetId: initial?.id,
  };
  // Consent applies only to the displayed identity, content and license.
  const publication = JSON.stringify([mode, publicPem, review]);
  const charsLeft = MAX_OPINION - opinion.length;
  const hasContent = stars !== null || opinion.trim().length > 0;
  const canSubmit =
    canSign &&
    hasContent &&
    acceptedTerms &&
    acceptedPrivacy &&
    acceptedPublication === publication;
  const isBusy = submit.isPending || upload.isPending || keypairLoading;

  function handleSubmit() {
    if (!canSubmit || isBusy || selectedPhotos.length) return;
    submit.mutate(review, { onSuccess: onClose });
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      maxWidth="sm"
      fullScreen={fullScreen}
      slotProps={{ paper: { sx: mobileFullScreenDialogPaperSx } }}
      aria-labelledby="write-review-title"
    >
      <DialogTitle
        id="write-review-title"
        sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", pr: 1 }}
      >
        {/* The place leads, as the thing being reviewed; where the review goes
            reads underneath it. */}
        <Box component="span" sx={{ minWidth: 0 }}>
          <Box
            component="span"
            sx={{ display: "block", fontSize: 22, fontWeight: 500, lineHeight: 1.3 }}
          >
            {subject.name}
          </Box>
          <Box
            component="span"
            sx={{ display: "block", fontSize: 14, fontWeight: 400, color: "text.secondary" }}
          >
            {t.rich(initial ? "editReviewOn" : "writeReviewOn", {
              m: (chunks) => (
                <Box
                  component="a"
                  href={MANGROVE_HOME_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  sx={linkSx}
                >
                  {chunks}
                </Box>
              ),
            })}
          </Box>
        </Box>
        <IconButton onClick={onClose} aria-label="Close" size="small">
          <CloseIcon />
        </IconButton>
      </DialogTitle>
      <MangroveConnectDialog
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
        onLocal={() => setConnectOpen(false)}
        beforeLogin={saveBeforeReconnect}
      />
      <MangroveSetupWizard open={localOpen && needsSetup} onClose={() => setLocalOpen(false)} />
      <MangroveUnlockDialog open={localOpen && needsUnlock} onClose={() => setLocalOpen(false)} />
      <DialogContent dividers>
        {(needsSetup || needsUnlock) && (
          <Alert
            severity="info"
            sx={{ mb: 2 }}
            action={
              <Button color="inherit" onClick={() => setLocalOpen(true)}>
                {ta(needsSetup ? "mangroveSetupStart" : "mangroveUnlockCta")}
              </Button>
            }
          >
            {ta(needsSetup ? "mangroveSetupPrompt" : "mangroveUnlockIntro")}
          </Alert>
        )}
        {needsConnection && (
          <Alert
            severity="info"
            sx={{ mb: 2 }}
            action={
              <Button color="inherit" onClick={() => setConnectOpen(true)}>
                {ta("mangroveReconnect")}
              </Button>
            }
          >
            {ta("mangroveConnectionExpired")}
          </Alert>
        )}
        {publishingAsName && fingerprint && (
          <Typography variant="body2" sx={{ mb: 2, overflowWrap: "anywhere" }}>
            {t.rich("publishingAs", {
              name: publishingAsName,
              b: (chunks) => <Box component="strong">{chunks}</Box>,
            })}
          </Typography>
        )}

        {/* The rating is the review's first answer: large, centred stars. */}
        <Box
          role="group"
          aria-label={t("yourRating")}
          sx={{ display: "flex", justifyContent: "center", mb: 2 }}
        >
          <Rating
            value={stars}
            precision={1}
            onChange={(_, v) => setStars(v)}
            sx={{
              fontSize: 44,
              gap: 1,
              "& .MuiRating-iconFilled": { color: "#FBBC04" },
            }}
          />
        </Box>

        <TextField
          label={t("reviewPlaceholder")}
          value={opinion}
          onChange={(e) => setOpinion(e.target.value.slice(0, MAX_OPINION))}
          multiline
          rows={5}
          fullWidth
          helperText={t("reviewCharsLeft", { n: charsLeft })}
          slotProps={{ formHelperText: { sx: { textAlign: "right" } } }}
          sx={{ mb: 2 }}
        />

        <Box sx={{ mb: 2 }}>
          <Typography variant="body2">{t("addPhotos")}</Typography>
          <Typography variant="body2" sx={{ color: "text.secondary", mb: 1 }}>
            {t("reviewPhotoNotice")}
          </Typography>
          <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1 }}>
            {images.map((img) => {
              const previewSrc = proxiedThumbnailUrl(img);
              return (
                <Box
                  key={img.src}
                  sx={{
                    position: "relative",
                    width: 72,
                    height: 72,
                    borderRadius: 1,
                    ...(previewSrc ? { backgroundImage: `url("${previewSrc}")` } : {}),
                    backgroundSize: "cover",
                    backgroundPosition: "center",
                  }}
                >
                  <IconButton
                    size="small"
                    aria-label={t("removeReviewPhoto")}
                    onClick={() => removeImage(img.src)}
                    sx={{
                      position: "absolute",
                      top: -6,
                      right: -6,
                      bgcolor: "background.paper",
                      boxShadow: 1,
                      p: 0.25,
                      // `action.selected` is translucent and would let the
                      // image thumbnail behind show through. Use the opaque
                      // theme-aware chip hover.
                      "&:hover": { bgcolor: "var(--omx-chip-hover)" },
                    }}
                  >
                    <CloseIcon sx={{ fontSize: 14 }} />
                  </IconButton>
                </Box>
              );
            })}
            {images.length < MAX_PHOTOS && (
              <Button
                component="label"
                aria-label={t("addPhotos")}
                variant="outlined"
                color="inherit"
                disabled={upload.isPending || submit.isPending}
                sx={{
                  width: 72,
                  height: 72,
                  minWidth: 72,
                  p: 0,
                  borderStyle: "dashed",
                }}
              >
                {upload.isPending ? <CircularProgress size={20} /> : <PhotoCameraOutlinedIcon />}
                <input
                  hidden
                  type="file"
                  accept="image/*"
                  multiple
                  disabled={upload.isPending || submit.isPending}
                  onChange={(e) => {
                    setSelectedPhotos(
                      Array.from(e.target.files ?? []).slice(0, MAX_PHOTOS - images.length),
                    );
                    e.target.value = "";
                  }}
                />
              </Button>
            )}
          </Stack>
          <Dialog
            open={selectedPhotos.length > 0}
            onClose={() => setSelectedPhotos([])}
            aria-labelledby="upload-review-photos-title"
            aria-describedby="upload-review-photos-description"
            fullWidth
            maxWidth="xs"
          >
            <DialogTitle id="upload-review-photos-title">
              {t("reviewPhotoConfirm", { count: selectedPhotos.length })}
            </DialogTitle>
            <DialogContent>
              <DialogContentText id="upload-review-photos-description">
                {t("reviewPhotoNotice")}
              </DialogContentText>
            </DialogContent>
            <DialogActions>
              <Button color="inherit" onClick={() => setSelectedPhotos([])}>
                {tc("cancel")}
              </Button>
              <Button variant="contained" onClick={uploadSelectedPhotos}>
                {t("uploadReviewPhotos")}
              </Button>
            </DialogActions>
          </Dialog>
          {upload.isError && (
            <Alert severity="error" sx={{ mt: 1 }}>
              {upload.error.message}
            </Alert>
          )}
        </Box>

        <Box sx={{ mb: 2 }}>
          <Typography variant="body2" sx={{ mb: 1 }}>
            {t("experience")}
          </Typography>
          <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1 }}>
            {EXPERIENCES.map((e) => (
              <Chip
                key={e}
                label={t(EXPERIENCE_I18N_KEY[e])}
                onClick={() => setExperience(experience === e ? null : e)}
                variant={experience === e ? "filled" : "outlined"}
                color={experience === e ? "primary" : "default"}
                size="small"
              />
            ))}
          </Stack>
        </Box>

        <Box sx={{ mb: 1.5 }}>
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
              display: "block",
              mb: 0.5,
            }}
          >
            {t("contentLicense")}
          </Typography>
          <Stack direction="row" spacing={1}>
            {LICENSES.map((l) => (
              <Chip
                key={l}
                label={l}
                size="small"
                onClick={() => setLicense(l)}
                variant={license === l ? "filled" : "outlined"}
                color={license === l ? "primary" : "default"}
              />
            ))}
          </Stack>
        </Box>

        <Stack spacing={0.5} sx={{ mt: 1 }}>
          <FormControlLabel
            control={
              <Checkbox
                size="small"
                checked={isAffiliated}
                onChange={(e) => setIsAffiliated(e.target.checked)}
              />
            }
            sx={{
              alignItems: "flex-start",
              m: 0,
              gap: 1,
              "& .MuiCheckbox-root": { p: 0, mt: "1px" },
            }}
            label={
              <Typography
                variant="body2"
                sx={{
                  color: "text.secondary",
                }}
              >
                {t.rich("affiliationNotice", {
                  placeName: subject.name,
                  i: (chunks) => <em>{chunks}</em>,
                })}
              </Typography>
            }
          />
          <ReviewConsent checked={acceptedTerms} onChange={setAcceptedTerms}>
            {t.rich("termsAgreement", { terms: consentLink(MANGROVE_TERMS_URL) })}
          </ReviewConsent>
          <ReviewConsent checked={acceptedPrivacy} onChange={setAcceptedPrivacy}>
            {t.rich("privacyAgreement", { privacy: consentLink(MANGROVE_PRIVACY_URL) })}
          </ReviewConsent>
          {publishingAsName && fingerprint && (
            <ReviewConsent
              checked={acceptedPublication === publication}
              onChange={(checked) => setAcceptedPublication(checked ? publication : null)}
            >
              {t.rich("publicationAgreement", {
                name: publishingAsName,
                b: (chunks) => <strong>{chunks}</strong>,
                placeName: subject.name,
                license: consentLink(LICENSE_URLS[license]),
                licenseId: license,
              })}
            </ReviewConsent>
          )}
        </Stack>

        {submit.isError && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {submit.error instanceof Error ? submit.error.message : "Submit failed"}
          </Alert>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, py: 1.5 }}>
        {/* Full screen, the title's close button is the way out and the
            submit spans the bottom edge. */}
        {!fullScreen && (
          <Button onClick={onClose} color="inherit">
            {tc("cancel")}
          </Button>
        )}
        <Button
          onClick={handleSubmit}
          variant="contained"
          fullWidth={fullScreen}
          size={fullScreen ? "large" : "medium"}
          disabled={!canSubmit || isBusy}
          startIcon={isBusy ? <CircularProgress size={16} /> : null}
        >
          {t("submitReview")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
