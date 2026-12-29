---
title: Accounts and sign-in
description: Promote an administrator, control access, recover an account and configure sign-in policy.
---

# Accounts and sign-in

Open **Admin → Users** to find an account by email. A `user` manages their own account. An `admin` can also manage the whole instance, including other accounts, service settings and privacy cases.

## The first admin

Register a regular account. The first person to sign up has no special privileges. Follow [Set up your administrator](../install/getting-started.md#4-set-up-your-administrator) to verify and promote the right address, then sign in again.

If the web interface is unavailable, the host commands `openmapx users list`, `openmapx users promote <email>`, `openmapx users demote <email>` and `openmapx users verify <email>` work against the running `postgis` container. They require a generated configuration and access to Docker. Anyone with that access can change a user's role or mark an address verified without a browser session. Demoting an account signs it out everywhere.

To change a role in the app, use the list or **Profile**, then confirm with a new sign-in as in [Account recovery](#account-recovery). The account is signed out everywhere. The list prevents self-demotion. Verify another administrator can sign in before removing access. The database refuses to remove, ban or demote the last active administrator.

## Manage an account

Check the exact account on **Profile** before acting. You can edit the display name and role. Owners change their own email through a verified flow.

- **Create User** accepts a name and email. The account starts as a `user`. Change its role afterwards to make it an administrator. Leave the password blank for a one-use setup link. The welcome option requests separate verification and setup messages. Creating the account leaves the email unverified.
- **Sessions** shows IP addresses, user agents and expiry. Treat them as personal data. **Revoke** ends one session. **Revoke All Sessions** forces fresh sign-in everywhere.
- **Ban** suspends access and invalidates sessions while preserving data. **Unban** allows sign-in again.
- **Impersonate** opens a session with access to the user's data. Use it only with authorization and end it after support work. It lasts at most one hour, no longer than the administrator's own session, and also ends when one of the administrator's sessions ends, for example after a sign-out, ban, role change or new password. An impersonated user cannot change credentials, passkeys, linked identities, email or second factor, delete the account, authorize mobile sign-in or sign out the user's devices. The user sees the session under [Signed-in devices](../features/accounts-and-privacy.md#sign-out-another-device) and can end it.
- **Delete** removes live account data. Check [erasure and external systems](./data-subject-requests.md#user-erasure) first, especially for public reviews and location history.

## Account recovery

If mail fails after account creation, the account still exists. Review **Latest administrative mail request**. A message accepted by the mail service may still fail to arrive. For an unknown outcome, ask the recipient before requesting another send.

Open **Account recovery** on the user's row or profile. Choose an invitation, verification email, password reset, assisted verification or temporary password. Check the target, confirm, then sign in again with your configured second factor. Reopen the action and review it before confirming. Re-enter any password after sign-in.

Assisted verification requires the current email address and a recorded reason. Verify identity independently first. Replacing a password revokes sessions and reset links, preserves email verification state and leaves the second factor in place. Check recovery access before revoking sessions.

If someone lost both the authenticator app and the backup codes, run this command on the host. **Admin** has no such action. Verify the person's identity independently first.

```bash
openmapx users reset-two-factor person@example.org
```

It turns two-factor authentication off and signs the account out everywhere. Password links sent before stop working, so run the command before you send a new one. The person signs in with the password alone and can then set up two-factor authentication again, unless new enrollment is turned off. This also works for the only administrator.

Setup and reset links expire after one hour, work once and are replaced by a new invitation or reset. Limits are three mail actions per target and twenty per administrator per hour. Check **Settings → Email** and send a test if messages fail. The API queues verification, reset and email-code messages in memory. A restart can interrupt delivery. Look for the provider, error type and status code in the application log. The failure entry omits the message and recipient.

## Authentication methods

The default sign-in uses an email address and password. Email codes support password reset and address changes only. A change of email needs a sign-in within ten minutes, including any enrolled second factor. The previous address receives a notice unless it was a provider placeholder. The `.invalid` domain is reserved for placeholder addresses.

Users can enroll passkeys, link configured OpenStreetMap or Mapillary accounts and set up an authenticator app with backup codes. Adding or removing passkeys needs a recent sign-in. Check [origins and callback addresses](../install/configuration.md#redirect-urls) before changing the domain.

### Two-factor authentication

Enrollment is optional. Once enrolled, an administrator must use a passkey or a password with an authenticator or backup code to access administration. An OAuth sign-in, a session without a recorded sign-in method or a password session from before enrollment gives only ordinary access. The administration then shows **Second factor required** instead of its pages. Choose **Sign in again** to continue. The mobile app retains the browser session’s sign-in method. Individual sensitive operations can require a new password sign-in with the configured second factor. Keep an alternative sign-in method and the backup codes accessible.

Password reset and email verification cannot bypass the second factor. Users with an enrolled factor must still sign in after verifying their address.

## Effective authentication policy

Review the active settings under **Settings → Authentication**. The defaults require verified email, allow new second-factor enrollment, set a password minimum of eight characters and expire sessions after seven days regardless of activity.

Compare each proposed value with the current one. Confirm that you reviewed all four settings, then choose **Activate authentication policy** for a new policy or **Apply authentication policy** for an existing one. Set the session lifetime to a whole number of hours from 1 to 8,760. Set a minimum password length from 8 to 128 characters. The maximum is 128.

`AUTH_EMAIL_VERIFICATION_REQUIRED` has no effect until you activate the policy. If it is set, give **Require email verification** the same value before the first activation, or OpenMapX refuses the change. After activation the variable decides the setting and locks it here.

Existing sessions keep their original expiry. Disabling enrollment preserves existing factors and challenges. After a conflict, reload to review the current policy before trying again.
