import { expect, it } from "vitest";
import {
  emailOtpEmail,
  resetPasswordEmail,
  setupPasswordEmail,
  verifyEmailEmail,
} from "./emailTemplates";

it.each([
  [setupPasswordEmail, "Passwort festlegen", "Set password"],
  [resetPasswordEmail, "Passwort zurücksetzen", "Reset password"],
  [verifyEmailEmail, "E-Mail-Adresse bestätigen", "Verify email"],
] as const)("localizes %s and escapes both HTML links", (template, title, action) => {
  const url = 'https://example.test/?a=1&b="x"';
  const de = template(url, "de-AT");
  expect(de.subject).toBe(title + " — OpenMapX");
  expect(de.text).toContain(url);
  expect(de.text).toContain("Falls du");
  expect(de.html).toContain('lang="de"');
  expect(de.html).toContain("Falls die Schaltfläche");
  expect(de.html.split("https://example.test/?a=1&amp;b=&quot;x&quot;")).toHaveLength(4);
  expect(template(url, "xx")).toEqual(template(url));
  expect(template(url).html).toContain(action);
});
it.each(["sign-in", "email-verification", "forget-password", "change-email"])(
  "localizes %s codes",
  (type) => {
    const mail = emailOtpEmail("123456789012", type, "de");
    // Groups are easier to type from; copying the block still yields the bare code,
    // so nothing may stand between them.
    expect(mail.text).toContain("1234 5678 9012");
    expect(mail.html).toMatch(/>1234<\/span><span[^>]*>5678<\/span><span[^>]*>9012<\/span>/);
    for (const body of [mail.html, mail.text]) {
      expect(body).toContain("5 Minuten");
      expect(body).toContain("Falls du");
    }
    expect(mail.subject).not.toEqual(emailOtpEmail("123456789012", type).subject);
  },
);
