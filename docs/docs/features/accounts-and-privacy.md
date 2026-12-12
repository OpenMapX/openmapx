---
title: Accounts and your data
description: Manage sign-in, request a copy of your data, and understand account deletion.
---

# Accounts and your data

An OpenMapX account belongs to the instance where you create it. It lets you
synchronize saved places, vehicles, and parking, connect a personal timeline,
and manage a review signing key. You can browse the map without an account.

Open the account control and choose **Sign in** or **Create account**. Complete
any email verification requested by the instance. External sign-in providers
appear only when the operator has configured them; using one redirects your
browser to that provider.

OpenMapX queues verification, password-reset and email-code messages in memory.
A successful request does not confirm delivery. If the server restarts before
delivery, request another message. If mail still does not arrive, check spam folders and
contact the instance operator. Account support and email delivery are managed by
that instance. Operators can check the application log for the mail provider,
error class and available status codes. The failure entry omits message content
and recipient addresses.

## Manage sign-in and recovery

Open your account menu and choose **Account settings**. Depending on your
account's sign-in methods, you can change your name, email, and password, manage
linked providers, add passkeys, and set up two-factor authentication.

When enabling two-factor authentication, complete the authenticator verification
and store the backup codes somewhere safe. Passkeys depend on your browser,
device, and credential provider. Keep a working recovery method before removing
an existing sign-in method.

Changing your email, adding or removing a passkey, connecting a new provider,
disconnecting one, and deleting the account need a recent sign-in. If your last
sign-in is older than ten minutes, OpenMapX asks you to sign in again and then
repeat the change. With two-factor authentication on, sign in with your password
and second factor; a passkey or provider sign-in is not enough for these
changes. After an email change, the previous address receives a short notice
that the address was changed.

If you administer an instance and have two-factor authentication enabled,
signing in through OpenStreetMap or Mapillary gives you ordinary account
access only. This also applies when the session has no recorded sign-in method,
and to a session that signed in with a password before you enabled two-factor
authentication.
The mobile app keeps the browser session and its sign-in method.
For administration, including managed OAuth client changes, sign in with your password and second factor
or use a passkey. Actions that require a fresh password and second factor
still require both.

Account authentication and review-key protection are separate. Resetting your
OpenMapX password does not recover a forgotten Mangrove signing-key passphrase.
See [Reviews](./reviews.md) for key export and recovery limits.

## Request a copy of your data

1. In **Account settings**, find **Your data and access request**.
2. Choose **Download my data**. If you have not signed in within the last few
   minutes, OpenMapX asks you to sign in again, including any second factor,
   and then continues the download.
3. The archive is created on demand and downloaded straight to your device.
   Nothing is kept on the server, so you can download again at any time.
   One download per account runs at a time; a second one started while the
   first is still running is refused until it finishes. A download that
   stalls is ended and can be started again.
   Installed extensions that keep data about you add their answer under
   `extensions/` in the archive. An extension that could not be asked is
   listed in the README under "Extensions that could not be asked" with the
   reason; the operator is asked to provide that data, and the request stays
   open until they have.
4. The request stays listed with its status and response deadline. Some
   sources can only be checked by the operator; the archive's report names
   them, and the request is completed once the operator has checked them.

The request covers controller-held data and connected sources according to the
instance's collection and review process. Check the archive's completeness and
source information; an unavailable connected source is not proof that it holds
no data. Secret material, such as passwords and private signing keys, is excluded.
Use a feature's dedicated credential-backup process when needed.

**Withdraw request** ends an active request; it is recorded as completed at
your request.

**Download browser data** is a separate local export. It covers the supported
data held by this browser, not every device, the server database, or arbitrary
browser storage. Keep downloaded archives private: they can contain personal
locations and account information.

If the privacy team supplies a case reference for an assisted request, use
**Link an assisted request** and complete the requested account sign-in. Contact
the operator through the instance's privacy details if the request needs help.

## Delete your account

Before deleting the account:

- Download any data and saved-place lists you want to keep.
- Delete Mangrove reviews you want removed while you still control the signing
  key, or export the key so you can manage those public reviews later.
- Handle a connected Dawarich account and its location history directly with
  Dawarich. Deleting the OpenMapX connection does not delete that source account.

In **Account settings → Danger zone**, choose **Delete account**, read the
warning, and confirm. If your last sign-in is older than ten minutes, sign in
again when asked and then repeat the deletion. Deletion removes the
OpenMapX account and its associated sign-in data, saved content, shares,
vehicles, parking, timeline connection, settings, and review signing key.
This data in OpenMapX itself is deleted immediately. Data that installed
extensions keep about you is erased by each extension, usually at once, and
otherwise as soon as that extension runs again; the operator is told while an
erasure is waiting. If an installed extension keeps the account from being
deleted, the app says so and the account stays unchanged; the operator has
been told. The operation cannot be undone through OpenMapX. Privacy-case records can be
retained under the instance's request-handling and retention process; account
deletion does not necessarily close an active request. Contact the operator if
one is still pending.

After the server confirms deletion, the app attempts to clear this browser's
query data, offline packages, caches, and local storage. Check site storage on a
shared device if cleanup fails. Files already downloaded outside the app and
data on other devices require separate removal.

Public OpenStreetMap contributions and Mangrove reviews are held by those
services and remain subject to their processes. Existing backups can retain
deleted OpenMapX data until the operator's retention period expires; live
account deletion does not rewrite those snapshots.

## Who can read synchronized data

Ordinary account content is stored on the instance's server and is not
end-to-end encrypted. The server and an operator with database access can read
it. Server-held credential encryption, encrypted review-key modes, and passkey
authentication protect different things; they do not encrypt all account content.

Read the instance's privacy page for its operator, sources, retention, and
contact information. The [user-data trust model](../developer/user-data-trust-model.md)
describes the implementation boundary. Operators should follow
[Data-subject requests](../administration/data-subject-requests.md) and
[User erasure](../administration/user-erasure.md).
