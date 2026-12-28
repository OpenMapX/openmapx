---
title: Accounts and your data
description: Manage sign-in, request a copy of your data, and understand account deletion.
---

# Accounts and your data

An OpenMapX account belongs to the instance where you create it. It lets you synchronize saved places and vehicles, connect a personal timeline, and manage a review signing key. You can browse the map without an account.

[Parking pins](./vehicles-and-parking.md#how-the-data-is-protected) stay in the browser where you save them. Clear them before sharing the device. Signing out or changing accounts leaves running guidance in place and ends [sharing your arrival](./directions.md#share-your-arrival). After a reload, the browser discards a [saved navigation session](./offline-maps.md#offline-navigation) if the account or sign-in state has changed.

## Who can read synchronized data

The server and anyone with database access can read your saved places, notes and other synchronized content. OpenMapX does not encrypt this data end to end. Passkeys and encryption of credentials or review keys protect those items only.

Check the instance's privacy page for recipients, retention and operator contact details. Review [search history and cloud processing](./search.md#privacy-and-consent), [offline copies of saved places](./saved-places.md#lists-and-labels) and [recent map data](./offline-maps.md#recent-map-data) separately on each device. See [how OpenMapX protects account data](../developer/user-data-trust-model.md) for technical details.

## Manage sign-in and recovery

Choose **Sign in** or **Create account**. An external sign-in method takes you to the provider's site. If you cancel there, OpenMapX brings you back to the page you came from.

A new account may need a confirmed email address first. The link in the confirmation message is valid for one hour. If the message does not arrive, check your spam folder. For a new one, sign in with your email address and password and choose **Send a new message**. The notice for an expired link offers the same. If a password reset code does not arrive, request another one with **Forgot password?**. Contact the operator if you still cannot sign in.

Open your account menu and choose **Account settings**. Depending on your account's sign-in methods, you can change your name, email, and password, manage linked providers, add passkeys, and set up two-factor authentication.

When enabling two-factor authentication, complete the authenticator verification and store the backup codes somewhere safe. Passkeys depend on your browser, device, and credential provider. Keep a working recovery method before removing an existing sign-in method.

An account created with OpenStreetMap or Mapillary has no email address and no password. To sign in without the provider, choose **Add email address** and confirm the address with the code you receive. Then choose **Set a password** and enter the code from the second message. This signs you out on all devices, so sign in again with the new password. You can then set up two-factor authentication too.

Changing your email, adding or removing a passkey, connecting a new provider, disconnecting one, and deleting the account need a recent sign-in. If your last sign-in is older than ten minutes, OpenMapX asks you to sign in again and then repeat the change. With two-factor authentication on, sign in with your password and second factor; a passkey or provider sign-in is not enough for these changes. After an email change, the previous address receives a short notice that the address was changed. Changing your password signs out your other devices.

### Sign out another device

If you lost a phone or used a shared computer, open **Account settings** and find **Signed-in devices**. It lists where your account is signed in, newest first, and marks the device you are using. Choose **Sign out** next to a device, or **Sign out all other devices** to keep only this one. To end the sign-in you are using, choose **Sign out** in the account menu. If that fails, OpenMapX says that you are still signed in. Your review key is locked by then, but try again before you leave a shared computer.

- The names come from what each browser reports. A tablet can appear as a computer, and OpenMapX shows **Unknown device** when it does not recognize the browser or system. Compare the sign-in time if you are unsure.
- If you signed in to the mobile app through a browser, the app and that browser share one entry under the browser's name. Signing it out ends both.
- **Opened by an administrator** marks a session in which an administrator of the instance uses your account, for example for support. You can end it like any other.
- OpenMapX also withdraws the access that connected services got through that sign-in, except long-term access you granted them. A service such as Dawarich keeps its own sign-in on the device, so sign out there as well.
- Data already stored on the device, such as offline maps, is not deleted.

If somebody may know your password, change it as well.

Administrators have [additional sign-in requirements](../administration/users-and-access.md#two-factor-authentication).

Account authentication and review-key protection are separate. Resetting your OpenMapX password does not recover a forgotten Mangrove signing-key passphrase. See [Reviews](./reviews.md) for key export and recovery limits.

## Request a copy of your data

1. In **Account settings**, find **Your data and access request**.
2. Choose **Download my data**. If prompted, sign in again with any required second factor. The download continues automatically.
3. Open the archive's README. Check which sources responded and look under `extensions/` for data held by installed extensions. The operator must follow up on missing responses and sources that require manual checks. An unavailable source may still hold data.
4. Check the request status and response deadline in **Account settings**. The request stays open until the operator completes any outstanding checks.

The server creates a new archive for each download. It retains the request record without a reusable copy of the archive. Wait for one download to finish before starting another. If a download times out, try again. The phone app [saves archives of up to 50 MB](../overview/using-openmapx.md#save-files-from-the-phone-app).

The archive includes your timeline connection details if you connected [Dawarich](./personal-timeline.md). The operator handles managed location history separately. For a timeline on another instance, contact that service directly.

The archive excludes passwords and private signing keys. [Back up a local review key separately](./reviews.md#advanced-encrypted-local-signing).

**Withdraw request** ends an active request; it is recorded as completed at your request.

**Download browser data** is a separate local export. It covers the supported data held by this browser, not every device, the server database, or arbitrary browser storage. Keep downloaded archives private: they can contain personal locations and account information.

If you asked the operator for your data in another way and they recorded the request for your account, you can still choose **Download my data**. The fresh sign-in proves your identity and the download counts for that request. Contact the operator through the instance's privacy details if the request needs help.

## Delete your account

**Account deletion cannot be undone.** Download any data and lists you need. Public OpenStreetMap edits and Mangrove reviews remain with those services. Remove unwanted reviews while you can still sign them. To manage reviews later, keep access to the Mangrove signer or [export your local key](./reviews.md#advanced-encrypted-local-signing). Manage location history in Dawarich separately.

Choose **Account settings → Danger zone → Delete account** and confirm. If your last sign-in was over ten minutes ago, sign in again and repeat the deletion.

OpenMapX immediately removes the account, sign-in data, saved content, shares, vehicles, timeline connection, settings and review key. If an extension blocks deletion, the app reports the problem and leaves the account unchanged. Otherwise, each extension erases its data immediately or when it next runs. The operator receives notice of any pending erasures.

The instance may keep privacy-case records and existing backups until their retention periods expire. Contact the operator about any open requests. [Operator instructions for data requests and erasure](../administration/data-subject-requests.md) explain what happens during recovery.

After the server confirms deletion, the app attempts to clear this browser's query data, offline packages, caches, and local storage. Check site storage on a shared device if cleanup fails. Files already downloaded outside the app and data on other devices require separate removal.
