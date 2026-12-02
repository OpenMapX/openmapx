import Box from "@mui/material/Box";
import Link from "@mui/material/Link";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import type { Disclosure, IntegrationMetadata } from "@openmapx/core/api-contracts";
import { sectionSlug } from "@openmapx/core/legal";
import type { PublicLegalConfig } from "@openmapx/core/server-api";
import { emailCountryName, emailTransferNote } from "../emailDisclosure";
import { generatePrivacySectionsFromManifests } from "../generateLegalSections";
import { privacyTitles } from "./sections";

export default function PrivacyContent({
  integrations = [],
  disclosures = [],
  legal,
}: {
  integrations?: IntegrationMetadata[];
  disclosures?: Disclosure[];
  legal: PublicLegalConfig;
}) {
  // Every published fact comes from the API, which resolves environment,
  // administration settings and defaults in one place.
  const {
    name,
    street,
    postalCode,
    city,
    country,
    dataRequestEmail: email,
    hostingProvider,
    hostingLocations,
    supervisoryAuthority,
    supervisoryAuthorityUrl,
    serverLogRetentionDays,
    backupRetentionDays,
    auditLogRetentionDays,
  } = legal;
  const T = privacyTitles("en");

  return (
    <Box>
      <Typography variant="h4" component="h1" sx={{ fontWeight: 700, mb: 1 }}>
        Privacy Policy
      </Typography>
      <Typography
        variant="body2"
        sx={{
          color: "text.secondary",
          mb: 4,
        }}
      >
        Last updated: December 2, 2026
      </Typography>
      <Section title={T.controller}>
        <Typography>
          The controller responsible for data processing on this website within the meaning of the
          General Data Protection Regulation (GDPR) is:
        </Typography>
        <Typography sx={{ mt: 1 }}>
          {name}
          <br />
          {street}
          <br />
          {postalCode} {city}, {country}
          <br />
          Email: <Link href={`mailto:${email}`}>{email}</Link>
        </Typography>
        <Typography sx={{ mt: 1 }}>
          We are not legally required to appoint a Data Protection Officer and have therefore not
          designated one. For any data-protection matters, you can reach us at the email address
          above.
        </Typography>
      </Section>
      <Section title={T.overview}>
        <Typography>
          OpenMapX is an open-data mapping platform. We are committed to minimizing the personal
          data we process. We do <strong>not</strong> use any analytics, tracking, or advertising
          services. We do not sell or share your personal data with third parties for marketing
          purposes.
        </Typography>
        <Typography sx={{ mt: 1 }}>Data processing occurs in the following contexts:</Typography>
        <ul>
          <li>
            <Typography>
              Providing the mapping service (map tiles, search, routing, isochrones, elevation
              profiles)
            </Typography>
          </li>
          <li>
            <Typography>
              Displaying third-party data layers (traffic, transit, air quality, natural disasters,
              hiking trails, street-level imagery, place photos, parking, fuel prices, EV charging,
              shared mobility)
            </Typography>
          </li>
          <li>
            <Typography>User account management (if you create an account)</Typography>
          </li>
          <li>
            <Typography>
              Publishing corrections you write to OpenStreetMap, if you use the contribution feature
              (see Section&nbsp;7)
            </Typography>
          </li>
          <li>
            <Typography>
              Passing on traffic and hazard reports you submit to OpenConditions, if you use that
              feature (see Section&nbsp;8)
            </Typography>
          </li>
          <li>
            <Typography>
              Optional, read-only display of personal location history from a Dawarich instance that
              you connect
            </Typography>
          </li>
          <li>
            <Typography>
              Client-side storage of preferences and saved places on your device
            </Typography>
          </li>
          <li>
            <Typography>Server-side caching for performance optimization</Typography>
          </li>
        </ul>
      </Section>
      <Section title={T.hosting}>
        <Typography>
          When you visit OpenMapX, your browser automatically transmits certain technical data to
          our server. This may include:
        </Typography>
        <ul>
          <li>
            <Typography>IP address</Typography>
          </li>
          <li>
            <Typography>Date and time of the request</Typography>
          </li>
          <li>
            <Typography>Browser type and version</Typography>
          </li>
          <li>
            <Typography>Operating system</Typography>
          </li>
          <li>
            <Typography>Referrer URL</Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          This data is processed to ensure the technical operation and security of the service. The
          legal basis is Art. 6(1)(f) GDPR (legitimate interest in providing a secure and functional
          service). Persisted OpenMapX application logs are automatically deleted after{" "}
          {serverLogRetentionDays} days. Reverse-proxy, container, and hosting logs follow the
          deployment operator&apos;s separately configured infrastructure policy.
        </Typography>
        {hostingProvider && (
          <Typography sx={{ mt: 1 }}>
            Our servers are hosted by {hostingProvider}, who processes data on our behalf and
            exclusively according to our instructions (data processor pursuant to Art.&nbsp;28
            GDPR). A data processing agreement is in place.
            {hostingLocations ? ` The data centers are located in ${hostingLocations}.` : ""}
          </Typography>
        )}
      </Section>
      <Section title={T.geolocation}>
        <Typography>
          OpenMapX may request your device&apos;s location only when you explicitly click the
          &quot;My Location&quot; button. Your browser will ask for permission before sharing this
          data. Location data is:
        </Typography>
        <ul>
          <li>
            <Typography>Used exclusively to center the map on your position</Typography>
          </li>
          <li>
            <Typography>Processed only in your browser (client-side)</Typography>
          </li>
          <li>
            <Typography>
              Not stored on our servers and not transmitted unless you actively use features that
              require coordinates (e.g., routing, nearby search, transit departures)
            </Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          You can start an access request in your account settings. We provide a human-readable
          explanation together with a separate machine-readable portable copy where Article 20
          applies. The archive is created when you download it, after a fresh sign-in, and sent
          straight to you; we do not store a copy. Connected Dawarich data is requested from that
          managed service when it is available; data held by independent controllers, off-host
          backups and browser-only data are explained separately rather than silently presented as
          complete.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          The legal basis is Art. 6(1)(a) GDPR (your explicit consent via the browser permission
          prompt).
        </Typography>
        <Typography sx={{ mt: 1 }}>
          If you separately enable Personal Timeline, historical visits, journeys, bounds and route
          geometry from your Dawarich account are processed to display the day you select. This is
          independent of the browser&apos;s live-location permission and can reveal past locations
          and movement patterns.
        </Typography>
        <Typography variant="subtitle1" sx={{ mt: 3, fontWeight: 600 }}>
          The installed mobile app
        </Typography>
        <Typography sx={{ mt: 1 }}>
          The OpenMapX app for iOS and Android behaves differently from the website in one respect
          that matters: while a navigation session <em>you started</em> is running, it uses your
          location continuously, including when the screen is locked or the app is in the
          background. That is what lets it keep guiding you when the phone is in your pocket.
        </Typography>
        <ul>
          <li>
            <Typography>
              <strong>It is only ever active during a trip you started.</strong> Planning a route
              and pressing Start is a deliberate action. Arriving, or ending navigation, stops it.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Those fixes stay on your device.</strong> Progress along the route, when to
              speak the next instruction, and whether you have left the route are all computed on
              the phone, against the route captured when you started.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Coordinates leave the device only when you ask for a route</strong> — when you
              request directions, and once more each time a reroute or a transit replan is needed
              because you left the route or missed a connection. They are used to answer that
              request and are not retained.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>There is no location history.</strong> The app keeps the current session and
              the latest accepted fix in local storage that is excluded from device backups, so a
              crash or a restart can resume the trip. Both are deleted when the session ends, and
              expire after 24 hours in any case.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>
                There are no analytics, no advertising identifier, no crash-reporting SDK, and no
                tracking of any kind.
              </strong>{" "}
              The app also has no remote push: the get-off alert for public transit is scheduled
              locally by your phone.
            </Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          You can grant foreground-only location instead. The app keeps working and tells you
          plainly that guidance pauses when the screen locks. You can revoke the permission at any
          time in system settings, and you can end navigation from the app at any time. Force-
          quitting the app also ends guidance — the operating system does not restart it for us.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          For public transit, the app fetches each ridden leg&apos;s stop list once before the
          journey starts and then counts stops on the device, so it still knows when you should get
          off underground. Speech is produced by your phone&apos;s own text-to-speech engine;
          nothing is sent anywhere to be spoken.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          Signing in with a third-party provider or a passkey opens your ordinary browser rather
          than an in-app one, so you can see the real address bar. The app never holds your session;
          it receives a single-use code, valid for two minutes, which is exchanged for a session
          inside the app.
        </Typography>
      </Section>
      <Section title={T.accounts}>
        <Typography>
          You can use OpenMapX without creating an account. If you choose to register, we process:
        </Typography>
        <ul>
          <li>
            <Typography>
              <strong>Name and email address</strong> — for account identification and communication
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Password</strong> — stored only as a cryptographic hash (never in plain text)
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Passkeys (WebAuthn)</strong> — if you register a passkey, a public-key
              credential is stored on our server; the private key never leaves your device. A
              passkey authenticates you but does not encrypt your saved places, routes, vehicle,
              parking, or Personal Timeline data
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Session data</strong> — authentication cookies to keep you signed in
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Saved places</strong> — if you save places while signed in, the place name,
              coordinates, and associated metadata are stored in our database so they can be
              synchronized across devices
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Vehicles and parked location</strong> — if you add a vehicle or save where you
              parked while signed in, the vehicle profile and the coordinates, address, note and
              expiry you entered are stored in our database so they synchronize across your devices.
              Nothing is recorded automatically; every entry is one you made. Only the current
              parked position per vehicle is kept — there is no parking history
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Mangrove review signing</strong> — the main connection flow uses Mangrove's
              shared signer. Mangrove holds your signing key and signs on your behalf. OpenMapX
              relays your signer session token and review content to{" "}
              <code>signer.mangrove.reviews</code> and receives your public signing identity. See
              Section&nbsp;6 for login and recipient details. Alternatively, you can choose an
              encrypted local ECDSA P-256 key. For local signing, our server stores the public key,
              encrypted private-key material and unlock-method metadata. Plaintext private-key
              storage is not supported. Local protection options are:
            </Typography>
            <ul>
              <li>
                <Typography>
                  <strong>Local passphrase</strong> — the private key is encrypted in your browser
                  with a passphrase you choose, using the audited{" "}
                  <Link
                    href="https://age-encryption.org/v1"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    age encryption
                  </Link>{" "}
                  format (scrypt key-stretching plus ChaCha20-Poly1305). We only ever see the
                  ciphertext.
                </Typography>
              </li>
              <li>
                <Typography>
                  <strong>Passphrase and/or WebAuthn passkey</strong> — you may additionally or
                  alternatively unlock the private key with one or more registered passkeys (e.g.
                  your phone&apos;s biometrics, a hardware security key). We store one
                  age-plugin-fido2prf identity string per passkey. That string encodes the
                  credential id, relying-party id and transport hint — it contains no secret
                  material.
                </Typography>
              </li>
            </ul>
          </li>
          <li>
            <Typography>
              <strong>Review content</strong> — if you submit a review, the content you provide
              (rating, free-text review, optional images, optional affiliations, optional experience
              context, place reference) is signed by the shared Mangrove signer or, when you choose
              local signing, in your browser. Our server then forwards the signed review to the
              Mangrove.reviews network. See Section&nbsp;6 below for the publication model.
            </Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          You may also sign in via third-party OAuth providers (OpenStreetMap, Mapillary). In that
          case, we receive your public profile information (name, profile picture URL) from the
          respective provider. Your browser is redirected directly to the selected provider during
          authorization, so that provider may receive your IP address and browser request metadata.
          We do not receive or store your password for these providers.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          The access and refresh tokens issued by these providers are stored encrypted at rest with
          this deployment&apos;s authentication secret and are refreshed as needed until you unlink
          the provider or delete your account. They are never sent to your browser. If you use the
          OpenStreetMap contribution feature, the linked OpenStreetMap account may additionally hold
          write permissions — see Section&nbsp;7.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          <strong>Personal Timeline (optional).</strong> If you opt in, you choose either an
          external Dawarich instance or the Dawarich service managed by this OpenMapX operator. We
          store the instance&apos;s public origin, safe connection metadata and your Dawarich API
          key; the API key is encrypted at rest. For each requested day, our backend temporarily
          processes the date, timezone, visits, journeys, bounds and route geometry and proxies the
          request to Dawarich. OpenMapX does not persist this fetched history, put it in a shared or
          browser-persistent cache, or include it in analytics. Disconnecting or deleting your
          OpenMapX account deletes the OpenMapX connection and encrypted credential.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          The selected external Dawarich operator remains a separate controller or processor under
          that operator&apos;s terms and can receive requests from the OpenMapX server. For managed
          Dawarich, the instance is hosted by this OpenMapX operator. Browser SSO sends your stable
          account identifier (<code>sub</code>), name and email address to managed Dawarich; the
          separately supplied API key authorizes read-only history access. Dawarich retains its own
          account and history data according to the instance operator&apos;s settings and retention
          rules. You exercise Dawarich access, correction, deletion and API-key controls directly in
          that instance&apos;s account settings.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          The feature is user-initiated and can be disconnected at any time. The project owner must
          confirm the applicable legal basis and any consent wording for the deployment before the
          optional feature is released; this implementation does not make that legal determination.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          The legal basis is Art. 6(1)(b) GDPR (performance of a contract / provision of the service
          you requested). You can delete your account at any time via the account settings.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          The provision of personal data is neither a statutory nor a contractual requirement. You
          can use OpenMapX without providing any personal data. Creating an account requires an
          email address; without it, account-dependent features (such as saved places
          synchronization) cannot be provided.
        </Typography>
      </Section>
      <Section title={T.reviews}>
        <Typography>
          OpenMapX integrates the{" "}
          <Link href="https://mangrove.reviews/" target="_blank" rel="noopener noreferrer">
            Mangrove.reviews
          </Link>{" "}
          decentralized review network (Open Reviews Standard, operated by the Open Reviews
          Association, Z&uuml;rich, Switzerland). Using the review feature has privacy implications
          that go beyond our own servers, so please read this section carefully before submitting a
          review.
        </Typography>
        <ul>
          <li>
            <Typography>
              <strong>Shared signer and provider login.</strong> Connecting redirects your browser
              to <code>signer.mangrove.reviews</code> and your selected OpenStreetMap, Bluesky or
              passkey login flow. Mangrove and the selected provider can receive your IP address,
              browser request data and login information. Through authenticated relays, OpenMapX
              sends the signer session token and review to Mangrove and receives your public key,
              reviewer identifier and optional account details or decentralized identifier. Mangrove
              holds the private key and can sign for that identity; this is delegated custody, not
              end-to-end encryption. The token is kept in this tab's session storage, bound to your
              OpenMapX session, and is accessible to same-origin scripts. OpenMapX does not store it
              in its database. Signer sessions normally expire after 24 hours. Disconnecting or
              signing out removes the local token and attempts remote revocation, which may fail
              during an outage. Manage the remote identity at Mangrove; deleting your OpenMapX
              account does not delete it. A reconnect draft may also remain in tab storage;
              restoration is allowed for one hour and never restores publishing consent.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Reviews are public and permanent.</strong> When you submit a review, it is
              cryptographically signed with your keypair (see Section&nbsp;5) and published to{" "}
              <code>api.mangrove.reviews</code>. From there it is mirrored and re-published by
              independent aggregators we do not control. Deletion of a review is a best-effort
              request to aggregators; we cannot guarantee removal from all copies already
              propagated.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Your public key is a persistent pseudonym.</strong> Every review you submit is
              signed with, and linked to, your public key. The public key is stored in cleartext by
              Mangrove and aggregators and ties all of your reviews together into a pseudonymous
              identity, even across sessions and devices. Anyone who learns a connection between
              your public key and your real-world identity can link it to all prior and future
              reviews you sign. The key is not a direct identifier (name, email, etc.), but treating
              it as anonymous would be misleading.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>What is submitted.</strong> Each review submission contains: the subject
              identifier (for places this is a <code>geo:</code> URI with the place&apos;s
              coordinates and uncertainty radius), your rating, optional free-text opinion, optional
              experience tags, optional affiliation disclosures, optional uploaded images, your
              public key, and your signature.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Image uploads.</strong> Optional review images are uploaded to Mangrove&apos;s
              image service (<code>files.mangrove.reviews</code>). Images are served publicly once
              uploaded. Before your image leaves your browser, we re-encode it through an HTML
              canvas to strip EXIF, XMP, IPTC, GPS and similar embedded metadata that cameras often
              attach. The visible pixel content of the photo itself is retained and published as-is.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Reading reviews.</strong> When you view a place in OpenMapX, our backend
              fetches any existing reviews for that place from <code>api.mangrove.reviews</code>,
              forwarding the place&apos;s <code>geo:</code> URI (coordinates). Your IP address is
              not transmitted to Mangrove for read operations because these go through our server.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Editing and deleting your own reviews.</strong> Edits and deletions are
              themselves signed follow-up reviews. They are propagated in the same way as the
              original review and are subject to the same caveats about mirrors and retention by
              third parties.
            </Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          The legal basis for the storage and signing of your keypair is Art.&nbsp;6(1)(b) GDPR
          (performance of the review service you requested). The legal basis for the publication of
          review content to the Mangrove network is Art.&nbsp;6(1)(a) GDPR (your explicit consent,
          given when you accept the in-app Terms/Privacy checkboxes in the review dialog and press
          &ldquo;Publish&rdquo;). You may withdraw future consent at any time by not publishing
          further reviews; already-published reviews cannot be unpublished unilaterally because of
          the decentralized design of the system. Where your review is thereby transferred to
          aggregators in countries outside the European Economic Area (EEA), that transfer is based
          on your explicit consent pursuant to Art.&nbsp;49(1)(a) GDPR.
        </Typography>
      </Section>
      <Section title={T.osmContributions}>
        <Typography>
          If your instance has contributions enabled, you can correct a small set of facts on an
          existing{" "}
          <Link href="https://www.openstreetmap.org/" target="_blank" rel="noopener noreferrer">
            OpenStreetMap
          </Link>{" "}
          place, or leave a public OpenStreetMap note, from inside OpenMapX. This is optional: you
          never have to use it, and nothing in this section applies unless you do.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          Like reviews, contributing publishes content outside our servers and cannot be undone by
          us, so please read this section before you publish.
        </Typography>
        <ul>
          <li>
            <Typography>
              <strong>Additional OpenStreetMap permissions.</strong> Ordinary sign-in requests only
              the minimal <code>openid read_prefs</code> scopes. The first time you contribute, you
              are redirected to OpenStreetMap to grant <code>write_api</code> (for edits) or{" "}
              <code>write_notes</code> (for notes). You can revoke these at any time in your
              OpenStreetMap account settings.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Provider tokens.</strong> The access and refresh tokens issued by
              OpenStreetMap are stored on our server, encrypted at rest with this deployment&apos;s
              authentication secret, and refreshed as needed until you unlink the provider or delete
              your account. Tokens are never sent to your browser and never appear in our logs,
              metrics or error messages. Tokens stored before at-rest encryption was introduced
              remain readable and are re-encrypted when the account is next refreshed; in the rare
              case where such a legacy value cannot be read, you are simply asked to link the
              account again.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Requests we make on your behalf.</strong> When you open the editor, our server
              — not your browser — contacts OpenStreetMap to read the current element, your account
              details, your permissions and, on publication, to create the changeset and update the
              element. OpenStreetMap therefore sees our server&apos;s IP address for these calls,
              not yours. Your browser is redirected directly to OpenStreetMap only during the
              authorization step, so OpenStreetMap may receive your IP address and browser request
              metadata at that point.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>What is sent to OpenStreetMap.</strong> For an edit: the element reference,
              the changed tags, the changeset comment you wrote, the source you selected, your
              interface language as a <code>locale</code> tag, a <code>created_by</code> tag
              identifying OpenMapX and its version, and an optional &ldquo;review requested&rdquo;
              marker. For a note: the text you wrote and coordinates our server computes from the
              element itself. We never upload values that came from our display enrichment providers
              as if they were your evidence.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>It is public and tied to your OpenStreetMap identity.</strong> Your edit or
              note is published under your linked OpenStreetMap account. Your OpenStreetMap user
              name, the changeset, your comment, your stated source, the resulting tags, the note
              text and your contribution history become part of OpenStreetMap&apos;s public database
              and history. That database is operated by the OpenStreetMap Foundation and is governed
              by its own{" "}
              <Link
                href="https://osmfoundation.org/wiki/Privacy_Policy"
                target="_blank"
                rel="noopener noreferrer"
              >
                privacy policy
              </Link>{" "}
              and{" "}
              <Link
                href="https://osmfoundation.org/wiki/Licence/Contributor_Terms"
                target="_blank"
                rel="noopener noreferrer"
              >
                Contributor Terms
              </Link>
              , which you must accept before editing — not by us.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>
                Deleting your OpenMapX account does not delete your OpenStreetMap history.
              </strong>{" "}
              Deleting your account here removes the stored provider tokens and the link to your
              OpenStreetMap account. It has no effect on contributions already published to
              OpenStreetMap; those are part of a public, permanently versioned database and are
              outside our control. Requests concerning them go to the OpenStreetMap Foundation.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Short-lived operational state.</strong> To stop a double click from publishing
              twice, we briefly store a submission lock and a record of the outcome. The keys are
              one-way HMAC digests of your user id, the element reference and a random submission
              id; the stored values contain only public result identifiers (changeset or note id),
              the resulting links and a timestamp. Locks expire after two minutes, successful
              results after 24 hours, and an unresolved ambiguous outcome after two minutes. Rate
              limiting keeps a similar short-lived, digest-keyed counter. We keep no database of
              contribution content: no tags, comments, note text or sources are stored here.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Logs and metrics are content-free.</strong> Operational telemetry records only
              which kind of operation ran, whether it succeeded, how long it took and a random
              request id. No element, tag, name, coordinate, comment, note text, source, account
              name or token is recorded. Server logs follow the normal retention described in
              Section&nbsp;14.
            </Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          The legal basis for storing and refreshing the OpenStreetMap tokens is
          Art.&nbsp;6(1)(b)&nbsp;GDPR (performance of the contribution service you requested). The
          legal basis for publishing your contribution to OpenStreetMap is
          Art.&nbsp;6(1)(a)&nbsp;GDPR (your explicit consent, given when you choose a source, write
          your own comment and press &ldquo;Publish to OpenStreetMap&rdquo; after being shown
          exactly what will be sent and that it will be public). You may withdraw future consent at
          any time by not publishing further contributions and by revoking the permissions in your
          OpenStreetMap account; contributions already published cannot be unpublished unilaterally,
          because OpenStreetMap is a public database with a permanent edit history. Insofar as your
          contribution is thereby transferred to recipients outside the European Economic Area
          (EEA), that transfer is based on your explicit consent pursuant to
          Art.&nbsp;49(1)(a)&nbsp;GDPR.
        </Typography>
      </Section>
      <Section title={T.crowdReports}>
        <Typography>
          If this instance offers traffic and hazard reports, you can report a situation on the
          road, such as an accident, a hazard or a closure, and confirm or deny a report others made
          when you approach it. You can do so without an account. Reports go to the OpenConditions
          service this instance&apos;s operator connects, which turns them into traffic messages for
          everyone.
        </Typography>
        <ul>
          <li>
            <Typography>
              <strong>A reporting identity on this device, not linked to your account.</strong> When
              you first send a report or vote, your browser creates a key pair and keeps it in this
              browser&apos;s IndexedDB storage (database <code>openmapx:crowd</code>). The private
              key is created as non-extractable: the browser can sign with it, but no script,
              OpenMapX&apos;s own included, can read or copy it. A reporting permission that is
              valid for about a day, and renewed with your next report or vote after that, is kept
              in local storage (<code>openmapx:crowd:grant</code>) together with the identifier of
              the key it was issued for. Every report and vote is signed with the private key, which
              never leaves the browser. The key is never connected to your OpenMapX account, and
              OpenMapX does not store reports in its own database. It acts as a pseudonym:
              OpenConditions can tell that reports came from the same device, but not from whom.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>What is sent.</strong> A report contains the kind of situation, the location
              you chose for it, an optional severity, the time and the public key with its
              signature. A vote contains the report it refers to, whether you confirm or deny it,
              the time and the public key with its signature; since you are asked only when you
              approach a report, a vote also shows that the device was near that place at that time.
              OpenMapX&apos;s server forwards them without your IP address or browser details, so
              OpenConditions sees only the server. To limit abuse, OpenMapX&apos;s server counts the
              reports, votes and enrollments each address sends, only in memory, and forgets the
              address within about three minutes of its last request.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>What OpenConditions keeps.</strong> It stores the public key, when it was last
              used and a reliability score derived from how earlier reports turned out. It keeps
              your reports and votes linked to the key and uses that link to check whether the
              reports of one device are plausible together and to limit abuse. A key that is not
              used for 12 months is deleted together with its votes; its reports then stay only as
              unlinked traffic information. A key that was blocked for abuse stays on the block list
              while the block stands.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>What is published.</strong> The resulting traffic messages, with their
              location, kind and time, are shown to all users and may be shared with other traffic
              information services. They never carry the key.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Ending the link.</strong> Clearing this browser&apos;s site data, or deleting
              your account in this browser, deletes the key from the device. After that, nobody can
              connect the reporting identity to you, and OpenConditions deletes it 12 months after
              its last use.
            </Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          The legal basis is Art.&nbsp;6(1)(f) GDPR: our legitimate interest, and that of other road
          users, in current and reliable information about traffic and hazards, including keeping
          false and abusive reports out.
        </Typography>
      </Section>
      <Section title={T.thirdParty}>
        <Typography>
          To provide its mapping features, OpenMapX sends requests to various third-party APIs. When
          you use a feature, certain data (typically map viewport coordinates, search queries, or
          route waypoints) is transmitted to the respective provider. Our backend server acts as a
          proxy for most of these requests, meaning third-party providers generally see our
          server&apos;s IP address rather than yours. Below is a comprehensive list of all external
          services:
        </Typography>
        <Typography sx={{ mt: 1 }}>
          A user-selected Dawarich origin is not included in the generated provider tables below
          because its operator and location are chosen by the user. Managed Dawarich is a
          first-party optional service of this deployment, not an integration provider. In both
          modes, Personal Timeline requests are proxied by OpenMapX as described in Section&nbsp;5.
        </Typography>

        {generatePrivacySectionsFromManifests(integrations, "en").map((section) => (
          <div key={section.key}>
            <Typography variant="subtitle1" sx={{ fontWeight: 600, mt: 3, mb: 1 }}>
              {section.labelEn}
            </Typography>
            <ServiceTable rows={section.rows} />
          </div>
        ))}

        <Typography variant="subtitle1" sx={{ fontWeight: 600, mt: 3, mb: 1 }}>
          Core Map Rendering
        </Typography>
        <ServiceTable
          rows={[
            {
              service: "OpenFreeMap",
              purpose:
                "Vector tiles and font glyphs when OpenFreeMap is selected; glyph fallback for local tiles without a configured font server",
              dataSent:
                "Browser IP address, map tile coordinates and glyph requests; may reflect the visible map area",
              endUserExposure: "Direct (browser)",
              country: "Hungary",
              privacy: "https://openfreemap.org/privacy/",
            },
            {
              service: "MapTiler Cloud",
              purpose:
                "Base map style, vector tiles, satellite tiles, and font glyphs when MapTiler is configured as the map provider",
              dataSent:
                "Map asset requests and tile coordinates sent by our backend proxy; may reflect the visible map area",
              endUserExposure: "Proxied (server)",
              country: "Switzerland",
              privacy: "https://www.maptiler.com/privacy-policy/",
            },
          ]}
        />

        <Typography variant="subtitle1" sx={{ fontWeight: 600, mt: 3, mb: 1 }}>
          Authentication Providers
        </Typography>
        <ServiceTable
          rows={[
            {
              service: "OpenStreetMap OAuth 2.0",
              purpose: "User sign-in via OSM account; optional contribution permissions",
              dataSent:
                "Browser redirect to OSM authorization page; OAuth authorization flow (no password shared with us)",
              endUserExposure: "Direct (browser)",
              country: "UK",
              privacy: "https://osmfoundation.org/wiki/Privacy_Policy",
            },
            {
              service: "OpenStreetMap API (contributions)",
              purpose:
                "Reading the live element and publishing your edit or note, if you use the contribution feature (Section 7)",
              dataSent:
                "Server-side: element reference, your changed tags, your changeset comment and source, locale, created_by; or your note text and a server-computed location. Published publicly under your linked OSM account.",
              endUserExposure: "Server-side",
              country: "UK",
              privacy: "https://osmfoundation.org/wiki/Privacy_Policy",
            },
            {
              service: "Mapillary OAuth (Meta Platforms)",
              purpose: "User sign-in via Mapillary account",
              dataSent:
                "Browser redirect to Mapillary authorization page; OAuth authorization flow (no password shared with us)",
              endUserExposure: "Direct (browser)",
              country: "USA",
              privacy: "https://www.mapillary.com/privacy",
            },
          ]}
        />

        <Typography variant="subtitle1" sx={{ fontWeight: 600, mt: 3, mb: 1 }}>
          Software Registries and Catalogs
        </Typography>
        <ServiceTable
          rows={[
            {
              service: "GitHub API (Microsoft)",
              purpose:
                "Fetching transit API registry and GTFS feed catalog from open-source repositories (server-side only)",
              dataSent: "No user data (server-side repository file lookups)",
              endUserExposure: "Server-only",
              country: "USA",
              privacy:
                "https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement",
            },
          ]}
        />

        {(() => {
          const cloudProcessors = [
            ...new Map(
              disclosures
                .flatMap((d) => (d.type === "ai-search" && d.cloudActive ? d.cloudProcessors : []))
                .map((processor) => [processor.id, processor]),
            ).values(),
          ];
          if (cloudProcessors.length === 0) return null;
          return (
            <>
              <Typography variant="subtitle1" sx={{ fontWeight: 600, mt: 3, mb: 1 }}>
                AI Query Interpretation (Cloud)
              </Typography>
              <ServiceTable
                rows={cloudProcessors.map((processor) => ({
                  service: processor.name,
                  purpose: "Interpret your natural-language search query into a structured search",
                  dataSent:
                    "Your search query text and approximate map center (rounded coordinates)",
                  endUserExposure: "Server-only",
                  country: processor.countryCode,
                  privacy: processor.privacyUrl,
                }))}
              />
              <Typography variant="body2" sx={{ mt: 1 }}>
                Where processing takes place outside the EEA, transfers use the safeguards stated by
                the configured processor, such as an adequacy decision or the EU Standard
                Contractual Clauses (Art.&nbsp;46(2)(c) GDPR).
              </Typography>
            </>
          );
        })()}

        <Typography variant="subtitle1" sx={{ fontWeight: 600, mt: 3, mb: 1 }}>
          Voice Search (Microphone)
        </Typography>
        <Typography>
          On the website, the search bar offers an optional voice input button. It is never active
          until you press it. When you do, your browser asks for microphone permission and then uses
          your browser&apos;s own built-in speech recognition (the Web Speech API) to turn what you
          say into search text. Only the resulting text reaches our servers, as an ordinary search
          query — the audio itself is never sent to us and is never stored by us.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          On the website, where speech recognition happens is decided by your browser, not by
          OpenMapX. Chromium-based browsers (Chrome, Edge and most derivatives) transmit the
          captured audio to their vendor&apos;s cloud speech service for transcription, under that
          vendor&apos;s own privacy policy; other browsers may transcribe on your device or may not
          offer the feature at all, in which case the button is hidden. If you do not want your
          audio processed by your browser vendor, do not use the voice button — typing your query
          has no microphone involvement.
        </Typography>

        <Typography sx={{ mt: 1 }}>
          In the installed app, optional voice search uses the operating system&apos;s on-device
          recogniser on iOS and Android 13 or later when an on-device service and the language model
          are available. It starts only when you press the microphone button and grant microphone
          permission (plus speech-recognition authorization on iOS). The audio is processed on your
          device and is not transmitted or stored by OpenMapX. Downloading a missing language model
          requires a network connection; recognition itself does not. Voice search is disabled on
          older Android versions. On iOS, each requested language must support offline recognition;
          there is no server fallback. The transcript is used as ordinary search text and follows
          the same search-request and search-history rules as typed text. Transcripts are not logged
          by the voice-input feature.
        </Typography>

        <Typography sx={{ mt: 2 }}>
          <strong>Note on data flow:</strong> The &quot;Data Access&quot; column above indicates how
          each service is contacted. &quot;Server-only&quot; and &quot;Proxied (server)&quot; mean
          requests are routed through our backend server — the third-party provider only sees our
          server&apos;s IP address, not yours. &quot;Direct (browser)&quot; means your browser
          connects directly to the provider, exposing your IP address and browser fingerprint to
          them. &quot;Mixed&quot; means catalog or metadata requests are server-side or proxied, but
          specific media/player assets may be loaded directly by your browser after you take an
          explicit action, such as confirming a viewer notice or clicking &quot;Load media&quot;.
          The vast majority of services are server-only or proxied. MapTiler map assets are routed
          through our API proxy by default. If an operator configures public map, style, or tile URL
          templates to point at external providers, your browser will contact those configured
          providers directly for those assets.
        </Typography>

        <Typography sx={{ mt: 2 }}>
          <strong>International transfers:</strong> Some of the above services are operated by
          entities in the USA or other countries outside the European Economic Area (EEA). A
          transfer of personal data to a third country only occurs where your data (such as your IP
          address or coordinates) actually reaches that provider:
        </Typography>
        <ul>
          <li>
            <Typography>
              <strong>Direct browser connections to media providers:</strong> Some webcam video or
              player providers may receive your IP address and browser/device request metadata when
              you click &quot;Load media&quot; or otherwise open live media. Street-level imagery
              coverage, metadata, and image assets are routed through our API proxy.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Proxied requests to non-EEA providers:</strong> MapTiler Cloud receives
              proxied map asset requests when it is configured as the map provider. MapTiler AG is
              based in Switzerland, which has an EU adequacy decision.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Server-proxied requests forwarding coordinates:</strong> For services like
              Flickr, Wikimedia Commons, TransitLand, and Link, our backend may forward map viewport
              coordinates (not your IP address) as part of the query. These coordinates reflect the
              area displayed on the map and are not inherently linked to your identity or physical
              location.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>No personal data transferred:</strong> Some US-based services (GitHub API)
              receive no user-related data at all. Our server fetches repository files without
              transmitting any coordinates, search queries, or user identifiers. No transfer of
              personal data occurs in these cases. Our server no longer contacts NASA FIRMS or USGS:
              hazard data from them reaches OpenMapX through the OpenConditions instance, which
              fetches their public feeds without any user data.
            </Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          The legal basis for all third-party service requests is Art.&nbsp;6(1)(f) GDPR (legitimate
          interest in providing the mapping service you are using).
        </Typography>
      </Section>
      <Section title={T.cookies}>
        <Typography>
          OpenMapX uses first-party storage mechanisms only. Storage that is necessary for the
          service is used without a consent banner. The optional recent map-data cache is disabled
          by default and is only enabled when you switch it on in Settings.
        </Typography>
        <ul>
          <li>
            <Typography>
              <strong>Session cookie</strong> — If you sign in, an HTTP-only session cookie is set
              to authenticate your requests. This cookie is essential for the login functionality
              and is deleted when you sign out or when it expires.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Language preference cookie</strong> (<code>NEXT_LOCALE</code>) — If you
              explicitly switch the interface language, your choice (e.g., &quot;en&quot; or
              &quot;de&quot;) is stored in a first-party cookie (max-age: 1 year, SameSite: lax) so
              the interface remembers it across visits. This cookie is only set when you actively
              select a language. If you have not made an explicit choice, your browser&apos;s
              language setting is used automatically without storing a cookie.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>View preferences</strong> — A small number of display settings (e.g., globe
              vs. flat map projection) are saved in localStorage so the interface restores your
              last-used view. No personal data is involved. Every localStorage and sessionStorage
              key and every IndexedDB database OpenMapX creates in this browser starts with{" "}
              <code>openmapx:</code> (for example <code>openmapx:map:globe-view</code>), and the
              device data download in your account settings contains these preferences.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Traffic reporting key</strong> (IndexedDB database <code>openmapx:crowd</code>
              , localStorage <code>openmapx:crowd:grant</code>) — If you send a traffic or hazard
              report or vote, the non-extractable reporting key pair is kept in IndexedDB and its
              current reporting permission in localStorage (see Section&nbsp;8). They stay until you
              clear this browser&apos;s site data or delete your account in it.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Storage of installed extensions</strong> (localStorage keys beginning{" "}
              <code>openmapx:ext:&lt;extension id&gt;:</code>, IndexedDB databases named{" "}
              <code>openmapx:ext:&lt;extension id&gt;</code>) — Extensions that the operator of this
              instance installed can keep data in this browser under these names; which data an
              extension keeps is up to that extension. This storage belongs to the browser, not to
              an account: it is shared by every account that signs in here and stays after sign-out.
              OpenMapX keeps an index of the extensions that used storage (localStorage{" "}
              <code>openmapx:extensions:storage-owners</code>) so that it can find their data again.
              All of it is deleted when you delete your account in this browser, or when you clear
              this browser&apos;s site data.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Service Worker cache</strong> — A Service Worker caches static assets (HTML,
              CSS, JavaScript), online map tiles, and versioned offline-package glyph assets using
              the browser&apos;s Cache Storage API. Offline map archives are stored in IndexedDB or
              the Origin Private File System and are verified before use. This enables offline
              functionality and faster loading. Cached entries expire automatically (static assets:
              30 days; online map tiles: 3&ndash;7 days). Runtime API response caches for search,
              route, place, autocomplete, weather, and photo lookups are only written when you
              enable the recent map-data cache. The files of installed extensions (their browser
              code, images and texts, which are public) are cached in{" "}
              <code>openmapx:integration-files</code> and removed after 30 days without use.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Browser memory cache</strong> — API responses are additionally cached in
              browser memory (via TanStack Query) during your session for performance. This data is
              discarded when you close the tab.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Optional recent map-data cache</strong> — If you enable &quot;Remember recent
              map data on this device&quot; in Settings, OpenMapX stores a curated set of recent
              map-related API responses in IndexedDB and Cache Storage. This can include typed
              search text, route waypoints, place details, weather lookups, photo lookup results,
              nearby results, and exact map coordinates. Entries expire automatically according to
              their cache type (usually within minutes to 24 hours; photo lookup caches can remain
              for up to 7 days). You can disable the setting or clear this data at any time in the
              Storage settings.
            </Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          We do <strong>not</strong> use any tracking cookies, analytics cookies, or advertising
          cookies. No cookie consent banner is required for strictly necessary storage
          (&sect;&nbsp;25(2)&nbsp;TDDDG, implementing Art.&nbsp;5(3) ePrivacy Directive). The
          optional recent map-data cache is off by default and is controlled through an explicit
          first-party setting rather than a tracking banner.
        </Typography>
      </Section>
      <Section title={T.caching}>
        <Typography>
          To improve performance and reduce load on third-party APIs, our server caches API
          responses in Redis (an in-memory data store). Cached data typically includes map search
          results, transit schedules, routing responses, and catalog data from external registries.
          Cache entries expire automatically (usually within minutes to 48 hours). These entries are
          not associated with your account and do not contain your IP address or authentication
          state. Search or routing inputs and results may nevertheless contain coordinates or place
          names that reveal a geographic area of interest.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          Personal Timeline responses are specifically excluded from Redis, Service Worker,
          persisted query and browser-storage caches. Only a non-user managed-service health result
          may be held in server memory for up to 15 seconds; it contains no timeline, account,
          credential, hostname or request-date data.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          We also operate a PostgreSQL database for user accounts, saved places, vehicles and
          parking positions, share payloads, and cached place knowledge data (e.g., Wikidata facts,
          Wikipedia summaries). The account and synchronized content is personal data and is
          server-readable. If GTFS transit feeds are imported, schedule data (stop names, routes,
          departure times) is stored in separate database schemas; cached public place knowledge and
          transit schedules are not account data.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          If you use the OpenStreetMap contribution feature, a short-lived submission lock and
          outcome record are held (in Redis when configured, otherwise in memory) purely to prevent
          a double submission. Their keys are one-way digests and their values contain only public
          result identifiers and timestamps — never contribution content. See Section&nbsp;7.
        </Typography>
      </Section>
      <Section title={T.email}>
        <Typography>If you register an account, we may send transactional emails for:</Typography>
        <ul>
          <li>
            <Typography>Email address verification</Typography>
          </li>
          <li>
            <Typography>Password reset requests</Typography>
          </li>
          <li>
            <Typography>Two-factor authentication codes</Typography>
          </li>
        </ul>
        {(() => {
          const email = disclosures.find((d) => d.type === "email");
          const country = email ? emailCountryName(email.countryCode, "en") : "";
          const transferNote = email ? emailTransferNote(email.transfer, "en") : "";
          return (
            <Typography sx={{ mt: 1 }}>
              {email?.vendorName ? (
                <>
                  These emails are sent via {email.vendorName}
                  {country ? ` (${country})` : ""} &mdash; a service provider acting on our behalf
                  and strictly on our instructions (a processor under Art.&nbsp;28 GDPR)
                  {email.privacyUrl ? (
                    <>
                      {" "}
                      <Link href={email.privacyUrl} target="_blank" rel="noopener noreferrer">
                        (privacy notice)
                      </Link>
                    </>
                  ) : null}
                  .{transferNote ? ` ${transferNote}` : ""}{" "}
                </>
              ) : (
                <>These emails are sent via an SMTP server we operate or commission. </>
              )}
              They contain only information necessary for the respective action. We do not send
              newsletters or marketing emails. The legal basis is Art.&nbsp;6(1)(b) GDPR
              (performance of a contract / provision of the service you requested).
            </Typography>
          );
        })()}
      </Section>
      <Section title={T.rights}>
        <Typography>You have the following rights regarding your personal data:</Typography>
        <ul>
          <li>
            <Typography>
              <strong>Right of access</strong> (Art. 15 GDPR) — You can request information about
              which personal data we process.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Right to rectification</strong> (Art. 16 GDPR) — You can request correction of
              inaccurate data.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Right to erasure</strong> (Art. 17 GDPR) — You can request deletion of your
              data. You can also delete your account directly in the account settings.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Right to restriction of processing</strong> (Art. 18 GDPR) — You can request
              that we restrict the processing of your data.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Right to data portability</strong> (Art. 20 GDPR) — You can request to receive
              your data in a structured, commonly used, machine-readable format.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Right to object</strong> (Art. 21 GDPR) — You can object to processing based
              on legitimate interests at any time.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Right to withdraw consent</strong> (Art. 7(3) GDPR) — Where processing is
              based on consent (e.g., geolocation), you can withdraw it at any time by revoking the
              browser permission.
            </Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          To exercise any of these rights, contact us at the email address listed above. You also
          have the right to lodge a complaint with a supervisory authority (Art. 77 GDPR).
          {supervisoryAuthority && (
            <>
              {" "}
              The competent supervisory authority is: {supervisoryAuthority}
              {supervisoryAuthorityUrl && (
                <>
                  ,{" "}
                  <Link href={supervisoryAuthorityUrl} target="_blank" rel="noopener noreferrer">
                    {supervisoryAuthorityUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "")}
                  </Link>
                </>
              )}
              .
            </>
          )}
        </Typography>
        <Typography sx={{ mt: 1 }}>
          <strong>No automated decision-making.</strong> We do not use your personal data for
          automated decision-making, including profiling, within the meaning of Art.&nbsp;22 GDPR.
        </Typography>
      </Section>
      <Section title={T.retention}>
        <Typography>We retain personal data only as long as necessary:</Typography>
        <ul>
          <li>
            <Typography>
              <strong>Account data</strong> — retained until you delete your account.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Saved places</strong> — retained until you remove them or delete your account.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Vehicles and parked location</strong> — retained until you clear the parked
              location, delete the vehicle, or delete your account. Deleting a vehicle also deletes
              where it was parked. A parked location with a parking time limit is deleted 30 days
              after the limit passes.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Share links</strong> — retained until you revoke the link or delete your
              account. A link with an expiry date is deleted 30 days after it expires.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Sessions, sign-in confirmations and tokens of connected apps</strong> —
              deleted 30 days after they expire.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Receipts of administrative changes</strong> — records that an administrator
              changed an account, the sign-in policy or an integration are deleted one year after
              the change. The newest receipt for each integration and for each account is kept until
              a newer one replaces it.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Administrator activity log</strong> — records of what administrators did, such
              as changing an account&apos;s role, blocking or deleting an account, or changing
              settings, with the administrator&apos;s IP address and browser, are deleted after{" "}
              {`${auditLogRetentionDays} days`}. Deleting an account removes it from the entries
              that name it, together with the IP address and browser recorded for its own actions.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Records of disclosures to recipients</strong> — deleted three years after the
              disclosure.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Offline package records</strong> — retained until the package is removed or
              you delete your account. Records of a deleted account that a backup restore brings
              back are deleted 30 days after they were recorded.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Personal Timeline connection</strong> — the encrypted API key and safe
              connection metadata are retained until you disconnect or delete your OpenMapX account.
              Fetched history is not retained by OpenMapX. Disabling managed Dawarich preserves its
              separate service volumes; retention and deletion of that Dawarich account and history
              are controlled by the instance operator and the direct Dawarich account settings.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Local Mangrove keypair</strong> — retained until you replace or delete it or
              delete your OpenMapX account, subject to the erasure and backup rules in this policy.
              This does not delete the separate shared-signer identity or retract previously
              published reviews from the Mangrove network.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Published review content</strong> — lives on the Mangrove network and its
              mirrors, outside our control. Within OpenMapX&apos;s own display, reviews can be
              hidden upon request; on external aggregators, retention is governed by their
              respective policies.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>OpenStreetMap provider tokens</strong> — retained (encrypted) until you unlink
              the provider or delete your account.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Published OpenStreetMap contributions</strong> — part of OpenStreetMap&apos;s
              public database and permanent edit history, outside our control. Deleting your
              OpenMapX account does not remove them.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Contribution submission state</strong> — locks expire after two minutes,
              successful outcome records after 24 hours; neither contains contribution content.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Traffic and hazard reports</strong> — the reporting identity is deleted by
              OpenConditions 12 months after its last use, together with its votes; its reports stay
              only as unlinked traffic information (see Section&nbsp;8). The key on your device
              stays until you clear this browser&apos;s site data or delete your account in it.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Persisted application logs</strong> — automatically deleted after{" "}
              {serverLogRetentionDays} days. Container/runtime logs follow the deployment
              operator&apos;s infrastructure policy.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Cache data</strong> — automatically expires within minutes to 48 hours.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Backups</strong> —{" "}
              {`backups are kept for up to ${backupRetentionDays} days under the configured backup retention`}{" "}
              and are used only to recover from failure, not for any other processing. Data deleted
              or changed recently may remain in backups until they expire: deleting live data does
              not rewrite a backup. A restore replays a pseudonymous erasure journal, so a deleted
              account stays deleted. To ask about your data in backups, write to {email}.
            </Typography>
          </li>
          <li>
            <Typography>
              <strong>Local storage and Service Worker cache</strong> — this browser&apos;s OpenMapX
              data is cleared after a successful account deletion. Other devices retain their local
              data until their browser/app data is cleared or cache entries expire.
            </Typography>
          </li>
        </ul>
        <Typography sx={{ mt: 1 }}>
          While a data-protection request about you is open, your sessions, tokens, share links,
          parked locations, receipts and disclosure records that existed when you made it are kept
          until the request is closed, even if their period ends sooner.
        </Typography>
      </Section>
      <Section title={T.security}>
        <Typography>
          We implement appropriate technical and organizational measures to protect your data,
          including encrypted connections (TLS/HTTPS), hashed passwords (using modern key-derivation
          functions), secure session management, and parameterized database queries. However, no
          method of transmission over the Internet is 100% secure.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          <strong>Ordinary synchronized content is not end-to-end encrypted.</strong> Saved places,
          shared route or list snapshots, vehicle profiles, parking positions, and Personal Timeline
          connection metadata must be available to the OpenMapX server for synchronization, sharing,
          or processing. They can therefore be accessed by the operator of this deployment and by a
          compromised application server. Encryption at rest for selected credentials and TLS in
          transit do not change that boundary.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          <strong>Trust model for Mangrove signing (Section&nbsp;5).</strong> Shared signing trusts
          Mangrove to protect and use the private key; Mangrove receives the review and session
          token through our relay. For advanced local signing, the browser encrypts the private key
          before upload using a passphrase or supported passkey. A database-only disclosure reveals
          ciphertext rather than a usable local private key. Local encryption cannot protect an
          unlocked key or review content from compromised application code. Both paths publish
          reviews in readable form; neither encrypts published reviews.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          <strong>OAuth provider tokens.</strong> Tokens issued by OpenStreetMap and Mapillary are
          encrypted at rest with this deployment&apos;s authentication secret, so a database
          disclosure alone does not yield usable tokens. Because an OpenStreetMap token may carry
          permission to edit the public map on your behalf, the contribution boundary additionally
          re-checks your permissions against OpenStreetMap itself immediately before every write,
          rather than trusting what we have stored.
        </Typography>
        <Typography sx={{ mt: 1 }}>
          Personal Timeline credentials are encrypted before database storage, omitted from
          responses, logs, audit details and metrics, and sent only by the backend to the selected
          Dawarich API over its validated connection. The browser never calls the Dawarich API
          directly. A managed browser SSO session does not grant OpenMapX history access; the
          per-user API key remains a separate credential.
        </Typography>
      </Section>
      <Section title={T.children}>
        <Typography>
          OpenMapX is not directed at children under the age of 16. We do not knowingly collect
          personal data from children. If you believe that a child has provided us with personal
          data, please contact us so we can delete it.
        </Typography>
      </Section>
      <Section title={T.changes}>
        <Typography>
          We may update this privacy policy from time to time. The current version is always
          available at <Link href="/privacy">/privacy</Link>. Material changes will be indicated by
          updating the &quot;Last updated&quot; date.
        </Typography>
      </Section>
    </Box>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Box id={sectionSlug(title)} sx={{ mb: 4, scrollMarginTop: 16 }}>
      <Typography variant="h6" component="h2" sx={{ fontWeight: 600, mb: 1 }}>
        {title}
      </Typography>
      {children}
    </Box>
  );
}

