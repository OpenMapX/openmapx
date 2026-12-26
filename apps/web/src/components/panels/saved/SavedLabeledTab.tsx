"use client";

import DeleteIcon from "@mui/icons-material/Delete";
import FlagIcon from "@mui/icons-material/Flag";
import HomeIcon from "@mui/icons-material/Home";
import MoreVertIcon from "@mui/icons-material/MoreVert";
import WorkIcon from "@mui/icons-material/Work";
import Box from "@mui/material/Box";
import IconButton from "@mui/material/IconButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import MenuItem from "@mui/material/MenuItem";
import Typography from "@mui/material/Typography";
import type { LabeledPlace } from "@openmapx/core";
import { useDeleteLabel, useLabeledPlaces } from "@openmapx/core";
import {
  type SavedPlaceField,
  savedPlaceContributors,
} from "@openmapx/core/saved-place-contributors";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { AttributionDetailsGroup } from "@/components/ui/AttributionDetailsGroup";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { ClickableRow } from "@/components/ui/ClickableRow";
import Menu from "@/components/ui/Menu";
import { QueryState } from "@/components/ui/QueryState";
import { useMap } from "@/integration-api/map/MapContext";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { savedPlaceName } from "@/lib/openSavedPlace";
import { openLabeledPlace } from "./openLabeledPlace";

interface PlaceholderLabel {
  key: "home" | "work";
  icon: React.ReactNode;
}

const PLACEHOLDER_LABELS: PlaceholderLabel[] = [
  { key: "home", icon: <HomeIcon sx={{ color: BRAND }} /> },
  { key: "work", icon: <WorkIcon sx={{ color: BRAND }} /> },
];

/** The line under a label: its address, else its place's name or position, and what to credit. */
function labelDetail(label: LabeledPlace): { text: string; fields: SavedPlaceField[] } {
  if (label.address) return { text: label.address, fields: ["address"] };
  return {
    text: savedPlaceName(label),
    fields: label.name.trim() ? ["name"] : ["lat", "lng"],
  };
}

export function SavedLabeledTab() {
  const t = useTranslations("saved");
  const query = useLabeledPlaces();
  const deleteLabelMutation = useDeleteLabel();
  const { flyTo } = useMap();

  const handleLabelClick = (label: LabeledPlace) => openLabeledPlace(label, flyTo);

  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [menuLabel, setMenuLabel] = useState<LabeledPlace | null>(null);

  const handleMenuOpen = (e: React.MouseEvent<HTMLElement>, label: LabeledPlace) => {
    e.stopPropagation();
    setMenuAnchor(e.currentTarget);
    setMenuLabel(label);
  };

  const handleMenuClose = () => {
    setMenuAnchor(null);
    setMenuLabel(null);
  };

  const handleRemove = () => {
    if (menuLabel) {
      deleteLabelMutation.mutate(menuLabel.label);
    }
    handleMenuClose();
  };

  const labels = query.data;
  const homeLabel = labels?.find((l) => l.label.toLowerCase() === "home");
  const workLabel = labels?.find((l) => l.label.toLowerCase() === "work");
  const customLabels = labels?.filter(
    (l) => l.label.toLowerCase() !== "home" && l.label.toLowerCase() !== "work",
  );

  return (
    <Box sx={{ px: 2, py: 1.5 }}>
      <QueryState query={query}>
        {() => (
          <AttributionDetailsGroup placement="footer" footerSx={{ px: 1 }}>
            {PLACEHOLDER_LABELS.map(({ key, icon }) => {
              const dbLabel = key === "home" ? homeLabel : workLabel;
              const content = (
                <>
                  <Box sx={{ display: "flex", alignItems: "center", flexShrink: 0 }}>{icon}</Box>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant="body2" sx={{ fontWeight: 500 }}>
                      {t(key)}
                    </Typography>
                    <Typography variant="caption" noWrap sx={{ color: "text.secondary" }}>
                      {dbLabel ? labelDetail(dbLabel).text : t("notSet")}
                    </Typography>
                  </Box>
                </>
              );
              return dbLabel ? (
                <LabelRow
                  key={key}
                  label={dbLabel}
                  optionsLabel={t("itemOptions", { name: t(key) })}
                  onOpen={handleLabelClick}
                  onMenuOpen={handleMenuOpen}
                >
                  {content}
                </LabelRow>
              ) : (
                <Box
                  key={key}
                  sx={{ display: "flex", alignItems: "center", gap: 1.5, py: 1.5, px: 1 }}
                >
                  {content}
                </Box>
              );
            })}
            {customLabels?.map((label) => (
              <LabelRow
                key={label.id}
                label={label}
                optionsLabel={t("itemOptions", { name: label.label })}
                onOpen={handleLabelClick}
                onMenuOpen={handleMenuOpen}
              >
                <Box sx={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
                  <FlagIcon sx={{ color: BRAND }} />
                </Box>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography variant="body2" sx={{ fontWeight: 500 }}>
                    {label.label}
                  </Typography>
                  <Typography variant="caption" noWrap sx={{ color: "text.secondary" }}>
                    {labelDetail(label).text}
                  </Typography>
                </Box>
              </LabelRow>
            ))}
          </AttributionDetailsGroup>
        )}
      </QueryState>
      <Menu
        anchorEl={menuAnchor}
        open={Boolean(menuAnchor)}
        onClose={handleMenuClose}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
      >
        <MenuItem onClick={handleRemove}>
          <ListItemIcon>
            <DeleteIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>{t("removeAddress")}</ListItemText>
        </MenuItem>
      </Menu>
    </Box>
  );
}

/**
 * A saved label: the row opens the place, and its options button sits beside
 * the row so the two stay separate keyboard stops. The credit stays
 * outside the button because it contains its own controls.
 */
function LabelRow({
  label,
  optionsLabel,
  onOpen,
  onMenuOpen,
  children,
}: {
  label: LabeledPlace;
  optionsLabel: string;
  onOpen: (label: LabeledPlace) => void;
  onMenuOpen: (event: React.MouseEvent<HTMLElement>, label: LabeledPlace) => void;
  children: React.ReactNode;
}) {
  return (
    <Box sx={{ borderRadius: RADIUS.field, "&:hover": { bgcolor: "action.hover" } }}>
      <Box sx={{ display: "flex", alignItems: "center" }}>
        <ClickableRow onClick={() => onOpen(label)} sx={{ flex: 1, gap: 1.5, py: 1.5, px: 1 }}>
          {children}
        </ClickableRow>
        <IconButton
          size="small"
          aria-label={optionsLabel}
          onClick={(e) => onMenuOpen(e, label)}
          sx={{ flexShrink: 0 }}
        >
          <MoreVertIcon fontSize="small" />
        </IconButton>
      </Box>
      <Box sx={{ pl: 5.5, pr: 1, pb: 1, mt: -1, "&:empty": { display: "none" } }}>
        <AttributionStrip
          placeList
          attributions={savedPlaceContributors(label.fieldContributors, labelDetail(label).fields)}
          variant="inline"
        />
      </Box>
    </Box>
  );
}
