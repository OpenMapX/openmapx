"use client";

import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import TableCell from "@mui/material/TableCell";
import TableRow from "@mui/material/TableRow";
import {
  checkConditionsRelease,
  getConditionsRollback,
  importConditionsRelease,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import type {
  ConditionsDecision,
  ConditionsIntake,
  ConditionsStatus,
} from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useConditionsAction } from "@/lib/admin/conditionsAdmin";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { InventoryTable } from "../shared/InventoryTable";
import { useConditionsActions } from "./ConditionsActions";
import { asRequest } from "./conditionsDecision";

/** The host's route takes no more. A larger bundle is imported on the host. */
const MAX_BUNDLE_BYTES = 128 * 1024 * 1024;

function Intake({ intake }: { intake: ConditionsIntake }) {
  const t = useTranslations("adminConditions");
  const newest = intake.offered[0];
  return (
    <Alert
      severity={
        intake.stagingFailure || intake.unsupported
          ? "warning"
          : intake.release
            ? "success"
            : "info"
      }
    >
      <AlertTitle>
        {intake.stagingFailure
          ? t("importers.stageFailed", { failure: intake.stagingFailure })
          : intake.unsupported
            ? t("importers.unsupported")
            : intake.release
              ? t("importers.received", { sequence: String(intake.release.sequence) })
              : t("importers.nothingNew", { sequence: String(newest?.sequence ?? "—") })}
      </AlertTitle>
      {intake.decision && (
        <div>{t("importers.inForce", { revision: String(intake.decision.revision) })}</div>
      )}
      {intake.unsupported && <span lang="en">{intake.unsupported}</span>}
      {intake.withdrawn.length > 0 && (
        <div>
          {t("importers.withdrew", {
            releases: intake.withdrawn.map((digest) => digest.slice(0, 12)).join(", "),
          })}
        </div>
      )}
      {intake.blocked.length > 0 && (
        <div>{t("importers.stopped", { feeds: intake.blocked.join(", ") })}</div>
      )}
    </Alert>
  );
}

