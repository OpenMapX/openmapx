"use client";

import AccessibleIcon from "@mui/icons-material/Accessible";
import AccountBalanceIcon from "@mui/icons-material/AccountBalance";
import ApartmentIcon from "@mui/icons-material/Apartment";
import AttachMoneyIcon from "@mui/icons-material/AttachMoney";
import BabyChangingStationIcon from "@mui/icons-material/BabyChangingStation";
import BusinessIcon from "@mui/icons-material/Business";
import ChairIcon from "@mui/icons-material/Chair";
import DeckIcon from "@mui/icons-material/Deck";
import DriveEtaIcon from "@mui/icons-material/DriveEta";
import EmailIcon from "@mui/icons-material/Email";
import EventIcon from "@mui/icons-material/Event";
import EvStationIcon from "@mui/icons-material/EvStation";
import FacebookIcon from "@mui/icons-material/Facebook";
import GroupIcon from "@mui/icons-material/Group";
import HeightIcon from "@mui/icons-material/Height";
import InstagramIcon from "@mui/icons-material/Instagram";
import LandscapeIcon from "@mui/icons-material/Landscape";
import LanguageIcon from "@mui/icons-material/Language";
import LinkedInIcon from "@mui/icons-material/LinkedIn";
import LocalGasStationIcon from "@mui/icons-material/LocalGasStation";
import LocalShippingIcon from "@mui/icons-material/LocalShipping";
import LockIcon from "@mui/icons-material/Lock";
import LockOpenIcon from "@mui/icons-material/LockOpen";
import MedicalServicesIcon from "@mui/icons-material/MedicalServices";
import MeetingRoomIcon from "@mui/icons-material/MeetingRoom";
import MoneyOffIcon from "@mui/icons-material/MoneyOff";
import NotesIcon from "@mui/icons-material/Notes";
import PetsIcon from "@mui/icons-material/Pets";
import PinterestIcon from "@mui/icons-material/Pinterest";
import PrecisionManufacturingIcon from "@mui/icons-material/PrecisionManufacturing";
import RedditIcon from "@mui/icons-material/Reddit";
import RestaurantIcon from "@mui/icons-material/Restaurant";
import SmokeFreeIcon from "@mui/icons-material/SmokeFree";
import SmokingRoomsIcon from "@mui/icons-material/SmokingRooms";
import SportsIcon from "@mui/icons-material/Sports";
import StairsIcon from "@mui/icons-material/Stairs";
import StarIcon from "@mui/icons-material/Star";
import StorefrontIcon from "@mui/icons-material/Storefront";
import TakeoutDiningIcon from "@mui/icons-material/TakeoutDining";
import TelegramIcon from "@mui/icons-material/Telegram";
import TerrainIcon from "@mui/icons-material/Terrain";
import WaterDropIcon from "@mui/icons-material/WaterDrop";
import WcIcon from "@mui/icons-material/Wc";
import WhatsAppIcon from "@mui/icons-material/WhatsApp";
import WifiIcon from "@mui/icons-material/Wifi";
import WifiOffIcon from "@mui/icons-material/WifiOff";
import XIcon from "@mui/icons-material/X";
import YouTubeIcon from "@mui/icons-material/YouTube";
import Box from "@mui/material/Box";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import Link from "@mui/material/Link";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import {
  contactValues,
  formatDecimal,
  osmListValues,
  type Place,
  type StationFuel,
  type StationPlug,
  safeHref,
  stationFuels,
  stationPlugs,
  stationPowerKw,
  type UnitSystem,
  useSettingsStore,
} from "@openmapx/core";
import { contributorsForRecordFields } from "@openmapx/mobility-core/contributors";
import { useLocale, useTranslations } from "next-intl";
import { Fragment, type ReactNode } from "react";
import {
  SiBluesky,
  SiFlickr,
  SiMastodon,
  SiThreads,
  SiTiktok,
  SiVimeo,
  SiVk,
} from "react-icons/si";
import { formatElevation } from "@/components/elevation/ElevationStats";
import { SectionAttribution } from "@/components/ui/SectionAttribution";
import { BRAND } from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { FUEL_SOURCE_ID } from "@/lib/fuel/fuelGrades";
import { humanizeOsmTagValue } from "@/lib/humanizeOsmTagValue";
import { EV_CHARGING_SOURCE_ID } from "@/lib/openChargerPlace";
import { osmListLabels, readableOsmValue, useOsmValueLabel } from "@/lib/useOsmValueLabel";
import { useStationText } from "@/lib/useStationText";

