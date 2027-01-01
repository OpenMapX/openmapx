import Link from "@mui/material/Link";
import Typography from "@mui/material/Typography";
import { safeHref } from "@openmapx/core/utils/format";
import { IntegrationPrivacyNotices, IntegrationRetentionItems } from "./IntegrationPrivacyNotices";
import {
  Contact,
  MailProvider,
  type PolicyProps,
  Recipients,
  Section,
  withDisabledNotices,
} from "./Policy";
import { privacyTitles } from "./sections";

export default function PrivacyContent(props: PolicyProps) {
  const { legal, disclosures } = props;
  const {
    hostingProvider,
    hostingLocations,
    supervisoryAuthority,
    supervisoryAuthorityUrl,
    backupTarget,
  } = legal;
  const notices = withDisabledNotices(props);
  const T = privacyTitles("en");
  return (
    <>
      <Typography variant="h4" component="h1" sx={{ fontWeight: 700, mb: 1 }}>
        Privacy Policy
      </Typography>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 4 }}>
        Last updated: January 1, 2027
      </Typography>
      <Section title={T.controller}>
        <Contact legal={legal} locale="en" />
      </Section>
      <Section title={T.overview}>
        <p>
          You can browse the map, search and plan routes without an account. Even then, requests
          reveal your IP address and can reveal where you are, where you plan to go or what you are
          interested in. Avoid putting names or sensitive details into searches and public
          contributions.
        </p>
        <p>
          This policy covers this OpenMapX server and the website and mobile apps when connected to
          it. If you choose a different server, check its operator’s policy. The core apps do not
          use advertising trackers or sell your data.
        </p>
        <p>
          To provide the service you request, we process the necessary inputs for map queries,
          navigation, account features, sharing and publication (Art. 6(1)(b) GDPR). Without them
          the relevant function cannot work. Optional choices, security measures and legal
          obligations are explained below. We make no solely automated decisions with legal or
          similarly significant effects on you.
        </p>
      </Section>
      <Section title={T.hosting}>
        <p>
          {hostingProvider && <>Our host is {hostingProvider}. </>}
          {hostingLocations && <>Hosting locations include {hostingLocations}. </>}Our servers
          receive IP addresses, time, requested resources and browser or app details to deliver
          responses. Queries can contain map areas, addresses, identifiers, times and route
          preferences.
        </p>
        <p>
          To prevent abuse, diagnose faults and keep the service available (our legitimate interests
          under Art. 6(1)(f) GDPR), we limit requests and log technical events. Errors can include
          request details. Persisted API warnings and errors are retained for{" "}
          {legal.serverLogRetentionDays} days. Separate proxy, container and hosting logs are
          covered in section 9.
        </p>
      </Section>
      <Section title={T.geolocation}>
        <p>
          <strong>On the web.</strong> If you allow location access, the map can obtain your
          position on opening, including when permission was granted earlier. It can keep following
          you. Centring, nearby searches, map tiles, directions and automatic rerouting may reveal
          your position to this server and relevant providers. You can enter a place manually. To
          resume navigation, the browser can keep one route for up to 24 hours.
        </p>
        <p>
          <strong>In the mobile app.</strong> Navigation you start uses location continuously,
          including in the background or with the screen locked if permitted. Progress and transit
          alerts run on the device. Route requests, updates and replanning can send stops and your
          current position. To resume an interrupted trip, the device keeps the current session and
          last accepted position until navigation ends, with a 24-hour expiry.
        </p>
        <p>
          <strong>Sharing your arrival.</strong> If you share your arrival during navigation, your
          device sends your position, destination, means of transport and arrival time to this
          server about every 20 seconds, until the trip ends or you stop sharing. Anyone with the
          link can see and copy them, together with the name of your account. We hold only the
          latest state, in memory and for up to one hour after the last update, and write it to no
          database and no backup. If your device loses its connection, your last position stays
          visible for up to one hour.
        </p>
        <p>
          Location and microphone access are optional (consent, Art. 6(1)(a) GDPR). Stop navigation
          or revoke permission in browser or system settings. With foreground access alone, guidance
          can pause when the screen locks.
        </p>
        <p>
          <strong>Voice.</strong> Your browser may send audio to its speech service. The mobile app
          uses on-device recognition where supported on iOS and Android 13 or later. Search receives
          the transcript like typed text. Your system’s voice engine may use a network service to
          read directions aloud.
        </p>
      </Section>
      <Section title={T.accounts}>
        <p>
          For sign-in and sync we store your account ID, name, email or provider identifier,
          password hash where applicable, sessions with IP and browser details, and any
          second-factor or recovery credentials. You can use an authenticator app. We receive
          passkey identifiers and public keys. Your credential manager may sync private keys across
          devices.
        </p>
        <p>
          Where available, signing in with{" "}
          <Link href="https://osmfoundation.org/wiki/Privacy_Policy">OpenStreetMap (UK)</Link> or{" "}
          <Link href="https://www.mapillary.com/privacy">
            Mapillary (Meta Platforms Ireland, or Meta Platforms, Inc. for UK and South Korean
            residents)
          </Link>{" "}
          opens that provider in your browser. It sees your connection and authorization request. We
          receive an ID and public profile details such as name and image, generate an internal
          email placeholder and store provider tokens encrypted until you unlink or delete the
          account. Mobile sign-in can exchange a single-use code valid for two minutes for an app
          session.
        </p>
        <p>
          <strong>Saved data.</strong> We can read synchronized lists, places, labels, notes,
          vehicle profiles and saved trips, including stops, coordinates, times and routing
          preferences. Anyone with a share link can read and copy a snapshot or the current live
          list, including addresses and locations but not your notes. Anyone with an invitation link
          sees the name of the list and of your account. The account that accepts the invitation can
          read the current list in the same way until one of you ends the access, and you see its
          name. Revoking a link or ending the access cannot recall copies.
        </p>
        <p>
          <strong>Personal Timeline.</strong> If you connect Dawarich, we keep the server address,
          connection details and encrypted API key until you disconnect or delete your account. We
          request the chosen day and time zone and temporarily process visits, journeys and route
          geometry for display, outside shared caches. Recording and history remain in Dawarich.
        </p>
        <p>
          An external server you choose has its own operator and rules. For Dawarich managed by us,
          single sign-on sends your account ID, name and email. The separate history can survive
          disconnection, disabling the service and OpenMapX account deletion. Manage it in Dawarich
          or contact us about access and erasure.
        </p>
      </Section>
      <Section title={T.reviews}>
        <p>
          When you ask us to upload a photo or publish a review, we process the data needed to carry
          out that request (Art. 6(1)(b) GDPR). You confirm each upload separately and choose the
          licence for your review.
        </p>
        <p>
          Where reviews are available, we send the place location to{" "}
          <Link href="https://mangrove.reviews/terms">
            Mangrove (Open Reviews Association, Switzerland)
          </Link>{" "}
          to retrieve them. If you choose the shared signer, Mangrove holds your key and can sign
          for you. We relay your session token and content. Your chosen sign-in service supplies an
          account ID and display name to Mangrove. The tab stores the token (normally valid for 24
          hours) and can restore a reconnect draft for one hour. For local signing, we keep your
          public key, encrypted private key and unlock settings until replacement, removal or
          account deletion.
        </p>
        <p>
          <strong>Confirmed uploads are public immediately, even if you abandon the review.</strong>{" "}
          Re-encoding removes embedded photo metadata. Faces, signs and other visible details
          remain. Publishing links your public key, displayed nickname, server, place, rating, text
          and optional details and images under the licence you choose. People can connect posts by
          key.
        </p>
        <p>
          Keep signing access to delete reviews. Delete them before removing a key or signer
          account. Deleting your OpenMapX account does not retract posts. Shared photos, responses
          and copies held by others can remain.
        </p>
      </Section>
      <Section title={T.osmContributions}>
        <p>
          With separate write permission, we send your edits or notes, place or element reference,
          location and changeset details to OpenStreetMap. Your linked identity and contributions
          can remain in public history after unlinking or deletion here. To prevent duplicate
          submissions, locks last two minutes and successful result references last 24 hours.
        </p>
      </Section>
      <Section title={T.extensions}>
        <IntegrationPrivacyNotices
          integrations={notices}
          incomplete={props.integrations === null || !legal.runtime}
          locale="en"
          empty="No additional extension notices are listed."
          unavailable="Extension details could not be loaded. Please reload this page."
        />
      </Section>
      <Section title={T.thirdParty}>
        <p>
          Depending on the feature, we send the relevant part of a request to the services below. A
          direct connection also exposes your IP address and browser details. The operator may also
          run or commission separate search, routing and map servers that process these inputs. A
          server request can identify the area or place even when the provider sees our server’s IP.
          Open a group for the data sent. See <Link href="/terms">Terms</Link> for source credits,
          including locally processed datasets.
        </p>
        <p>
          When you follow a booking, ride, flight or delivery link, the selected site receives your
          connection details and may receive prefilled coordinates, stops, dates or party size. Its
          own policy applies.
        </p>
        <Recipients {...props} locale="en" />
      </Section>
      <Section title={T.cookies}>
        <p>
          We use cookies and device storage for sign-in, security, language, chosen settings,
          offline downloads and the features you request. In Germany, strictly necessary storage and
          access for transmission or a service you explicitly request fall under § 25(2) TDDDG.
          Optional storage relies on consent (§ 25(1) TDDDG and, for personal data, Art. 6(1)(a)
          GDPR).
        </p>
        <ul>
          <li>
            <strong>Device choices.</strong> Search history (including destinations), the last map
            view and offline saved places are off until enabled. Switch each off in Settings to
            remove its copy. Optional recent map data can reveal viewed areas. Landmark cells last
            up to 7 days and models up to 30. You can clear them in Storage.
          </li>
          <li>
            <strong>Shared devices.</strong> Others can see the offline copy of lists, coordinates,
            labels and notes while offline or while sign-in is checked. Confirmed sign-out removes
            it. Parking pins, timers, notes and preferences can survive sign-out. Remove them or
            clear site data. The history, map view and offline settings apply to this browser,
            including later sign-ins. Sharing or routing to a pin sends its location.
          </li>
          <li>
            <strong>Storage of installed extensions</strong> in localStorage and IndexedDB (
            <code>openmapx:ext:&lt;id&gt;</code>, index{" "}
            <code>openmapx:extensions:storage-owners</code>) can be shared across accounts. It is
            normally deleted when you delete your account in this browser.
          </li>
          <li>
            <strong>Service Worker cache.</strong> Public app assets, fonts and local tiles can
            remain. While you have downloaded areas, the browser and the Android app also keep a
            copy of OpenMapX without account data. Local tiles expire after 30 days and extension
            files (<code>openmapx:integration-files</code>) after 30 days without use. Downloads can
            survive sign-out. Remove areas separately on each device and for each server in the app.
            Browser cleanup after account deletion can fail and cannot clear other devices.
          </li>
        </ul>
      </Section>
      <Section title={T.caching}>
        <p>
          For speed and to limit upstream requests (Art. 6(1)(f) GDPR), we reuse results such as
          routes, places and weather. Cache keys or results can reflect queries and coordinates.
          Many expire within minutes to 48 hours, some after a week. Public datasets can stay
          longer.
        </p>
      </Section>
      <Section title={T.email}>
        <p>
          For account and security messages we use your email address and message content. We handle
          support correspondence to fulfil requests or resolve issues in our legitimate interest
          (Art. 6(1)(b) or (f) GDPR), until resolved, subject to legal retention and claims.
        </p>
        <MailProvider disclosures={disclosures} locale="en" />
      </Section>
      <Section title={T.rights}>
        <p>
          Contact us for access, correction, erasure, restriction or portability where applicable
          (Arts. 15–20 GDPR). Withdraw consent at any time using the same settings or by contacting
          us. Earlier lawful processing remains unaffected.
        </p>
        <p>
          <strong>
            Right to object (Art. 21 GDPR). You may object to processing based on legitimate
            interests for reasons relating to your particular situation. We must stop unless
            compelling overriding grounds or legal claims justify continuing.
          </strong>
        </p>
        <p>
          You may complain to a supervisory authority, particularly where you live, work or believe
          a violation occurred (Art. 77 GDPR).{" "}
          {supervisoryAuthority && (
            <>
              Our authority is{" "}
              <Link href={safeHref(supervisoryAuthorityUrl)}>{supervisoryAuthority}</Link>.
            </>
          )}
        </p>
        <p>
          In account settings, <strong>Download my data</strong> streams an archive after fresh
          sign-in. We do not retain the completed archive. Download selected browser data
          separately. Ask us about managed history, backups and records missing from the archive.
          See <Link href="/delete-account">Delete account</Link>.
        </p>
      </Section>
      <Section title={T.retention}>
        <p>
          We keep accounts and synchronized items until you delete them. The following periods apply
          to separate records. Scheduled cleanup may run later. An open privacy request can preserve
          relevant records until closure.
        </p>
        <ul>
          <li>
            <strong>Privacy requests.</strong> We process identification, verification,
            correspondence and case records to comply with our obligations (Art. 6(1)(c) and Arts.
            12–23 GDPR). Case records are kept for {legal.dsarCaseRetentionDays} days after closure
            for accountability and defence of claims (Art. 6(1)(f)).
          </li>
          <li>
            <strong>Sessions, sign-in confirmations and connected app tokens</strong> are deleted 30
            days after they expire.
          </li>
          <li>
            <strong>Share links</strong> last until revocation or account deletion. A dated link is
            deleted 30 days after it expires.
          </li>
          <li>
            <strong>Access to a shared list</strong> lasts until either account ends it, or until
            the list or either account is deleted.
          </li>
          <li>
            <strong>Offline package records</strong> last until removal or account deletion.
            Restored orphan records are eligible for deletion after 30 days.
          </li>
          <li>
            <strong>Receipts of administrative changes</strong> are deleted one year after the
            change, except the latest for each account and integration until superseded.
          </li>
          <li>
            <strong>Administrator activity log</strong> entries, including IP and browser, are
            deleted after {legal.auditLogRetentionDays} days.
          </li>
          <li>
            <strong>Records of disclosures</strong> are deleted after three years.
          </li>
          <IntegrationRetentionItems integrations={notices} locale="en" />
          <li>
            <strong>Backups</strong> are kept for up to {legal.backupRetentionDays} days and used
            only to recover from failure. Recently deleted data may remain in backups until they
            expire. This instance deletes each backup when that period ends.{" "}
            {backupTarget && (
              <>
                {backupTarget.encrypted === null
                  ? `The configured destination for off-host copies is ${backupTarget.label}.`
                  : `Off-host backup files stored with ${backupTarget.label} are ${backupTarget.encrypted ? "encrypted" : "not encrypted"}.`}{" "}
                The storage provider's expiry rule should apply the same retention period to any
                copies.{" "}
              </>
            )}
            On restore we replay a pseudonymous erasure journal. For questions contact{" "}
            {legal.dataRequestEmail}.
          </li>
        </ul>
      </Section>
      <Section title={T.security}>
        <p>
          We restrict access and use audit records and backups to protect accounts, investigate
          misuse and restore service (Art. 6(1)(f) GDPR). Use HTTPS and protect your device and
          share links. Account sync is not end-to-end encrypted.
        </p>
      </Section>
      <Section title={T.children}>
        <p>
          The service is intended for a general audience. Where a child needs parental authorization
          for consent, a parent or guardian must provide it. Contact us if you believe a child’s
          data was collected improperly.
        </p>
      </Section>
      <Section title={T.changes}>
        <p>
          We publish updates here and will draw attention to material changes before they take
          effect. We will ask again if a new use requires fresh consent.
        </p>
      </Section>
    </>
  );
}
