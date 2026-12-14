"use client";
import CloseIcon from "@mui/icons-material/Close";
import SearchIcon from "@mui/icons-material/Search";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import IconButton from "@mui/material/IconButton";
import List from "@mui/material/List";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemText from "@mui/material/ListItemText";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  getAdminSettings,
  listAdminIntegrations,
  listAdminOperations,
  listAdminServices,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useAdminDraftAuthority } from "@/lib/admin/AdminDraftProvider";
import type { AdminNavigationAccess } from "@/lib/admin/adminNavigation";
import {
  adminSearchCopy,
  buildAdminSearchEntries,
  searchAdminEntries,
} from "@/lib/admin/adminSearch";
import { useAdminTranslations } from "@/lib/admin/adminTranslator";
import { BACKUP_RETENTION_HREF, focusBackupRetention } from "@/lib/admin/backupRetentionLink";
import { useSettingText } from "@/lib/admin/useSettingText";
import { useActivityClient } from "./activity/activityQueries";

export function AdminSearch({
  role,
  selfHosted,
  actorId,
}: AdminNavigationAccess & { actorId: string }) {
  const { apiUrl, client } = useActivityClient();
  const authority = useAdminDraftAuthority();
  const fullAdmin =
    role === "admin" &&
    (!authority.present ||
      (authority.owner?.role === "admin" &&
        authority.owner.actorId === actorId &&
        authority.owner.apiUrl === apiUrl));
  const t = useAdminTranslations("adminNavigation");
  const ts = useAdminTranslations("adminShared");
  const common = useAdminTranslations("common");
  const settingText = useSettingText();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const focusAgeOnExit = useRef(false);
  const enabled = open && fullAdmin;
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        fullAdmin &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        // Keep the focus trap and dismissal history of an open drawer or confirmation intact.
        if (!open && document.querySelector('[aria-modal="true"]')) return;
        setQuery("");
        setSelected(0);
        setOpen((value) => !value);
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [fullAdmin, open]);
  const scope = JSON.stringify([apiUrl, actorId, role, authority.generation]);
  const lastScope = useRef(scope);
  useEffect(() => {
    if (lastScope.current === scope) return;
    lastScope.current = scope;
    setOpen(false);
    setQuery("");
    setSelected(0);
  }, [scope]);
  const metadata = useQuery({
    queryKey: ["admin", "search", apiUrl, actorId, role, selfHosted, authority.generation],
    enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const results = await Promise.allSettled([
        getAdminSettings({ client, signal })
          .then(unwrapAdminResponse)
          .then((data) =>
            data.groups.flatMap((group) =>
              group.settings.map(({ key, group: groupId, subgroup, label, description }) => ({
                key,
                group: groupId,
                subgroup,
                label,
                description,
              })),
            ),
          ),
        selfHosted === false
          ? Promise.resolve([])
          : listAdminServices({ client, signal })
              .then(unwrapAdminResponse)
              .then((data) => data.services.map(({ id, name }) => ({ id, name }))),
        listAdminIntegrations({ client, signal })
          .then(unwrapAdminResponse)
          .then((data) => data.map(({ id, name }) => ({ id, name }))),
        selfHosted === false
          ? Promise.resolve([])
          : listAdminOperations({ client, signal })
              .then(unwrapAdminResponse)
              .then((data) =>
                data.operations.map(({ id, title, description, fields }) => ({
                  id,
                  title,
                  description,
                  fields: fields.map(({ label }) => ({ label })),
                })),
              ),
      ]);
      const [settings, services, integrations, operations] = results;
      return {
        settings: settings.status === "fulfilled" ? settings.value : [],
        services: services.status === "fulfilled" ? services.value : [],
        integrations: integrations.status === "fulfilled" ? integrations.value : [],
        operations: operations.status === "fulfilled" ? operations.value : [],
        partial: results.some((result) => result.status === "rejected"),
      };
    },
  });
  const entries = useMemo(
    () =>
      buildAdminSearchEntries(
        { role, selfHosted },
        adminSearchCopy(t, ts),
        metadata.data && {
          ...metadata.data,
          settings: metadata.data.settings.map((setting) => ({
            ...setting,
            ...settingText(setting),
          })),
        },
      ),
    [role, selfHosted, metadata.data, t, ts, settingText],
  );
  const results = searchAdminEntries(entries, query);
  useEffect(() => {
    if (open)
      document.getElementById(`admin-search-${selected}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, selected]);
  const choose = (index: number) => {
    const entry = results[index];
    if (!entry) return;
    setOpen(false);
    // Same-page pushes don't emit hashchange. Hand focus over after the dialog closes.
    focusAgeOnExit.current = entry.href === BACKUP_RETENTION_HREF;
    if (focusAgeOnExit.current) router.push(entry.href, { scroll: false });
    else router.push(entry.href);
  };
  if (!fullAdmin) return null;
  return (
    <>
      <Button
        startIcon={<SearchIcon />}
        size="small"
        aria-label={t("search")}
        onClick={() => {
          setQuery("");
          setSelected(0);
          setOpen(true);
        }}
        aria-keyshortcuts="Control+k Meta+k"
        sx={{
          minWidth: { xs: 40, lg: 260 },
          minHeight: 40,
          px: { xs: 1, lg: 1.5 },
          color: "text.secondary",
          bgcolor: { md: "background.default" },
          border: { md: 1 },
          borderColor: { md: "divider" },
          gap: 1,
          "& .MuiButton-startIcon": { m: 0 },
        }}
      >
        <Typography component="span" variant="body2" sx={{ display: { xs: "none", lg: "inline" } }}>
          {t("search")}
        </Typography>
        <Typography
          component="kbd"
          variant="caption"
          sx={{
            display: { xs: "none", lg: "block" },
            ml: "auto",
            border: 1,
            borderColor: "divider",
            borderRadius: 0.5,
            px: 0.75,
            bgcolor: "background.paper",
          }}
        >
          {t("searchShortcut")}
        </Typography>
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        fullWidth
        maxWidth="sm"
        slotProps={{
          transition: {
            onEnter: () => {
              focusAgeOnExit.current = false;
            },
            onEntered: () => input.current?.focus(),
            onExited: () => {
              if (focusAgeOnExit.current) focusBackupRetention();
            },
          },
        }}
      >
        <DialogTitle
          sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1 }}
        >
          {t("search")}
          <IconButton aria-label={common("close")} onClick={() => setOpen(false)}>
            <CloseIcon fontSize="small" />
          </IconButton>
        </DialogTitle>
        <DialogContent sx={{ pt: "8px !important" }}>
          <TextField
            autoFocus
            fullWidth
            inputRef={input}
            value={query}
            label={t("searchPlaceholder")}
            slotProps={{
              htmlInput: {
                maxLength: 200,
                role: "combobox",
                "aria-expanded": true,
                "aria-controls": "admin-search-results",
                "aria-activedescendant": results[selected] ? `admin-search-${selected}` : undefined,
                "aria-autocomplete": "list",
              },
            }}
            onChange={(event) => {
              setQuery(event.target.value.slice(0, 200));
              setSelected(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setSelected((value) =>
                  Math.max(
                    0,
                    Math.min(results.length - 1, value + (event.key === "ArrowDown" ? 1 : -1)),
                  ),
                );
              }
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                choose(selected);
              }
            }}
          />
          {metadata.data?.partial && (
            <Alert
              severity="warning"
              sx={{ mt: 1.5 }}
              action={<Button onClick={() => void metadata.refetch()}>{t("retry")}</Button>}
            >
              {t("partialSearch")}
            </Alert>
          )}
          <List
            id="admin-search-results"
            role="listbox"
            aria-label={t("searchResults")}
            sx={{ maxHeight: "52dvh", overflow: "auto", mt: 1, py: 0.5 }}
          >
            {results.map((entry, index) => (
              <ListItemButton
                id={`admin-search-${index}`}
                key={entry.id}
                component="li"
                sx={{ borderRadius: 1, overflowWrap: "anywhere", py: 0.5, px: 1.5 }}
                role="option"
                tabIndex={-1}
                aria-selected={index === selected}
                selected={index === selected}
                onClick={() => choose(index)}
                onMouseMove={() => setSelected(index)}
              >
                <ListItemText
                  primary={entry.title}
                  secondary={entry.description}
                  slotProps={{
                    primary: { variant: "body2", sx: { fontWeight: 650 } },
                    secondary: { variant: "caption" },
                  }}
                />
                {index === selected && (
                  <Box component="span" aria-hidden sx={{ ml: 1, color: "text.secondary" }}>
                    {"↵"}
                  </Box>
                )}
              </ListItemButton>
            ))}
          </List>
          {!results.length && (
            <Typography role="status" variant="body2" sx={{ color: "text.secondary" }}>
              {metadata.isFetching ? ts("loadingAdministration") : t("noSearchResults")}
            </Typography>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