/** Social media platform definitions: OSM tag key → label, icon, URL resolver. */
const SOCIAL_PLATFORMS: Array<{
  tagKey: string;
  label: string;
  icon: ReactNode;
  toUrl: (v: string) => string;
}> = [
  {
    tagKey: "contact:facebook",
    label: "Facebook",
    icon: <FacebookIcon fontSize="small" />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://www.facebook.com/${v}`),
  },
  {
    tagKey: "contact:instagram",
    label: "Instagram",
    icon: <InstagramIcon fontSize="small" />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://www.instagram.com/${v.replace(/^@/, "")}`),
  },
  {
    tagKey: "contact:twitter",
    label: "X",
    icon: <XIcon fontSize="small" />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://x.com/${v.replace(/^@/, "")}`),
  },
  {
    tagKey: "contact:youtube",
    label: "YouTube",
    icon: <YouTubeIcon fontSize="small" />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://www.youtube.com/${v}`),
  },
  {
    tagKey: "contact:linkedin",
    label: "LinkedIn",
    icon: <LinkedInIcon fontSize="small" />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://www.linkedin.com/company/${v}`),
  },
  {
    tagKey: "contact:telegram",
    label: "Telegram",
    icon: <TelegramIcon fontSize="small" />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://t.me/${v.replace(/^@/, "")}`),
  },
  {
    tagKey: "contact:whatsapp",
    label: "WhatsApp",
    icon: <WhatsAppIcon fontSize="small" />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://wa.me/${v.replace(/[^0-9]/g, "")}`),
  },
  {
    tagKey: "contact:pinterest",
    label: "Pinterest",
    icon: <PinterestIcon fontSize="small" />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://www.pinterest.com/${v}`),
  },
  {
    tagKey: "contact:reddit",
    label: "Reddit",
    icon: <RedditIcon fontSize="small" />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://www.reddit.com/r/${v}`),
  },
  {
    tagKey: "contact:tiktok",
    label: "TikTok",
    icon: <SiTiktok size={18} aria-hidden />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://www.tiktok.com/@${v.replace(/^@/, "")}`),
  },
  {
    tagKey: "contact:mastodon",
    label: "Mastodon",
    icon: <SiMastodon size={18} aria-hidden />,
    toUrl: (v) =>
      v.startsWith("http")
        ? v
        : `https://${v.replace(/^@[^@]+@/, "")}/@${v.replace(/@[^@]+$/, "").replace(/^@/, "")}`,
  },
  {
    tagKey: "contact:bluesky",
    label: "Bluesky",
    icon: <SiBluesky size={18} aria-hidden />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://bsky.app/profile/${v.replace(/^@/, "")}`),
  },
  {
    tagKey: "contact:threads",
    label: "Threads",
    icon: <SiThreads size={18} aria-hidden />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://www.threads.net/@${v.replace(/^@/, "")}`),
  },
  {
    tagKey: "contact:vk",
    label: "VK",
    icon: <SiVk size={18} aria-hidden />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://vk.com/${v}`),
  },
  {
    tagKey: "contact:flickr",
    label: "Flickr",
    icon: <SiFlickr size={18} aria-hidden />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://www.flickr.com/photos/${v}`),
  },
  {
    tagKey: "contact:vimeo",
    label: "Vimeo",
    icon: <SiVimeo size={18} aria-hidden />,
    toUrl: (v) => (v.startsWith("http") ? v : `https://vimeo.com/${v}`),
  },
];

/** The free texts written for visitors; notes between mappers stay in the list of all tags. */
const TEXT_TAGS = [
  { key: "description", labelKey: "description" },
  { key: "wheelchair:description", labelKey: "wheelchairDescription" },
  { key: "defibrillator:location", labelKey: "defibrillatorLocation" },
] as const;

/**
 * The tag that holds a text in the reader's language: `description:de`, else the
 * plain `description` in the language of the place, else English or whichever exists.
 */
function textTag(tags: Record<string, string>, key: string, locale: string): string | undefined {
  return (
    [`${key}:${locale}`, key, `${key}:en`].find((candidate) => tags[candidate]) ??
    Object.keys(tags).find(
      (tag) => tag.startsWith(`${key}:`) && /^[a-z]{2,3}$/.test(tag.slice(key.length + 1)),
    )
  );
}

/** A tag in metres in the reader's units; a value with its own unit stays as it is. */
function formatMetres(value: string, { units, locale }: RowContext): string {
  if (!/^-?\d+(\.\d+)?( ?m)?$/.test(value)) return value;
  const metres = Number.parseFloat(value);
  return units === "imperial"
    ? formatElevation(metres, units)
    : `${formatDecimal(metres, Number.isInteger(metres) ? 0 : 1, locale)} m`;
}

/** "1898", "1898-05" or "1898-05-12" as a date; null for anything less exact. */
function formatStartDate(value: string, { locale, date }: RowContext): string | null {
  // An ISO date without a time is UTC.
  const parsed = /^\d{4}(-\d{2}){0,2}$/.test(value) ? new Date(value) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) return null;
  if (value.length === 10) return date(parsed);
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: value.length === 7 ? "long" : undefined,
    timeZone: "UTC",
  }).format(parsed);
}