/** The importer release that is installed, and the ones it can be exchanged for. */
export function ImportersTab({ status }: { status: ConditionsStatus }) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const { review, act } = useConditionsActions();
  const back = useConditionsAction();
  const [intake, setIntake] = useState<ConditionsIntake | null>(null);
  const [tooLarge, setTooLarge] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const { release, staged, image, previous, trust } = status;
  const pinned = release?.pinned === true;
  const publisherOf = (known: { origin?: string; publisher?: string }) =>
    known.publisher ?? (known.origin === "image" ? t("release.thisImage") : "—");

  const downgrade = staged && release && staged.sequence < release.sequence;
  const received = (answer: ConditionsIntake, success: string) => {
    setIntake(answer);
    return answer.stagingFailure
      ? t("importers.stageFailed", { failure: answer.stagingFailure })
      : success;
  };
  const recovered = ({ action, revision, result }: ConditionsDecision) => {
    if (action === "intake" && result.intake)
      return received(result.intake, t("importers.checked"));
    const message = t("importers.withdrawalFound", { revision: String(revision ?? "—") });
    return result.intake ? received(result.intake, message) : message;
  };
  const upload = (file: File | undefined) => {
    setTooLarge(false);
    if (!file) return;
    if (file.size > MAX_BUNDLE_BYTES) {
      setTooLarge(true);
      return;
    }
    act({
      title: t("importers.upload"),
      message: t("importers.uploadNote", { file: file.name, size: format.bytes(file.size) }),
      confirmLabel: t("importers.upload"),
      run: async (admin, given) => {
        return received(
          unwrapAdminResponse(await importConditionsRelease(file, given, admin.write)),
          t("importers.uploaded"),
        );
      },
      found: recovered,
    });
  };
  const goBack = async () => {
    const answer = await back.ask(async () =>
      asRequest(unwrapAdminResponse(await getConditionsRollback(back.admin.write)), t),
    );
    if (answer) review(t("importers.back"), answer);
  };
  const rows = [
    ["installed", release, null],
    [
      "staged",
      staged,
      staged && staged.digest !== release?.digest ? (
        <Button
          key="staged"
          size="small"
          variant="contained"
          onClick={() =>
            review(
              t(downgrade ? "importers.downgrade" : "importers.install", {
                sequence: String(staged.sequence),
              }),
              {
                change: {
                  release: {
                    digest: staged.digest,
                    ...(downgrade ? { downgrade: true as const } : {}),
                  },
                },
              },
            )
          }
        >
          {t(downgrade ? "importers.reviewDowngrade" : "importers.reviewInstall")}
        </Button>
      ) : null,
    ],
    [
      "image",
      image,
      image && image.digest !== release?.digest ? (
        <Button
          key="image"
          size="small"
          onClick={() =>
            review(t("importers.install", { sequence: String(image.sequence) }), {
              change: {
                release: {
                  digest: image.digest,
                  ...(release && image.sequence < release.sequence
                    ? { downgrade: true as const }
                    : {}),
                },
              },
            })
          }
        >
          {t("importers.reviewInstall")}
        </Button>
      ) : null,
    ],
    [
      "previous",
      previous,
      previous ? (
        <Button key="previous" size="small" disabled={back.pending} onClick={() => void goBack()}>
          {t("importers.reviewBack")}
        </Button>
      ) : null,
    ],
  ] as const;
  return (
    <Stack sx={{ gap: 2 }}>
      <Box role="status" sx={{ "&:empty": { mb: -2 } }}>
        {intake && <Intake intake={intake} />}
      </Box>
      {back.error && <Alert severity="error">{back.error}</Alert>}
      {tooLarge && (
        <Alert severity="error">
          {t("importers.tooLarge", { size: format.bytes(MAX_BUNDLE_BYTES) })}
        </Alert>
      )}
      {trust && !trust.current && (
        <Alert severity="warning">
          {t("status.trustExpired", { date: format.dateTime(trust.currentUntil) })}
        </Alert>
      )}
      <AdminTableSurface
        title={t("importers.title")}
        description={t("importers.about")}
        toolbar={
          <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap" }}>
            <Button
              size="small"
              variant="outlined"
              onClick={() =>
                act({
                  title: t("importers.check"),
                  message: t("importers.checkNote"),
                  confirmLabel: t("importers.check"),
                  run: async (admin, given) => {
                    return received(
                      unwrapAdminResponse(await checkConditionsRelease(given, admin.write)),
                      t("importers.checked"),
                    );
                  },
                  found: recovered,
                })
              }
            >
              {t("importers.check")}
            </Button>
            <Button size="small" variant="outlined" onClick={() => input.current?.click()}>
              {t("importers.upload")}
            </Button>
            <input
              ref={input}
              hidden
              type="file"
              accept=".bundle"
              aria-label={t("importers.upload")}
              onChange={(event) => {
                upload(event.target.files?.[0]);
                event.target.value = "";
              }}
            />
          </Stack>
        }
      >
        <InventoryTable
          label={t("importers.title")}
          columns={[
            t("importers.which"),
            t("importers.number"),
            t("importers.publisher"),
            t("importers.digest"),
            t("waiting.next"),
          ]}
        >
          {rows.map(([kind, known, action]) => (
            <TableRow key={kind} role="row">
              <TableCell role="cell">{t("importers.kind", { kind })}</TableCell>
              <TableCell role="cell" data-label={t("importers.number")}>
                <span>{known ? known.sequence : t("none")}</span>
              </TableCell>
              <TableCell role="cell" data-label={t("importers.publisher")}>
                <span>{known ? publisherOf(known) : "—"}</span>
              </TableCell>
              <TableCell role="cell" data-label={t("importers.digest")}>
                <span>{known ? known.digest.slice(0, 12) : "—"}</span>
              </TableCell>
              <TableCell role="cell" align="right">
                {action}
              </TableCell>
            </TableRow>
          ))}
        </InventoryTable>
      </AdminTableSurface>
      <Alert
        severity="info"
        action={
          <Button
            color="inherit"
            size="small"
            disabled={!release}
            onClick={() =>
              review(t(pinned ? "importers.unpin" : "importers.pin"), {
                change: { release: { pinned: !pinned } },
              })
            }
          >
            {t(pinned ? "importers.unpin" : "importers.pin")}
          </Button>
        }
      >
        {t(pinned ? "importers.pinned" : "importers.followsImages")}
      </Alert>
    </Stack>
  );
}
