"use client";

import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import LinearProgress from "@mui/material/LinearProgress";
import MenuItem from "@mui/material/MenuItem";
import { useTheme } from "@mui/material/styles";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import {
  CALLER_SHOWS_ERRORS,
  type ImportPlacesInput,
  isApiClientError,
  isSystemSavedList,
  MAX_SAVED_NAME_LENGTH,
  useImportPlaces,
  useSavedLists,
  useSavedPlacesStore,
} from "@openmapx/core";
import { MAX_SAVED_IMPORT_BYTES, MAX_SAVED_IMPORT_PLACES } from "@openmapx/core/saved-lists";
import {
  SAVED_PLACE_FIELDS,
  savedPlaceContributors,
} from "@openmapx/core/saved-place-contributors";
import { contributorsForRecords } from "@openmapx/mobility-core/contributors";
import { useLocale, useTranslations } from "next-intl";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import Dialog from "@/components/ui/Dialog";
import { RADIUS } from "@/integration-api/runtime/theme";
import type { ImportPlace } from "@/lib/savedPlacesImport/types";
import { waitForRetry } from "@/lib/savedPlacesImport/waitForRetry";
import { type SavedWriteError, savedWriteError } from "@/lib/savedWriteError";
import {
  type ImportPhase,
  type ReviewList,
  usePrepareImportPlaces,
} from "./usePrepareImportPlaces";

interface ImportOutcome {
  id: string;
  name: string;
  listId?: string;
  imported: number;
  skippedDuplicates: number;
  failed: boolean;
  /** Set when the server refused the list for an account limit. */
  limit?: Extract<SavedWriteError, { key: "listLimitReached" | "placeLimitReached" }>;
}
/** Throttled chunks wait for Retry-After and resume; past this many waits the list fails. */
const IMPORT_THROTTLE_RETRIES = 10;
const IMPORT_LIMIT_MESSAGES = {
  listLimitReached: "importListLimit",
  placeLimitReached: "importPlaceLimit",
} as const;
const ready = (place: ImportPlace) => place.status === "exact" || place.status === "located";
function payloadPlaces(list: ReviewList): ImportPlacesInput["places"] {
  return list.places
    .filter((place) => ready(place) || (list.includeApproximate && place.status === "approximate"))
    .flatMap((place) =>
      place.lat !== undefined && place.lng !== undefined
        ? [
            {
              name: place.name,
              lat: place.lat,
              lng: place.lng,
              ...(place.address ? { address: place.address } : {}),
              ...(place.note ? { note: place.note } : {}),
              ...(place.placeId ? { placeId: place.placeId } : {}),
              ...(place.fieldContributors === undefined
                ? {}
                : { fieldContributors: place.fieldContributors }),
            },
          ]
        : [],
    );
}

function nextImportChunk(
  target: ImportPlacesInput["target"],
  places: ImportPlacesInput["places"],
  offset: number,
) {
  // Match the SDK's JSON body, including UTF-8, escaping and separators. The
  // first target can be a list name and later ones use the created list ID.
  const encoder = new TextEncoder();
  const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  let remaining = MAX_SAVED_IMPORT_BYTES - bytes({ target, places: [] });
  const chunk: ImportPlacesInput["places"] = [];
  for (const place of places.slice(offset, offset + MAX_SAVED_IMPORT_PLACES)) {
    remaining -= bytes(place) + (chunk.length ? 1 : 0);
    if (remaining < 0) break;
    chunk.push(place);
  }
  if (!chunk.length) throw new Error("A place exceeds the import request limit");
  return chunk;
}