/**
 * Resolve a Wikipedia or Wikidata tag value to a URL.
 * Wikipedia values are "lang:Title" (e.g. "de:Deutscher Bundestag").
 * Wikidata values are "Q123456".
 * Priority: Wikipedia > Wikidata (more user-friendly).
 */
function resolveLinkedUrl(tags: Record<string, string>, prefix: string): string | null {
  const wp = tags[`${prefix}:wikipedia`];
  if (wp) {
    const colon = wp.indexOf(":");
    if (colon > 0) {
      const lang = wp.slice(0, colon);
      const title = wp.slice(colon + 1);
      return `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title)}`;
    }
  }
  const wd = tags[`${prefix}:wikidata`];
  if (wd) return `https://www.wikidata.org/wiki/${encodeURIComponent(wd)}`;
  return null;
}

/** Regex to detect URLs in free text. */
const URL_RE = /(https?:\/\/[^\s,;)>\]]+)/g;

/** Render text with embedded URLs as clickable links. */
function Linkified({ text, color = "inherit" }: { text: string; color?: string }) {
  // `String.split` with a capturing regex emits empty strings when a match
  // sits at the start/end of the input (e.g. text === "https://example.com"
  // → ["", "https://example.com", ""]). Two empty `<span key="">` siblings
  // tripped React's duplicate-key warning, so drop the empties up front.
  // Also use index keys + a startsWith check instead of `URL_RE.test(part)`
  // because the regex carries `g`, and stateful `lastIndex` across `.test()`
  // calls can misclassify parts.
  const parts = text.split(URL_RE).filter((p) => p.length > 0);
  const hasUrl = parts.some(isHttpUrl);
  if (!hasUrl) {
    return <>{text}</>;
  }
  return (
    <>
      {parts.map((part, i) => {
        // parts is derived deterministically from `text` via String.prototype.split,
        // never mutated and never reordered, so `${i}-${part}` is a stable key.
        const key = `${i}-${part}`;
        return isHttpUrl(part) ? (
          <Link
            key={key}
            href={safeHref(part)}
            target="_blank"
            rel="noopener noreferrer"
            underline="hover"
            sx={{ color, wordBreak: "break-all" }}
          >
            {part}
          </Link>
        ) : (
          <span key={key}>{part}</span>
        );
      })}
    </>
  );
}

function isHttpUrl(s: string): boolean {
  return s.startsWith("http://") || s.startsWith("https://");
}

function DetailItem({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <Box sx={{ display: "flex", alignItems: "center", gap: 2, py: 0.75 }}>
      {/* As wide as the overview rows' icons, so text lines up in one column. */}
      <Box
        sx={{
          color: BRAND,
          flexShrink: 0,
          display: "flex",
          justifyContent: "center",
          width: 22,
          typography: "h6",
        }}
      >
        {icon}
      </Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
    </Box>
  );
}

/** What a row needs besides the tags to put them into the reader's words. */
interface RowContext {
  t: (key: string, values?: Record<string, string | number>) => string;
  /** The name of an OSM value, such as `("surface", "grass")`. */
  label: ReturnType<typeof useOsmValueLabel>;
  locale: string;
  units: UnitSystem;
  /** A calendar day (UTC) in the reader's date format. */
  date: (value: Date) => string;
  /** The email address the card's own contact row already shows. */
  representedEmail?: string;
}

/** One shown row: its icon, its content and the tags it credits. */
interface TagRow {
  icon: ReactNode;
  content: ReactNode;
  /** The tags the row actually shows, credited to their sources. */
  credits: string[];
}

/**
 * One kind of detail row. Practical rows answer what a visitor needs; the rest describe the place.
 * `list` rows come first, one per line; `grid` rows share a two-column grid.
 */
interface TagSpec {
  id: string;
  section: "practical" | "remaining";
  layout: "list" | "grid";
  /** The data source whose live details tell the same, and replace the row. */
  liveSource?: string;
  render: (tags: Record<string, string>, context: RowContext) => TagRow | null;
}

const ICON = { typography: "h6" } as const;

function text(value: ReactNode, color = "text.primary", noWrap = false) {
  return (
    <Typography variant="body2" noWrap={noWrap} sx={{ color }}>
      {value}
    </Typography>
  );
}

function linkedText(url: string | null, label: string) {
  if (!url) return text(label);
  return (
    <Link
      href={safeHref(url)}
      target="_blank"
      rel="noopener noreferrer"
      variant="body2"
      underline="hover"
      sx={{ color: "text.primary" }}
    >
      {label}
    </Link>
  );
}

/** The linked tag a row's link was built from: the Wikipedia article, else the Wikidata item. */
function linkedKeys(tags: Record<string, string>, prefix: string): string[] {
  const wp = tags[`${prefix}:wikipedia`];
  if (wp && wp.indexOf(":") > 0) return [`${prefix}:wikipedia`];
  return tags[`${prefix}:wikidata`] ? [`${prefix}:wikidata`] : [];
}

