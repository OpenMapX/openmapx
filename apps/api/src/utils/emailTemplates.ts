import { createTranslator, defaultLocale, resolveLocale } from "@openmapx/i18n";

const BRAND_COLOR = "#207E23";
const BRAND_COLOR_DARK = "#1B6A1D";
const TEXT_PRIMARY = "#202124";
const TEXT_SECONDARY = "#5f6368";
const BG_BODY = "#f2f4f6";
const BG_CARD = "#ffffff";

/** Wraps email content in the shared OpenMapX layout. */
function layout(content: string, locale: string = defaultLocale, footer?: string): string {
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
        ${footer ?? "You received this email because an action was performed on your OpenMapX account.<br>If you didn't request this, you can safely ignore it."}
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

function linkFallback(url: string): string {
  return `<p style="margin:0 0 4px;font-size:12px;line-height:18px;color:#9aa0a6;word-break:break-all;">
  If the button doesn't work, copy this link into your browser:<br>
  <a href="${url}" style="color:${BRAND_COLOR_DARK};">${url}</a>
</p>`;
}

export function resetPasswordEmail(url: string): { subject: string; text: string; html: string } {
  return {
    subject: "Reset your password — OpenMapX",
    text: `Reset your password\n\nClick the link below to choose a new password:\n\n${url}\n\nIf you didn't request this, you can safely ignore this email.`,
    html: layout(
      heading("Reset your password") +
        paragraph(
          "We received a request to reset the password for your account. Click the button below to choose a new password.",
        ) +
        button("Reset Password", url) +
        linkFallback(url),
    ),
  };
}

export function verifyEmailEmail(url: string): { subject: string; text: string; html: string } {
  return {
    subject: "Verify your email — OpenMapX",
    text: `Welcome to OpenMapX!\n\nPlease verify your email by visiting the link below:\n\n${url}`,
    html: layout(
      heading("Verify your email") +
        paragraph(
          "Welcome to OpenMapX! Please confirm your email address by clicking the button below.",
        ) +
        button("Verify Email", url) +
        linkFallback(url),
    ),
  };
}

export function emailOtpEmail(
  otp: string,
  type: string,
): { subject: string; text: string; html: string } {
  const config: Record<string, { subject: string; title: string; description: string }> = {
    "sign-in": {
      subject: "Sign in to OpenMapX",
      title: "Sign-in code",
      description: "Use the code below to sign in to your account. It expires in 5 minutes.",
    },
    "email-verification": {
      subject: "Verify your email — OpenMapX",
      title: "Verify your email",
      description:
        "Welcome to OpenMapX! Use the code below to verify your email address. It expires in 5 minutes.",
    },
    "forget-password": {
      subject: "Reset your password — OpenMapX",
      title: "Password reset code",
      description: "Use the code below to reset your password. It expires in 5 minutes.",
    },
  };

  const c = config[type] ?? {
    subject: "OpenMapX verification code",
    title: "Verification code",
    description: "Use the code below to continue. It expires in 5 minutes.",
  };

  return {
    subject: c.subject,
    text: `${c.title}\n\nYour code is: ${codeGroups(otp).join(" ")}\n\nThis code expires in 5 minutes.\n\nIf you didn't request this, you can safely ignore this email.`,
    html: layout(heading(c.title) + paragraph(c.description) + otpBlock(otp)),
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

export function setupPasswordEmail(url: string): { subject: string; text: string; html: string } {
  return {
    subject: "Set your password — OpenMapX",
    text: `An administrator invited you to set a password for your OpenMapX account.\n\nChoose your password:\n${url}\n\nSetting a password does not verify your email. Follow the separate verification email if your account is unverified.`,
    html: layout(
      heading("Set your password") +
        paragraph(
          "An administrator invited you to set a password for your OpenMapX account. Email verification is a separate step.",
        ) +
        button("Set Password", url) +
        linkFallback(url),
    ),
  };
}
