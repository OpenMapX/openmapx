import { createTranslator, defaultLocale, resolveLocale } from "@openmapx/i18n";

const BRAND_COLOR = "#207E23";
const BRAND_COLOR_DARK = "#1B6A1D";
const TEXT_PRIMARY = "#202124";
const TEXT_SECONDARY = "#5f6368";
const BG_BODY = "#f2f4f6";
const BG_CARD = "#ffffff";

/** Wraps email content in the shared OpenMapX layout. */
function layout(content: string, locale: string, footer: string): string {
  return `<!DOCTYPE html>
<html lang="${escapeHtml(resolveLocale(locale))}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>OpenMapX</title>
</head>
<body style="margin:0;padding:0;background-color:${BG_BODY};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;-webkit-font-smoothing:antialiased;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${BG_BODY};">
<tr><td align="center" style="padding:40px 16px;">
  <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;">
    <!-- Header -->
    <tr><td style="background-color:${BRAND_COLOR};border-radius:12px 12px 0 0;padding:28px 32px;text-align:center;">
      <span style="font-size:24px;font-weight:700;color:#ffffff;letter-spacing:0.3px;">Open<span style="font-weight:400;">MapX</span></span>
    </td></tr>
    <!-- Body -->
    <tr><td style="background-color:${BG_CARD};padding:36px 32px;border-left:1px solid #e8eaed;border-right:1px solid #e8eaed;">
      ${content}
    </td></tr>
    <!-- Footer -->
    <tr><td style="background-color:${BG_CARD};border-top:1px solid #e8eaed;border-radius:0 0 12px 12px;padding:20px 32px;border-left:1px solid #e8eaed;border-right:1px solid #e8eaed;border-bottom:1px solid #e8eaed;">
      <p style="margin:0;font-size:12px;line-height:18px;color:#9aa0a6;text-align:center;">
        ${footer}
      </p>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

function heading(text: string): string {
  return `<h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${TEXT_PRIMARY};line-height:28px;">${text}</h1>`;
}

function paragraph(text: string): string {
  return `<p style="margin:0 0 24px;font-size:15px;line-height:24px;color:${TEXT_SECONDARY};">${text}</p>`;
}

function button(label: string, url: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto 24px;">
<tr><td align="center" style="background-color:${BRAND_COLOR};border-radius:8px;">
  <a href="${url}" target="_blank" style="display:inline-block;padding:14px 36px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;letter-spacing:0.2px;">
    ${label}
  </a>
</td></tr>
</table>`;
}

/** A code in groups of four digits; the forms accept it with or without the gaps. */
function codeGroups(code: string): string[] {
  return code.match(/.{1,4}/g) ?? [];
}

function otpBlock(code: string): string {
  // Margins separate the groups, not spaces, so copying the block yields the
  // bare code.
  const groups = codeGroups(code)
    .map((group) => `<span style="display:inline-block;margin:0 6px;">${group}</span>`)
    .join("");
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 24px;">
<tr><td align="center" style="background-color:#f2f4f6;border-radius:8px;padding:20px 8px;">
  <span style="font-size:26px;font-weight:700;letter-spacing:2px;color:${TEXT_PRIMARY};font-family:'Menlo','Courier New',monospace;">${groups}</span>
</td></tr>
</table>`;
}

function accountLinkEmail(kind: "setup" | "reset" | "verify", url: string, locale: string) {
  const accountMail = createTranslator(locale, "account.securityMail");
  const title = accountMail(`${kind}.title`);
  const description = accountMail(`${kind}.description`);
  const link = escapeHtml(url);
  return {
    subject: `${title} — OpenMapX`,
    text: [title, description, url, accountMail("footer")].join("\n\n"),
    html: layout(
      heading(escapeHtml(title)) +
        paragraph(escapeHtml(description)) +
        button(escapeHtml(accountMail(`${kind}.action`)), link) +
        `<p style="margin:0 0 4px;font-size:12px;line-height:18px;color:${TEXT_SECONDARY};word-break:break-all;">
          ${escapeHtml(accountMail("fallback"))}<br>
          <a href="${link}" style="color:${BRAND_COLOR_DARK};">${link}</a>
        </p>`,
      locale,
      escapeHtml(accountMail("footer")),
    ),
  };
}

export function setupPasswordEmail(url: string, locale: string = defaultLocale) {
  return accountLinkEmail("setup", url, locale);
}

export function resetPasswordEmail(url: string, locale: string = defaultLocale) {
  return accountLinkEmail("reset", url, locale);
}

export function verifyEmailEmail(url: string, locale: string = defaultLocale) {
  return accountLinkEmail("verify", url, locale);
}

export function emailOtpEmail(otp: string, type: string, locale: string = defaultLocale) {
  const accountMail = createTranslator(locale, "account.securityMail");
  const kind =
    type === "sign-in" || type === "email-verification" || type === "forget-password"
      ? type
      : "other";
  const title = accountMail(`code.${kind}.title`);
  const description = accountMail(`code.${kind}.description`);
  return {
    subject: `${title} — OpenMapX`,
    text: [title, description, codeGroups(otp).join(" "), accountMail("footer")].join("\n\n"),
    html: layout(
      heading(escapeHtml(title)) + paragraph(escapeHtml(description)) + otpBlock(otp),
      locale,
      escapeHtml(accountMail("footer")),
    ),
  };
}

export type PrivacyNotificationTemplate =
  | "acknowledgement"
  | "waiting_on_requester"
  | "extension"
  | "completed"
  | "refused"
  | "admin_new_request"
  | "admin_deadline";

/**
 * Static, purpose-limited case notifications.  These messages deliberately
 * contain no request IDs, download URLs, identity evidence, recipient
 * addresses, or archive metadata.  The subject signs in through the normal
 * same-origin account UI and then reads the case there.
 */
function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );
}

export function privacyRequestEmail(
  template: PrivacyNotificationTemplate,
  locale: string = defaultLocale,
): { subject: string; text: string; html: string } {
  const t = createTranslator(locale, "privacyExport.email");
  const subject = t(`templates.${template}.subject`);
  const description = t(`templates.${template}.description`);
  // Administrator alerts point to the privacy queue; subject messages point
  // to the account settings and explain what to do if the request is unknown.
  const admin = template === "admin_new_request" || template === "admin_deadline";
  const continuation = t(admin ? "adminContinue" : "continue");
  const closing = admin ? [] : [t("unexpected")];
  return {
    subject: `${subject} — OpenMapX`,
    text: [subject, description, continuation, ...closing].join("\n\n"),
    html: layout(
      heading(escapeHtml(subject)) +
        paragraph(escapeHtml(description)) +
        paragraph(escapeHtml(continuation)) +
        closing.map((line) => paragraph(escapeHtml(line))).join(""),
      locale,
      escapeHtml(t("footer")),
    ),
  };
}

/**
 * Security notice for the previous address after an email change. It names
 * neither the new address nor a link, because the old mailbox may be shared.
 */
export function emailChangeNoticeEmail(locale: string = defaultLocale): {
  subject: string;
  text: string;
  html: string;
} {
  const t = createTranslator(locale, "account.emailChangeNotice");
  const subject = t("subject");
  const description = t("description");
  const unexpected = t("unexpected");
  return {
    subject: `${subject} — OpenMapX`,
    text: [subject, description, unexpected].join("\n\n"),
    html: layout(
      heading(escapeHtml(subject)) +
        paragraph(escapeHtml(description)) +
        paragraph(escapeHtml(unexpected)),
      locale,
      escapeHtml(t("footer")),
    ),
  };
}