function humanized(tags: Record<string, string>, key: string): string | undefined {
  return humanizeOsmTagValue(tags[key] ?? "") || tags[key];
}

/** A row with a fixed label for an OSM value, falling back to the value itself. */
function labelled(
  key: string,
  labels: Record<string, string>,
  icon: (value: string) => ReactNode,
  muted: (value: string) => boolean = () => false,
): TagSpec["render"] {
  return (tags, { t }) => {
    const value = tags[key];
    if (!value || value === "unknown") return null;
    const labelKey = labels[value];
    return {
      icon: icon(value),
      content: text(
        labelKey ? t(labelKey) : readableOsmValue(value),
        muted(value) ? "text.secondary" : "text.primary",
      ),
      credits: [key],
    };
  };
}

/** A row shown only for `key=yes`, with a fixed label. */
function onlyYes(key: string, labelKey: string, icon: ReactNode): TagSpec["render"] {
  return (tags, { t }) =>
    tags[key] === "yes" ? { icon, content: text(t(labelKey)), credits: [key] } : null;
}

/** A row for a service a place offers, or offers as its only one. */
function yesOrOnly(
  key: string,
  labels: { yes: string; only: string },
  icon: ReactNode,
): TagSpec["render"] {
  return (tags, { t }) => {
    const value = tags[key];
    return value === "yes" || value === "only"
      ? { icon, content: text(t(labels[value])), credits: [key] }
      : null;
  };
}

/** Outdoor and indoor seating: the value may name the kind, such as "terrace". */
function seating(key: string, labelKey: string, icon: ReactNode): TagSpec["render"] {
  return (tags, { t }) => {
    const value = tags[key];
    return value && value !== "no" && value !== "unknown"
      ? { icon, content: text(t(labelKey)), credits: [key] }
      : null;
  };
}

/** A row showing the tag's value through `format`. */
function valued(
  key: string,
  icon: ReactNode,
  format: (value: string, context: RowContext) => ReactNode,
): TagSpec["render"] {
  return (tags, context) => {
    const value = tags[key];
    return value ? { icon, content: text(format(value, context)), credits: [key] } : null;
  };
}

/** A row with the names of a tag's `;`-separated values. */
function namedValues(key: string, kind: string, icon: ReactNode): TagSpec["render"] {
  return (tags, { label }) => {
    const names = osmListValues(kind, tags[key]).map((value) => label(kind, value));
    return names.length > 0 ? { icon, content: text(names.join(", ")), credits: [key] } : null;
  };
}

const WHEELCHAIR: Record<string, { color: string; labelKey: string }> = {
  yes: { color: "success.main", labelKey: "wheelchairYes" },
  designated: { color: "success.main", labelKey: "wheelchairDesignated" },
  limited: { color: "warning.main", labelKey: "wheelchairLimited" },
  no: { color: "text.secondary", labelKey: "wheelchairNo" },
};

const OPEN_ACCESS = new Set(["yes", "public", "designated", "permissive", "discouraged"]);
const ACCESS_LABELS: Record<string, string> = {
  yes: "accessPublic",
  public: "accessPublic",
  designated: "accessDesignated",
  permissive: "accessPermissive",
  discouraged: "accessDiscouraged",
  customers: "accessCustomers",
  permit: "accessPermit",
  destination: "accessDestination",
  delivery: "accessDelivery",
  agricultural: "accessAgricultural",
  forestry: "accessForestry",
  military: "accessMilitary",
  residents: "accessResidents",
  employees: "accessEmployees",
  private: "accessPrivate",
  no: "accessNo",
};

const TOILETS_WHEELCHAIR: Record<string, string> = {
  yes: "toiletsWheelchairYes",
  designated: "toiletsWheelchairDesignated",
  limited: "toiletsWheelchairLimited",
  no: "toiletsWheelchairNo",
};

function StationPlugs({ plugs, powerKw }: { plugs: StationPlug[]; powerKw?: number }) {
  const station = useStationText();
  return (
    <>
      <Box
        component="dl"
        sx={{ display: "grid", gridTemplateColumns: "auto 1fr", columnGap: 1.5, m: 0 }}
      >
        {plugs.map((plug) => (
          <Fragment key={plug.tags[0]}>
            <Typography component="dt" variant="body2">
              {station.plugName(plug)}
            </Typography>
            <Typography component="dd" variant="body2" sx={{ color: "text.secondary" }}>
              {station.plugDetail(plug)}
            </Typography>
          </Fragment>
        ))}
      </Box>
      {powerKw && text(station.powerUpTo(powerKw))}
    </>
  );
}

function StationFuels({ fuels }: { fuels: StationFuel[] }) {
  const station = useStationText();
  return text(fuels.map(station.fuelName).join(", "));
}

const INTERNET_FEE: Record<string, string> = {
  no: "internetFree",
  customers: "internetFreeForCustomers",
  yes: "internetPaid",
};

