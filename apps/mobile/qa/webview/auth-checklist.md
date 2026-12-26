# WebView authentication qualification

Run the verified callback checks with the build’s default server selected. Adding a server does not extend the app’s link associations. Use a second HTTPS server on a different host for the isolation checks.

- [ ] On the added server, test email, password and TOTP inside the web view. Request provider sign-in, provider linking and passkey creation. Expect `auth.result` with `unsupported` and no system browser or custom-scheme fallback.
- [ ] Return to the default and verify that the added server’s session is not reused. Start a verified sign-in there. Reload the requesting page before the browser returns. Expect no result or code exchange on the replacement page.
- [ ] With the added server selected, open a verified callback link for the default host. Check that the added page receives neither a deep link nor a sign-in result. Keep codes, verifiers and state out of logs.

- [ ] On a physical Pixel and iPhone, [remove and re-add the signed-in server](./storage-checklist.md#remove-a-server-and-clear-website-data). Verify an unrelated server stays signed in. Repeat with **Clear all website data** in debug and check both servers require sign-in after relaunch. Check the WebView session separately from system-browser sign-in.

Virtual runs can exercise URL construction, state matching, code consumption,
expiry and failures through a composed test build. Real authenticators, provider
consent, signed-app associations and lifecycle behavior need physical evidence.

Record the runtime versions with each run. A pass on one WebView build says
nothing about another.

```
Date:
iOS simulator (version / device):
Android emulator (API level / device):
App version / build:
Web build id (from the handshake):
```

## Virtual-device cases

Run these on a local Release-configuration build after the dispatcher and browser
adapter are composed. They are blocked in the current production composition.

### The happy path

- [ ] Tap a sign-in action that routes to the system browser. Confirm a real
      browser opens with its system authentication UI and visible origin.
- [ ] Confirm the URL is exactly `https://<compiled origin>/mobile-auth` with
      `purpose`, `state`, `code_challenge` and `code_challenge_method=S256`, and
      nothing else.
- [ ] Complete sign-in in the browser. Confirm the redirect goes to
      `https://<compiled origin>/mobile-auth/callback`, carries only `code` and
      `state`, and is taken over by the app rather than loaded in the browser.
      This needs the deployment's well-known settings to list the build's
      identifier and signing identity; development builds use the `.dev`
      identifier (see Mobile store operations, "Verified links").
- [ ] With the identifier removed from those settings, confirm the browser shows
      the "Return to the app" page and the app reports a cancellation once the
      browser is closed.
- [ ] On an iOS version below 17.4, confirm no browser opens, the dialog explains
      that iOS 17.4 or later is needed, and provider and passkey sign-in turn off.
- [ ] Confirm the app returns to the foreground and the WebView shows a signed-in
      session without a further prompt.
- [ ] Confirm the session survives a WebView reload.

### What must not be in the URL

- [ ] Inspect the callback URL. It must contain no token, no session identifier,
      no email address, and no PKCE verifier.
- [ ] Inspect the `/mobile-auth` URL. It must contain no token and no verifier.

### Cancellation and failure

- [ ] Dismiss the system browser without signing in. Confirm the app reports a
      cancellation and no session appears.
- [ ] Sign in, then background the app before the redirect completes. Return.
      Confirm either completed sign-in or a clean failure, with no stuck spinner.
- [ ] Kill the app mid-attempt and relaunch. Confirm no attempt is resumed and
      the user is asked to sign in again.
- [ ] Reload the WebView between the callback and the exchange. Confirm the
      attempt is abandoned rather than retried.

### Hostile callbacks

Deliver these with `xcrun simctl openurl` / `adb shell am start` while an attempt
is in flight. Use the compiled origin for the build. Each invalid callback must fail without
establishing a session. Record whether the browser adapter ignores it or returns
a clean failure; the session helper itself returns `failed` for a mismatched URL.

- [ ] `https://openmapx.com/mobile-auth/callback` with a different `state`.
- [ ] `https://openmapx.com/mobile-auth/callback` with no `state`.
- [ ] `https://openmapx.com/mobile-auth/other?code=…&state=…`.
- [ ] `https://openmapx.com.example.test/mobile-auth/callback?code=…&state=…`.
- [ ] `openmapx://auth/callback?code=…&state=…`, the former custom-scheme callback.
- [ ] The same valid callback delivered twice.

### Replay and expiry

- [ ] Capture a valid callback code. Redeem it. Confirm a second redemption
      fails and no second session is created.
- [ ] Hold a callback for over two minutes before redeeming. Confirm it fails.
- [ ] Confirm every failure above produces the same user-visible message: the UI
      must not tell the user which part was wrong.

### What stays in the WebView

- [ ] Email + password sign-in runs in the WebView with no browser opening.
- [ ] Email verification and email OTP run in the WebView.
- [ ] TOTP entry and backup codes run in the WebView.
- [ ] Password reset runs in the WebView.
- [ ] With a sign-in older than ten minutes, deleting the account, changing the
      email and adding a passkey each ask to sign in again and then repeat the
      change. A passkey or provider re-sign-in through the system browser
      returns to the app, and the change succeeds when repeated.

### Account changes in the system browser

- [ ] In account settings, connect OpenStreetMap and Mapillary and add a passkey.
      Confirm the page names the signed-in account, returns to itself after the
      provider's consent page, and that the app shows the change after
      **Continue to the app** and after closing the browser instead.
- [ ] Sign in to a different account in the system browser and repeat. Confirm the
      app stays signed in to its own account and reports that nothing was connected.
- [ ] Choose **Improve this place** with an account that has not allowed notes or
      edits. Allow one of them in the browser. Confirm OpenStreetMap's consent page
      lists only that permission and that the app continues after the return without
      a reload. Allow the other one too and confirm that both stay allowed. Return
      without allowing any and confirm the app says so.
- [ ] Refuse the consent at OpenStreetMap. Confirm the browser returns to the page,
      which reports the failure and offers another attempt.

### Platform-specific offerings

- [ ] iOS build: no third-party identity provider is offered as a way to sign in
      or create an account. Confirm by inspecting the sign-in dialog.
- [ ] iOS build: after signing in with email, linking and unlinking OSM and
      Mapillary is available in account settings.
- [ ] Android build: only the reviewed providers appear, and each opens the
      system browser rather than an embedded view.

<a id="old-shells"></a>

### Incompatible shells

- [ ] Use a protocol fixture whose advertised range does not include protocol 5. Confirm
      an update is required and no `auth.open` transfer is attempted.
- [ ] Confirm no embedded OAuth attempt is made as a fallback. Earlier versions cannot negotiate with this build.

### Storage hygiene

- [ ] After sign-in, trigger a WebView load failure and tap **Review diagnostics**.
      Confirm no cookie, session token, one-time token, callback code, verifier,
      coordinates or session identifier appears. Close the report and confirm no
      share sheet appeared.
- [ ] Reopen the preview, tap **Share report** and cancel at the system chooser.
      Repeat with a controlled local recipient. Compare the received text with
      the preview and verify that neither path created an export file.
- [ ] Inspect the app's SQLite database for auth cookies, tokens, callback codes and verifiers. Confirm none persisted. Navigation records can contain trip IDs and coordinates while active.
- [ ] Confirm the command-dedupe table contains no `auth.open` entry:
      an auth attempt is memory-only and must not survive a restart.

## Pending volunteer-beta cases

Keep physical acceptance open until a volunteer tests the signed candidate.
Virtual fixtures can exercise some of these conditions but do not establish the
complete hardware/provider flow.

- [ ] Create and use passkeys with a real authenticator, including cancelled
      biometrics, a passkey synced from another device and an NFC security key
      where supported.
- [ ] Complete each reviewed provider's real consent flow with the release
      identifier and system browser.
- [ ] Verify App Links/Universal Links against deployed associations and the
      signed installed app.
- [ ] Check existing Safari/Chrome sessions and different default browsers.
- [ ] Background the app under memory pressure mid-attempt and record recovery.
