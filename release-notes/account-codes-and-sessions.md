---
impacts: [breaking, security]
---

## What changes

Emailed codes for a password reset or a new address have twelve digits, shown in groups of four. The code field accepts them with or without spaces. Wrong entries by someone else no longer use up a code after three tries. The database stores only a keyed hash of a code and a hash of a password link.

Changing the password signs out the account's other devices and ends the access that connected services got through them. A session an administrator opened by impersonating an account ends when one of that administrator's own sessions ends, for example after a sign-out, a ban, a role change or a new password, and lasts no longer than the session it was opened from. `openmapx users demote` also signs the account out.

These sign-in routes, which no OpenMapX client uses, answer `404`: `/api/auth/email-otp/check-verification-otp`, `/api/auth/forget-password/email-otp`, `/api/auth/get-access-token`, `/api/auth/refresh-token`, `/api/auth/account-info` and `/api/auth/token`. The session response no longer has a `set-auth-jwt` header. Sign-in to other services with an OpenMapX account is unchanged.

## Who is affected

Every installation. Custom clients are affected if they call one of these routes, read that header or accept only six-digit codes.

## Required action

None for operators. Custom clients must accept twelve-digit codes and stop using the routes above.