/** Every detail row this component knows, in the order they are shown. */
const TAG_SPECS: readonly TagSpec[] = [
  {
    id: "plugs",
    section: "practical",
    layout: "list",
    liveSource: EV_CHARGING_SOURCE_ID,
    render: (tags) => {
      const plugs = stationPlugs(tags);
      const powerKw = plugs.some((plug) => plug.powerKw) ? undefined : stationPowerKw(tags);
      if (plugs.length === 0 && !powerKw) return null;
      return {
        icon: <EvStationIcon sx={ICON} />,
        content: <StationPlugs plugs={plugs} {...(powerKw ? { powerKw } : {})} />,
        credits: [
          ...plugs.flatMap((plug) => plug.tags),
          ...(powerKw ? ["charging_station:output"] : []),
        ],
      };
    },
  },
  {
    id: "fuels",
    section: "practical",
    layout: "list",
    liveSource: FUEL_SOURCE_ID,
    render: (tags) => {
      const fuels = stationFuels(tags);
      if (fuels.length === 0) return null;
      return {
        icon: <LocalGasStationIcon sx={ICON} />,
        content: <StationFuels fuels={fuels} />,
        credits: fuels.map(({ tag }) => tag),
      };
    },
  },
  {
    id: "operator",
    section: "remaining",
    layout: "list",
    render: (tags) => {
      const operator = humanized(tags, "operator");
      if (!operator) return null;
      return {
        icon: <BusinessIcon sx={ICON} />,
        content: linkedText(resolveLinkedUrl(tags, "operator"), operator),
        credits: ["operator", ...linkedKeys(tags, "operator")],
      };
    },
  },
  {
    id: "brand",
    section: "remaining",
    layout: "list",
    render: (tags) => {
      const brand = humanized(tags, "brand");
      const network = humanized(tags, "network");
      // A brand that only repeats the operator adds nothing.
      if ((!brand && !network) || (brand && brand === humanized(tags, "operator"))) return null;
      const label =
        brand && network && brand !== network ? `${brand} (${network})` : (brand ?? network ?? "");
      return {
        icon: <StorefrontIcon sx={ICON} />,
        content: linkedText(resolveLinkedUrl(tags, "brand"), label),
        credits: [
          ...(brand ? ["brand"] : []),
          ...(network && (!brand || network !== brand) ? ["network"] : []),
          ...linkedKeys(tags, "brand"),
        ],
      };
    },
  },
  {
    id: "email",
    section: "practical",
    layout: "list",
    render: (tags, { representedEmail }) => {
      // The card's own contact row may already show one of the addresses.
      const emails = contactValues(tags.email, tags["contact:email"]).filter(
        (email) => email.toLowerCase() !== representedEmail?.trim().toLowerCase(),
      );
      if (emails.length === 0) return null;
      return {
        icon: <EmailIcon sx={ICON} />,
        content: emails.map((email) => (
          <Link
            key={email}
            href={`mailto:${email}`}
            variant="body2"
            underline="hover"
            sx={{ color: "text.primary", display: "block", width: "fit-content" }}
          >
            {email}
          </Link>
        )),
        credits: ["email", "contact:email"].filter((key) => tags[key] !== undefined),
      };
    },
  },
  {
    id: "wheelchair",
    section: "practical",
    layout: "list",
    render: (tags, { t }) => {
      const value = tags.wheelchair;
      if (!value || value === "unknown") return null;
      const known = WHEELCHAIR[value];
      return {
        icon: <AccessibleIcon sx={{ ...ICON, color: known?.color ?? "text.secondary" }} />,
        content: text(
          known ? t(known.labelKey) : readableOsmValue(value),
          known?.color ?? "text.primary",
        ),
        credits: ["wheelchair"],
      };
    },
  },
  {
    id: "access",
    section: "practical",
    layout: "list",
    render: labelled("access", ACCESS_LABELS, (value) =>
      !ACCESS_LABELS[value] || OPEN_ACCESS.has(value) ? (
        <LockOpenIcon sx={ICON} />
      ) : (
        <LockIcon sx={{ ...ICON, color: "text.secondary" }} />
      ),
    ),
  },
  {
    id: "fee",
    section: "practical",
    layout: "list",
    render: (tags, { t }) => {
      const { charge } = tags;
      const fee = tags.fee === "unknown" ? undefined : tags.fee;
      if (!fee && !charge) return null;
      return {
        icon: fee === "no" ? <MoneyOffIcon sx={ICON} /> : <AttachMoneyIcon sx={ICON} />,
        content: text(
          fee === "no" ? t("feeNo") : charge ? `${t("feeYes")} (${charge})` : t("feeYes"),
        ),
        credits: [...(fee ? ["fee"] : []), ...(charge && fee !== "no" ? ["charge"] : [])],
      };
    },
  },
  {
    id: "cuisine",
    section: "practical",
    layout: "list",
    render: namedValues("cuisine", "cuisine", <RestaurantIcon sx={ICON} />),
  },
  {
    id: "speciality",
    section: "practical",
    layout: "list",
    render: namedValues("healthcare:speciality", "speciality", <MedicalServicesIcon sx={ICON} />),
  },
  {
    id: "sport",
    section: "practical",
    layout: "list",
    render: namedValues("sport", "sport", <SportsIcon sx={ICON} />),
  },
  {
    id: "religion",
    section: "remaining",
    layout: "list",
    render: (tags, { label }) => {
      const { religion, denomination } = tags;
      if (!religion && !denomination) return null;
      return {
        icon: <AccountBalanceIcon sx={ICON} />,
        content: text(
          [
            ...osmListLabels(religion ?? "", (value) => label("religion", value)),
            ...osmListLabels(denomination ?? "", (value) => label("denomination", value)),
          ].join(", "),
        ),
        credits: [...(religion ? ["religion"] : []), ...(denomination ? ["denomination"] : [])],
      };
    },
  },
  {
    id: "indoor",
    section: "remaining",
    layout: "grid",
    render: valued("indoor", <MeetingRoomIcon sx={ICON} />, (value, { t }) =>
      // Rooms, corridors and areas are indoors too.
      value === "no" ? t("outdoor") : t("indoor"),
    ),
  },
  {
    id: "level",
    section: "remaining",
    layout: "grid",
    render: valued(
      "level",
      <StairsIcon sx={ICON} />,
      (value, { t }) => `${t("level")} ${value.replace(/\s*;\s*/g, ", ")}`,
    ),
  },
  {
    id: "locked",
    section: "remaining",
    layout: "grid",
    render: (tags, { t }) =>
      tags.locked
        ? {
            icon: tags.locked === "yes" ? <LockIcon sx={ICON} /> : <LockOpenIcon sx={ICON} />,
            content: text(tags.locked === "yes" ? t("locked") : t("unlocked")),
            credits: ["locked"],
          }
        : null,
  },
  {
    id: "capacity",
    section: "remaining",
    layout: "grid",
    render: valued(
      "capacity",
      <GroupIcon sx={ICON} />,
      (value, { t }) => `${t("capacity")} ${value}`,
    ),
  },
  {
    id: "stars",
    section: "remaining",
    layout: "grid",
    render: (tags, { locale }) => {
      // "4S" is a superior four-star hotel; ratings such as "2.5" exist too.
      const [, stars, superior = ""] = tags.stars?.match(/^([1-7](?:\.\d)?)(S?)$/i) ?? [];
      if (!stars) return null;
      return {
        icon: <StarIcon sx={ICON} />,
        content: text(
          stars.length === 1
            ? "★".repeat(Number(stars)) + superior.toUpperCase()
            : `${formatDecimal(Number(stars), 1, locale)} ★`,
        ),
        credits: ["stars"],
      };
    },
  },
  {
    id: "ele",
    section: "remaining",
    layout: "grid",
    render: valued("ele", <LandscapeIcon sx={ICON} />, (value, context) =>
      context.t("elevationValue", { value: formatMetres(value, context) }),
    ),
  },
  {
    id: "surface",
    section: "remaining",
    layout: "grid",
    render: valued("surface", <TerrainIcon sx={ICON} />, (value, { label }) =>
      osmListLabels(value, (surface) => label("surface", surface)).join(", "),
    ),
  },
  {
    id: "height",
    section: "remaining",
    layout: "grid",
    render: valued("height", <HeightIcon sx={ICON} />, (value, context) =>
      context.t("heightValue", { value: formatMetres(value, context) }),
    ),
  },
  {
    id: "building:levels",
    section: "remaining",
    layout: "grid",
    render: valued("building:levels", <ApartmentIcon sx={ICON} />, (value, { t }) =>
      t("floors", { value, count: Number(value) }),
    ),
  },
  {
    id: "smoking",
    section: "practical",
    layout: "grid",
    render: labelled(
      "smoking",
      {
        yes: "smokingYes",
        dedicated: "smokingYes",
        designated: "smokingYes",
        no: "smokingNo",
        outside: "smokingOutside",
        separated: "smokingSeparated",
        isolated: "smokingIsolated",
      },
      (value) => (value === "no" ? <SmokeFreeIcon sx={ICON} /> : <SmokingRoomsIcon sx={ICON} />),
      (value) => value === "no",
    ),
  },
  {
    id: "dog",
    section: "practical",
    layout: "grid",
    render: labelled(
      "dog",
      {
        yes: "dogYes",
        designated: "dogYes",
        permissive: "dogYes",
        unleashed: "dogYes",
        leashed: "dogLeashed",
        no: "dogNo",
      },
      (value) => (
        <PetsIcon sx={{ ...ICON, color: value === "no" ? "text.secondary" : undefined }} />
      ),
      (value) => value === "no",
    ),
  },
  {
    id: "drive_through",
    section: "practical",
    layout: "grid",
    render: onlyYes("drive_through", "driveThrough", <DriveEtaIcon sx={ICON} />),
  },
  {
    id: "delivery",
    section: "practical",
    layout: "grid",
    render: yesOrOnly(
      "delivery",
      { yes: "delivery", only: "deliveryOnly" },
      <LocalShippingIcon sx={ICON} />,
    ),
  },
  {
    id: "takeaway",
    section: "practical",
    layout: "grid",
    render: yesOrOnly(
      "takeaway",
      { yes: "takeawayYes", only: "takeawayOnly" },
      <TakeoutDiningIcon sx={ICON} />,
    ),
  },
  {
    id: "outdoor_seating",
    section: "practical",
    layout: "grid",
    render: seating("outdoor_seating", "outdoorSeating", <DeckIcon sx={ICON} />),
  },
  {
    id: "indoor_seating",
    section: "practical",
    layout: "grid",
    render: seating("indoor_seating", "indoorSeating", <ChairIcon sx={ICON} />),
  },
  {
    id: "internet_access",
    section: "practical",
    layout: "grid",
    render: (tags, { t }) => {
      const { internet_access: access, "internet_access:fee": fee } = tags;
      if (!access || access === "unknown") return null;
      if (access === "no") {
        return {
          icon: <WifiOffIcon sx={{ ...ICON, color: "text.secondary" }} />,
          content: text(t("noWifi"), "text.secondary"),
          credits: ["internet_access"],
        };
      }
      const wifi = /\b(wlan|wifi)\b/.test(access);
      const feeKey = INTERNET_FEE[fee ?? ""];
      return {
        icon: wifi ? <WifiIcon sx={ICON} /> : <LanguageIcon sx={ICON} />,
        content: text(
          `${t(wifi ? "wifiAvailable" : "internetAccess")}${feeKey ? ` (${t(feeKey)})` : ""}`,
        ),
        credits: ["internet_access", ...(feeKey ? ["internet_access:fee"] : [])],
      };
    },
  },
  {
    id: "drinking_water",
    section: "practical",
    layout: "grid",
    render: onlyYes("drinking_water", "drinkingWater", <WaterDropIcon sx={ICON} />),
  },
  {
    id: "toilets",
    section: "practical",
    layout: "grid",
    render: (tags, { t }) => {
      const wheelchair = tags["toilets:wheelchair"];
      if (tags.toilets !== "yes" && !wheelchair) return null;
      const wheelchairKey = wheelchair ? TOILETS_WHEELCHAIR[wheelchair] : null;
      return {
        icon: <WcIcon sx={ICON} />,
        content: text(
          <>
            {t("toilets")}
            {wheelchairKey && (
              <Typography
                component="span"
                variant="body2"
                sx={{
                  color:
                    wheelchair === "no"
                      ? "text.secondary"
                      : wheelchair === "limited"
                        ? "warning.main"
                        : "success.main",
                }}
              >
                {", "}
                {t(wheelchairKey)}
              </Typography>
            )}
          </>,
        ),
        credits: [
          ...(tags.toilets === "yes" ? ["toilets"] : []),
          ...(wheelchair ? ["toilets:wheelchair"] : []),
        ],
      };
    },
  },
  {
    id: "changing_table",
    section: "practical",
    layout: "grid",
    render: onlyYes("changing_table", "changingTable", <BabyChangingStationIcon sx={ICON} />),
  },
  {
    id: "shower",
    section: "remaining",
    layout: "grid",
    render: onlyYes("shower", "shower", <WaterDropIcon sx={ICON} />),
  },
  {
    id: "start_date",
    section: "remaining",
    layout: "grid",
    render: valued("start_date", <EventIcon sx={ICON} />, (value, context) => {
      const since = formatStartDate(value, context);
      // OSM writes a span as "1788..1791".
      return since ? context.t("since", { date: since }) : value.replaceAll("..", "–");
    }),
  },
  {
    id: "heritage",
    section: "remaining",
    layout: "grid",
    render: (tags, { t }) => {
      const value = tags.heritage;
      if (!value || value === "no") return null;
      const labelKey = { "1": "heritageWorld", "2": "heritageNational", "3": "heritageRegional" }[
        value
      ];
      return {
        icon: <AccountBalanceIcon sx={ICON} />,
        content: text(t(labelKey ?? "heritageYes")),
        credits: ["heritage"],
      };
    },
  },
  {
    id: "min_age",
    section: "remaining",
    layout: "grid",
    render: valued("min_age", <GroupIcon sx={ICON} />, (value, { t }) =>
      t("minAge", { age: value }),
    ),
  },
  {
    id: "manufacturer",
    section: "remaining",
    layout: "grid",
    render: (tags) => {
      const { manufacturer, model } = tags;
      if (!manufacturer && !model) return null;
      return {
        icon: <PrecisionManufacturingIcon sx={ICON} />,
        content: text([manufacturer, model].filter(Boolean).join(" "), "text.primary", true),
        credits: [...(manufacturer ? ["manufacturer"] : []), ...(model ? ["model"] : [])],
      };
    },
  },
];