interface ServiceRow {
  service: string;
  purpose: string;
  dataSent: string;
  country: string;
  privacy: string;
  endUserExposure?: string;
}

function ServiceTable({ rows }: { rows: ServiceRow[] }) {
  const hasExposure = rows.some((r) => r.endUserExposure);
  return (
    <TableContainer sx={{ mt: 1, mb: 1 }}>
      <Table size="small">
        <TableHead>
          <TableRow>
            <TableCell sx={{ fontWeight: 600 }}>Service</TableCell>
            <TableCell sx={{ fontWeight: 600 }}>Purpose</TableCell>
            <TableCell sx={{ fontWeight: 600 }}>Data Transmitted</TableCell>
            {hasExposure && <TableCell sx={{ fontWeight: 600 }}>Data Access</TableCell>}
            <TableCell sx={{ fontWeight: 600 }}>Country</TableCell>
            <TableCell sx={{ fontWeight: 600 }}>Privacy Info</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.map((row) => (
            <TableRow
              key={`${row.service}-${row.country}-${row.purpose}-${row.dataSent}-${row.privacy}`}
            >
              <TableCell>{row.service}</TableCell>
              <TableCell>{row.purpose}</TableCell>
              <TableCell>{row.dataSent}</TableCell>
              {hasExposure && <TableCell>{row.endUserExposure}</TableCell>}
              <TableCell>{row.country}</TableCell>
              <TableCell>
                {row.privacy.startsWith("http") ? (
                  <Link href={row.privacy} target="_blank" rel="noopener noreferrer">
                    Link
                  </Link>
                ) : (
                  <Typography variant="body2">{row.privacy}</Typography>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableContainer>
  );
}