export function ImportPlacesDialog({
  files,
  targetListId,
  onClose,
}: {
  files: readonly File[];
  targetListId?: string;
  onClose: () => void;
}) {
  const t = useTranslations("saved");
  const common = useTranslations("common");
  const lang = useLocale();
  const theme = useTheme();
  const fullScreen = useMediaQuery(theme.breakpoints.down("sm"));
  const { data: savedLists } = useSavedLists();
  const mutation = useImportPlaces(CALLER_SHOWS_ERRORS);
  const selectList = useSavedPlacesStore((state) => state.selectList);
  const [phase, setPhase] = useState<ImportPhase>("parsing");
  const [progress, setProgress] = useState({ done: 0, total: files.length });
  const [outcomes, setOutcomes] = useState<ImportOutcome[]>([]);
  const { lists, setLists, errors, skippedLists } = usePrepareImportPlaces({
    files,
    savedLists,
    targetListId,
    lang,
    droppedPinLabel: t("importDroppedPin"),
    tagsLabel: t("importTags"),
    setPhase,
    setProgress,
  });
  const attributions = useMemo(
    () =>
      contributorsForRecords(
        lists
          .filter((list) => list.included)
          .flatMap((list) =>
            payloadPlaces(list).map((place) => ({
              contributors: savedPlaceContributors(
                place.fieldContributors,
                SAVED_PLACE_FIELDS.filter((field) => field !== "address" || Boolean(place.address)),
              ),
            })),
          ),
      ),
    [lists],
  );
  const update = (index: number, patch: Partial<ReviewList>) =>
    setLists((previous) => previous.map((list, i) => (i === index ? { ...list, ...patch } : list)));
  const eligible = lists.filter((list) => list.included && payloadPlaces(list).length > 0);
  const invalidName = eligible.some(
    (list) =>
      !list.target &&
      (!list.name.trim() ||
        list.name.trim().startsWith("$") ||
        list.name.length > MAX_SAVED_NAME_LENGTH),
  );
  const displayName = (name: string) => (isSystemSavedList(name) ? t(name.slice(1)) : name);
  // SessionAuthorityBoundary unmounts this dialog on every authority change.
  const activeImport = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => activeImport.current?.abort(), []);
  async function importChunk(
    send: typeof mutation.mutateAsync,
    input: ImportPlacesInput,
    signal: AbortSignal,
  ) {
    for (let attempt = 0; ; attempt++) {
      try {
        signal.throwIfAborted();
        return await send({ ...input, signal });
      } catch (error) {
        if (!isApiClientError(error) || error.status !== 429 || attempt >= IMPORT_THROTTLE_RETRIES)
          throw error;
        await waitForRetry(Math.max(1, error.retryAfterSeconds ?? 5), signal);
      }
    }
  }
  async function runImport(send: typeof mutation.mutateAsync) {
    activeImport.current?.abort();
    activeImport.current = new AbortController();
    const { signal } = activeImport.current;
    setPhase("importing");
    const total = eligible.reduce((count, list) => count + payloadPlaces(list).length, 0);
    setProgress({ done: 0, total });
    let done = 0;
    const results: ImportOutcome[] = [];
    let placeLimit: ImportOutcome["limit"];
    for (const list of eligible) {
      const places = payloadPlaces(list);
      const outcome: ImportOutcome = {
        id: list.id,
        name: list.name,
        imported: 0,
        skippedDuplicates: 0,
        failed: false,
      };
      if (placeLimit) {
        // The account is full; sending more lists would only be refused again.
        results.push({ ...outcome, failed: true, limit: placeLimit });
        continue;
      }
      let target: ImportPlacesInput["target"] = list.target
        ? { listId: list.target }
        : { name: list.name.trim() };
      try {
        let offset = 0;
        while (offset < places.length) {
          const chunk = nextImportChunk(target, places, offset);
          const response = await importChunk(send, { target, places: chunk }, signal);
          if (signal.aborted) return;
          target = { listId: response.listId };
          outcome.listId = response.listId;
          outcome.name = response.name;
          outcome.imported += response.imported;
          outcome.skippedDuplicates += response.skippedDuplicates;
          offset += chunk.length;
          done += chunk.length;
          setProgress({ done, total });
        }
      } catch (error) {
        if (signal.aborted) return;
        outcome.failed = true;
        const reason = savedWriteError(error);
        if (reason.key === "listLimitReached") outcome.limit = reason;
        if (reason.key === "placeLimitReached") outcome.limit = placeLimit = reason;
      }
      results.push(outcome);
    }
    setOutcomes(results);
    setPhase("done");
  }
  const working = phase === "parsing" || phase === "locating" || phase === "importing";
  const finish = () => {
    const first = outcomes.find((outcome) => outcome.listId)?.listId;
    if (first) selectList(first);
    onClose();
  };
  return (
    <Dialog
      open
      onClose={phase === "done" ? finish : onClose}
      busy={phase === "importing"}
      fullScreen={fullScreen}
      fullWidth
      maxWidth="sm"
      aria-labelledby="import-places-title"
    >
      <DialogTitle id="import-places-title">{t("importPlaces")}</DialogTitle>
      <DialogContent dividers>
        {working && (
          <Box role="status" aria-live="polite" sx={{ py: 3 }}>
            <Typography sx={{ mb: 2 }}>
              {t(
                phase === "parsing"
                  ? "importParsing"
                  : phase === "locating"
                    ? "importLocating"
                    : "importSaving",
                progress,
              )}
            </Typography>
            <LinearProgress
              variant={progress.total ? "determinate" : "indeterminate"}
              value={progress.total ? (100 * progress.done) / progress.total : undefined}
              aria-hidden
            />
          </Box>
        )}
        {phase === "review" &&
          errors.map((error) => (
            <Alert
              key={`${error.file}-${error.code}`}
              severity="warning"
              sx={{ mb: 2, overflowWrap: "anywhere" }}
            >
              {error.file}: {t(`importError_${error.code}`)}
            </Alert>
          ))}
        {phase === "review" && (
          <>
            {skippedLists.length > 0 && (
              <Typography
                variant="body2"
                sx={{ color: "text.secondary", mb: 2, overflowWrap: "anywhere" }}
              >
                {t("importSkippedLists", {
                  count: skippedLists.length,
                  names: skippedLists.join(", "),
                })}
              </Typography>
            )}
            <Typography variant="body2" sx={{ color: "text.secondary", mb: 2 }}>
              {t("importLookupInfo")}
            </Typography>
            {lists.map((list, index) => {
              const readyCount = list.places.filter(ready).length;
              const approximate = list.places.filter(
                (place) => place.status === "approximate",
              ).length;
              const missing = list.places.filter(
                (place) => place.status === "unresolved" || place.status === "needsLookup",
              );
              return (
                <Box
                  key={list.id}
                  sx={{ border: 1, borderColor: "divider", borderRadius: RADIUS.card, p: 2, mb: 2 }}
                >
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={list.included}
                        onChange={(_, checked) => update(index, { included: checked })}
                      />
                    }
                    label={list.source}
                    sx={{ "& .MuiFormControlLabel-label": { overflowWrap: "anywhere" } }}
                  />
                  <Box sx={{ display: "grid", gap: 2, mt: 1 }}>
                    <TextField
                      label={t("importListName")}
                      value={list.name}
                      disabled={!list.included}
                      onChange={(event) => update(index, { name: event.target.value })}
                      slotProps={{ htmlInput: { maxLength: MAX_SAVED_NAME_LENGTH } }}
                      error={
                        !list.target && (!list.name.trim() || list.name.trim().startsWith("$"))
                      }
                    />
                    <TextField
                      select
                      label={t("importTarget")}
                      slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
                      value={list.target}
                      disabled={!list.included}
                      onChange={(event) => update(index, { target: event.target.value })}
                    >
                      <MenuItem value="">{t("importNewList")}</MenuItem>
                      {(savedLists || []).map((existing) => (
                        <MenuItem key={existing.id} value={existing.id}>
                          {displayName(existing.name)}
                        </MenuItem>
                      ))}
                    </TextField>
                    <Typography variant="body2">
                      {t("importReady", { count: readyCount })}
                    </Typography>
                    {list.skippedRows !== undefined && (
                      <Typography variant="body2" sx={{ color: "text.secondary" }}>
                        {t("importSkippedRows", { count: list.skippedRows })}
                      </Typography>
                    )}
                    {approximate > 0 && (
                      <Box>
                        <FormControlLabel
                          control={
                            <Checkbox
                              checked={list.includeApproximate}
                              disabled={!list.included}
                              onChange={(_, checked) =>
                                update(index, { includeApproximate: checked })
                              }
                            />
                          }
                          label={t("importApproximate", { count: approximate })}
                        />
                        <Typography variant="body2" sx={{ color: "text.secondary" }}>
                          {t("importApproximateInfo")}
                        </Typography>
                      </Box>
                    )}
                    {missing.length > 0 && (
                      <Accordion disableGutters elevation={0}>
                        <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                          {t("importNotFound", { count: missing.length })}
                        </AccordionSummary>
                        <AccordionDetails>
                          <Box component="ul" sx={{ m: 0, pl: 2, listStyleType: "disc" }}>
                            {[...new Set(missing.map((place) => place.name))].map((name) => (
                              <li key={name}>{name}</li>
                            ))}
                          </Box>
                        </AccordionDetails>
                      </Accordion>
                    )}
                  </Box>
                </Box>
              );
            })}
            {attributions.length > 0 && (
              <AttributionStrip attributions={attributions} variant="plain" />
            )}
          </>
        )}
        {phase === "done" &&
          outcomes.map((outcome) => (
            <Box key={outcome.id} sx={{ mb: 2 }}>
              <Typography sx={{ fontWeight: 500 }}>{displayName(outcome.name)}</Typography>
              <Typography>
                {t("importResult", {
                  count: outcome.imported,
                  duplicates: outcome.skippedDuplicates,
                })}
              </Typography>
              {outcome.failed && (
                <Alert severity="error">
                  {outcome.limit
                    ? t(IMPORT_LIMIT_MESSAGES[outcome.limit.key], outcome.limit.values)
                    : t("importFailed")}
                </Alert>
              )}
            </Box>
          ))}
      </DialogContent>
      <DialogActions>
        {phase === "done" ? (
          <Button onClick={finish} variant="contained">
            {common("done")}
          </Button>
        ) : (
          <>
            <Button onClick={onClose} disabled={phase === "importing"}>
              {common("cancel")}
            </Button>
            {phase === "review" && (
              <Button
                onClick={() => void mutation.runBatches(runImport)}
                variant="contained"
                disabled={!eligible.length || invalidName}
              >
                {t("import")}
              </Button>
            )}
          </>
        )}
      </DialogActions>
    </Dialog>
  );
}