interface Props {
  osmTags: Record<string, string>;
  section?: "all" | "practical" | "remaining";
  /** Off when the details continue a section that already opened with a divider. */
  divider?: boolean;
  representedEmail?: string;
  place?: Pick<Place, "contributors" | "fieldContributors" | "dataSourceDetail">;
}

export function PlaceTagDetails({
  osmTags,
  section = "all",
  divider = true,
  representedEmail,
  place,
}: Props) {
  const t = useTranslations("place");
  const label = useOsmValueLabel();
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const { date } = useDateTimeFormat();
  const context: RowContext = {
    t,
    label,
    locale,
    units,
    date: (value) => date(value, { timeZone: "UTC" }),
    representedEmail,
  };
  const shows = (rowSection: TagSpec["section"]) => section === "all" || section === rowSection;

  const live = place?.dataSourceDetail?.sections.length
    ? place.dataSourceDetail.providerId
    : undefined;

  const rows = TAG_SPECS.filter(
    (spec) => shows(spec.section) && !(spec.liveSource && spec.liveSource === live),
  ).flatMap((spec) => {
    const row = spec.render(osmTags, context);
    return row ? [{ ...row, id: spec.id, layout: spec.layout }] : [];
  });
  const texts = shows("remaining")
    ? TEXT_TAGS.flatMap(({ key, labelKey }) => {
        const tag = textTag(osmTags, key, locale);
        const value = tag && osmTags[tag];
        return value ? [{ tag, labelKey, value }] : [];
      })
    : [];
  const socialLinks = shows("practical")
    ? SOCIAL_PLATFORMS.flatMap((p) => {
        const handle = osmTags[p.tagKey];
        return handle
          ? [{ tagKey: p.tagKey, label: p.label, icon: p.icon, url: p.toUrl(handle) }]
          : [];
      })
    : [];
  if (rows.length === 0 && texts.length === 0 && socialLinks.length === 0) {
    return null;
  }

  const listRows = rows.filter((row) => row.layout === "list");
  const gridRows = rows.filter((row) => row.layout === "grid");
  const displayedKeys = [
    ...rows.flatMap((row) => row.credits),
    ...texts.map((entry) => entry.tag),
    ...socialLinks.map((link) => link.tagKey),
  ];
  const attributions = place
    ? contributorsForRecordFields(
        place,
        displayedKeys.map((key) => `osmTags.${key}`),
      )
    : [];

  return (
    <>
      {divider && <Divider sx={{ mx: section === "practical" ? 0 : 2, my: 1 }} />}
      <Box sx={{ px: section === "practical" ? 0 : 2, py: 0.5 }}>
        {listRows.map((row) => (
          <DetailItem key={row.id} icon={row.icon}>
            {row.content}
          </DetailItem>
        ))}

        {/* Compact 2-column grid for boolean/short-value items */}
        {gridRows.length > 0 && (
          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
              columnGap: 1,
              py: 0.25,
            }}
          >
            {gridRows.map((row) => (
              <DetailItem key={row.id} icon={row.icon}>
                {row.content}
              </DetailItem>
            ))}
          </Box>
        )}

        {texts.map((entry) => (
          <Box key={entry.tag} sx={{ display: "flex", gap: 2, py: 0.75 }}>
            <Box
              sx={{
                color: BRAND,
                flexShrink: 0,
                display: "flex",
                justifyContent: "center",
                width: 22,
                mt: "2px",
              }}
            >
              <NotesIcon fontSize="small" />
            </Box>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography
                variant="caption"
                sx={{
                  color: "text.secondary",
                  fontWeight: 600,
                }}
              >
                {t(entry.labelKey)}
              </Typography>
              <Typography variant="body2" sx={{ color: "text.primary", mt: 0.25 }}>
                <Linkified text={entry.value} color={BRAND} />
              </Typography>
            </Box>
          </Box>
        ))}

        {/* Social media icons row */}
        {socialLinks.length > 0 && (
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, pt: 0.5, pb: 0.25 }}>
            {socialLinks.map(({ label, icon, url }) => (
              <Tooltip key={label} title={label}>
                <IconButton
                  component="a"
                  href={safeHref(url)}
                  target="_blank"
                  rel="noopener noreferrer"
                  size="small"
                  sx={{ color: "text.secondary", "&:hover": { color: BRAND } }}
                >
                  {icon}
                </IconButton>
              </Tooltip>
            ))}
          </Box>
        )}
      </Box>
      <SectionAttribution attributions={attributions} inset={section !== "practical"} />
    </>
  );
}
