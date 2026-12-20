"use client";

import { isSystemSavedList, type SavedList } from "@openmapx/core";
import { type Dispatch, type SetStateAction, useEffect, useState } from "react";
import type { ImportList, ParsedImport } from "@/lib/savedPlacesImport/types";

export interface ReviewList extends ImportList {
  id: string;
  included: boolean;
  target: string;
  includeApproximate: boolean;
}

export type ImportPhase = "parsing" | "locating" | "review" | "importing" | "done";

/**
 * Parses uploaded files and resolves coordinates asynchronously, keeping
 * phase, progress, errors, skipped lists, and editable review lists in sync
 * with abort support on unmount.
 */
export function usePrepareImportPlaces({
  files,
  savedLists,
  targetListId,
  lang,
  droppedPinLabel,
  tagsLabel,
  setPhase,
  setProgress,
}: {
  files: readonly File[];
  savedLists: readonly SavedList[] | undefined;
  targetListId: string | undefined;
  lang: string;
  droppedPinLabel: string;
  tagsLabel: string;
  setPhase: Dispatch<SetStateAction<ImportPhase>>;
  setProgress: Dispatch<SetStateAction<{ done: number; total: number }>>;
}) {
  const [lists, setLists] = useState<ReviewList[]>([]);
  const [errors, setErrors] = useState<ParsedImport["errors"]>([]);
  const [skippedLists, setSkippedLists] = useState<string[]>([]);
  // Capture the initial target catalogue; refetches while importing must not restart parsing.
  const [initialLists] = useState(() => savedLists || []);

  useEffect(() => {
    const controller = new AbortController();
    const onProgress = (done: number, total: number) => {
      if (!controller.signal.aborted) setProgress({ done, total });
    };
    async function prepare() {
      try {
        const { parseImportFiles } = await import("@/lib/savedPlacesImport");
        controller.signal.throwIfAborted();
        const parsed = await parseImportFiles(files, {
          signal: controller.signal,
          onProgress,
          droppedPin: droppedPinLabel,
          tagsLabel,
        });
        controller.signal.throwIfAborted();
        setErrors(parsed.errors);
        setSkippedLists(parsed.skippedLists);
        setPhase("locating");
        const { resolveImportPlaces } = await import("@/lib/savedPlacesImport/resolve");
        controller.signal.throwIfAborted();
        const resolved = await resolveImportPlaces(parsed.lists, {
          lang,
          signal: controller.signal,
          onProgress,
        });
        controller.signal.throwIfAborted();
        setLists(
          resolved.map((list) => ({
            ...list,
            id: crypto.randomUUID(),
            included: true,
            includeApproximate: false,
            target:
              targetListId ||
              initialLists.find(
                (existing) => isSystemSavedList(existing.name) && existing.name === list.systemList,
              )?.id ||
              "",
          })),
        );
        setPhase("review");
      } catch {
        if (controller.signal.aborted) return;
        setErrors([{ file: files.map((file) => file.name).join(", "), code: "malformed" }]);
        setPhase("review");
      }
    }
    void prepare();
    return () => controller.abort();
  }, [files, initialLists, lang, droppedPinLabel, tagsLabel, targetListId, setPhase, setProgress]);

  return { lists, setLists, errors, skippedLists };
}
