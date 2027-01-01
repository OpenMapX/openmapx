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
  const T = privacyTitles("de");
  return (
    <>
      <Typography variant="h4" component="h1" sx={{ fontWeight: 700, mb: 1 }}>
        Datenschutzerklärung
      </Typography>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 4 }}>
        Zuletzt aktualisiert: 1. Januar 2027
      </Typography>
      <Section title={T.controller}>
        <Contact legal={legal} locale="de" />
      </Section>
      <Section title={T.overview}>
        <p>
          Sie können die Karte, die Suche und die Routenplanung ohne Konto nutzen. Auch dann sehen
          wir Ihre IP-Adresse. Anfragen können erkennen lassen, wo Sie sind, wohin Sie möchten oder
          wofür Sie sich interessieren. Vermeiden Sie Namen und sensible Angaben in Suchanfragen und
          öffentlichen Beiträgen.
        </p>
        <p>
          Diese Erklärung gilt für diesen OpenMapX-Server sowie die Website und die mobilen Apps,
          wenn sie mit ihm verbunden sind. Wenn Sie einen anderen Server wählen, beachten Sie die
          Hinweise des dortigen Betreibers. Die Grundfunktionen von OpenMapX verwenden keine
          Werbetracker. Wir verkaufen Ihre Daten nicht.
        </p>
        <p>
          Für Ihre Kartenanfragen, Navigation, Kontofunktionen, Freigaben und Veröffentlichungen
          verarbeiten wir die jeweils erforderlichen Angaben zur Vertragserfüllung (Art. 6 Abs. 1
          lit. b DSGVO). Ohne diese Angaben können Sie die jeweilige Funktion nicht nutzen.
          Freiwillige Optionen, Sicherheitsmaßnahmen und gesetzliche Pflichten erläutern wir unten.
          Wir treffen keine ausschließlich automatisierten Entscheidungen, die für Sie rechtliche
          oder ähnlich erhebliche Folgen haben.
        </p>
      </Section>
      <Section title={T.hosting}>
        <p>
          {hostingProvider && <>Hosting durch {hostingProvider}. </>}
          {hostingLocations && <>Serverstandorte sind {hostingLocations}. </>}Um Anfragen zu
          beantworten, erhalten unsere Server IP-Adresse, Zeitpunkt, angeforderte Inhalte und
          Angaben zu Browser oder App. Die Anfragen können Kartenausschnitte, Adressen, Kennungen,
          Zeiten und Routeneinstellungen enthalten.
        </p>
        <p>
          Wir begrenzen Anfragen und protokollieren technische Ereignisse, um Missbrauch zu
          verhindern, Fehler zu beheben und den Dienst verfügbar zu halten (berechtigte Interessen
          nach Art. 6 Abs. 1 lit. f DSGVO). Fehler können Details der Anfrage enthalten.
          Gespeicherte Warnungen und Fehler der API bewahren wir {legal.serverLogRetentionDays} Tage
          auf. Für gesonderte Protokolle von Proxy, Containern und Hosting siehe Abschnitt 9.
        </p>
      </Section>
      <Section title={T.geolocation}>
        <p>
          <strong>Im Browser.</strong> Wenn Sie den Standort freigeben, kann die Karte ihn bereits
          beim Öffnen abrufen, auch bei einer früher erteilten Berechtigung. Die Karte kann Ihrer
          Position laufend folgen. Zentrieren, Umgebungssuche, Kartenkacheln, Wegbeschreibungen und
          automatische Neuberechnungen können Ihren Standort an diesen Server und beteiligte
          Anbieter übermitteln. Zur Wiederaufnahme kann der Browser eine Route bis zu 24 Stunden
          aufbewahren.
        </p>
        <p>
          <strong>In der mobilen App.</strong> Eine von Ihnen gestartete Navigation nutzt den
          Standort fortlaufend, mit entsprechender Berechtigung auch im Hintergrund oder bei
          gesperrtem Bildschirm. Routenfortschritt und Ausstiegshinweise berechnet das Gerät. Bei
          Routenanfragen, Aktualisierungen und Neuplanung können Haltepunkte und Ihr aktueller
          Standort übertragen werden. Zur Wiederaufnahme hält das Gerät die laufende Sitzung und die
          letzte gültige Position bis zum Fahrtende vor. Sie verfallen spätestens nach 24 Stunden.
        </p>
        <p>
          <strong>Ankunft teilen.</strong> Teilen Sie während der Navigation Ihre Ankunft, sendet
          Ihr Gerät etwa alle 20 Sekunden Standort, Ziel, Verkehrsmittel und Ankunftszeit an diesen
          Server, bis die Fahrt endet oder Sie das Teilen beenden. Wer den Link hat, kann diese
          Angaben zusammen mit dem Namen Ihres Kontos sehen und kopieren. Wir halten nur den letzten
          Stand im Arbeitsspeicher, bis zu einer Stunde nach der letzten Aktualisierung, und
          schreiben ihn weder in eine Datenbank noch in eine Sicherung. Verliert Ihr Gerät die
          Verbindung, bleibt Ihr letzter Standort bis zu einer Stunde sichtbar.
        </p>
        <p>
          Standort und Mikrofon sind freiwillig (Einwilligung nach Art. 6 Abs. 1 lit. a DSGVO). Sie
          können einen Ort von Hand eingeben, die Navigation beenden und die Berechtigung in den
          Browser- oder Systemeinstellungen widerrufen. Bei Zugriff nur im Vordergrund kann die
          Zielführung bei gesperrtem Bildschirm pausieren.
        </p>
        <p>
          <strong>Sprache.</strong> Ihr Browser kann Tonaufnahmen an seinen Spracherkennungsdienst
          senden. Die App nutzt auf unterstützten Geräten mit iOS oder ab Android 13 die lokale
          Spracherkennung. Die Suche erhält den erkannten Text wie eine Tastatureingabe. Die
          Sprachausgabe des Betriebssystems kann zum Vorlesen einen Onlinedienst nutzen.
        </p>
      </Section>
      <Section title={T.accounts}>
        <p>
          Für Anmeldung und Synchronisierung speichern wir Kontokennung, Namen, E-Mail-Adresse oder
          Anbieterkennung, gegebenenfalls den Passwort-Hash, Sitzungen mit IP-Adresse und
          Browserdaten sowie eingerichtete zweite Faktoren und Wiederherstellungscodes. Sie können
          eine Authenticator-App verwenden. Bei Passkeys erhalten wir Kennungen und öffentliche
          Schlüssel. Ihre Schlüsselverwaltung kann private Schlüssel zwischen Geräten
          synchronisieren.
        </p>
        <p>
          Eine Anmeldung über{" "}
          <Link href="https://osmfoundation.org/wiki/Privacy_Policy">
            OpenStreetMap (Vereinigtes Königreich)
          </Link>{" "}
          oder{" "}
          <Link href="https://www.mapillary.com/privacy">
            Mapillary (Meta Platforms Ireland, bei Wohnsitz im Vereinigten Königreich oder in
            Südkorea Meta Platforms, Inc.)
          </Link>{" "}
          öffnet, soweit verfügbar, den jeweiligen Anbieter im Browser. Er sieht Verbindungsdaten
          und Berechtigungsanfrage. Wir erhalten eine Kennung und öffentliche Profildaten wie Name
          und Bild, erzeugen eine interne Platzhalteradresse und speichern die Zugriffstoken
          verschlüsselt, bis Sie die Verknüpfung lösen oder das Konto löschen. Die App kann einen
          zwei Minuten gültigen Einmalcode gegen eine Sitzung eintauschen.
        </p>
        <p>
          <strong>Gespeicherte Daten.</strong> Wir können synchronisierte Listen, Orte, Labels,
          Notizen, Fahrzeugprofile und gespeicherte Fahrten samt Zwischenzielen, Koordinaten, Zeiten
          und Routeneinstellungen lesen. Wer einen Freigabelink hat, kann den geteilten Stand oder
          die laufend aktualisierte Liste einschließlich Adressen und Standorten, aber ohne Ihre
          Notizen lesen und kopieren. Wer einen Einladungslink hat, sieht den Namen der Liste und
          Ihres Kontos. Das Konto, das die Einladung annimmt, kann die aktuelle Liste ebenso lesen,
          bis eines der beiden Konten den Zugriff beendet, und Sie sehen dessen Namen. Ein Widerruf
          oder das Ende des Zugriffs holt Kopien nicht zurück.
        </p>
        <p>
          <strong>Persönliche Zeitachse.</strong> Verbinden Sie Dawarich, speichern wir
          Serveradresse, Verbindungsdaten und verschlüsselten API-Schlüssel, bis Sie die Verbindung
          trennen oder Ihr Konto löschen. Wir fragen den gewählten Tag mit Zeitzone ab und
          verarbeiten Besuche, Fahrten und Streckenverläufe vorübergehend zur Anzeige außerhalb
          gemeinsamer Zwischenspeicher. Aufzeichnung und Verlauf bleiben in Dawarich.
        </p>
        <p>
          Für einen selbst gewählten externen Server gelten die Regeln seines Betreibers. Bei einem
          von uns betriebenen Dawarich erhält der Dienst über die gemeinsame Anmeldung Ihre
          Kontokennung, Ihren Namen und Ihre E-Mail-Adresse. Der gesonderte Verlauf kann nach dem
          Trennen, Abschalten des Dienstes und Löschen des OpenMapX-Kontos fortbestehen. Verwalten
          Sie ihn in Dawarich oder wenden Sie sich für Auskunft und Löschung an uns.
        </p>
      </Section>
      <Section title={T.reviews}>
        <p>
          Wenn Sie uns beauftragen, ein Foto hochzuladen oder eine Bewertung zu veröffentlichen,
          verarbeiten wir die dafür erforderlichen Angaben (Art. 6 Abs. 1 lit. b DSGVO). Sie
          bestätigen jeden Upload gesondert und wählen die Lizenz für Ihre Bewertung.
        </p>
        <p>
          Wo Bewertungen verfügbar sind, senden wir zum Abruf die Ortskoordinaten an{" "}
          <Link href="https://mangrove.reviews/terms">
            Mangrove (Open Reviews Association, Schweiz)
          </Link>
          . Beim zentralen Signaturdienst verwahrt Mangrove Ihren Schlüssel und kann für Sie
          signieren. Wir leiten Sitzungstoken und Inhalte weiter. Der gewählte Anmeldedienst
          übermittelt Mangrove eine Kontokennung und einen Anzeigenamen. Der Tab speichert das Token
          (üblicherweise 24 Stunden gültig) und kann beim erneuten Verbinden einen Entwurf eine
          Stunde lang wiederherstellen. Bei lokaler Signatur speichern wir öffentlichen Schlüssel,
          verschlüsselten privaten Schlüssel und Entsperreinstellungen bis zum Ersetzen, Entfernen
          oder Löschen des Kontos.
        </p>
        <p>
          <strong>
            Bestätigte Foto-Uploads sind sofort öffentlich, auch wenn Sie die Bewertung abbrechen.
          </strong>{" "}
          Die Neukodierung entfernt eingebettete Metadaten. Gesichter, Schilder und andere sichtbare
          Details bleiben. Mit der Veröffentlichung verknüpfen Sie Ihren öffentlichen Schlüssel, den
          angezeigten Namen, Server, Ort, Bewertung, Text und freiwillige Angaben und Bilder unter
          der gewählten Lizenz. Der Schlüssel macht Beiträge einander zuordenbar.
        </p>
        <p>
          Zum Löschen benötigen Sie den Signaturzugang. Löschen Sie Beiträge, bevor Sie Schlüssel
          oder Signaturkonto entfernen. Eine Löschung des OpenMapX-Kontos zieht Beiträge nicht
          zurück. Mehrfach genutzte Fotos, Antworten und fremde Kopien können bleiben.
        </p>
      </Section>
      <Section title={T.osmContributions}>
        <p>
          Mit gesonderter Schreibberechtigung senden wir Änderungen oder Hinweise, Orts- oder
          Elementbezug, Position und Angaben zum Änderungssatz an OpenStreetMap. Ihre verknüpfte
          Identität und Beiträge können nach dem Trennen oder Löschen hier in der öffentlichen
          Historie bleiben. Gegen Doppeleinreichungen gelten Sperren für zwei Minuten. Verweise auf
          erfolgreiche Einreichungen bleiben 24 Stunden.
        </p>
      </Section>
      <Section title={T.extensions}>
        <IntegrationPrivacyNotices
          integrations={notices}
          incomplete={props.integrations === null || !legal.runtime}
          locale="de"
          empty="Es liegen keine zusätzlichen Hinweise zu Erweiterungen vor."
          unavailable="Die Hinweise zu Erweiterungen konnten nicht geladen werden. Bitte laden Sie die Seite neu."
        />
      </Section>
      <Section title={T.thirdParty}>
        <p>
          Je nach Funktion senden wir nötige Teile Ihrer Anfrage an die folgenden Dienste. Bei einer
          direkten Verbindung sieht der Anbieter auch IP-Adresse und Browserdaten. Auch eigene oder
          beauftragte Such-, Routen- und Kartenserver des Betreibers können diese Angaben
          verarbeiten. Eine Serveranfrage kann den Ort oder Kartenausschnitt verraten, selbst wenn
          der Anbieter die IP-Adresse unseres Servers sieht. Öffnen Sie eine Gruppe für
          Einzelheiten. Die <Link href="/terms">Nutzungsbedingungen</Link> nennen auch Quellen lokal
          verarbeiteter Daten.
        </p>
        <p>
          Folgen Sie einem Link zu Buchungs-, Fahr-, Flug- oder Lieferdiensten, erhält die gewählte
          Seite Verbindungsdaten und je nach Link vorausgefüllte Koordinaten, Haltepunkte,
          Reisedaten oder Personenzahlen. Dort gilt die jeweilige Datenschutzerklärung.
        </p>
        <Recipients {...props} locale="de" />
      </Section>
      <Section title={T.cookies}>
        <p>
          Wir nutzen Cookies und Gerätespeicher für Anmeldung, Sicherheit, Sprache, gewählte
          Einstellungen, Offline-Downloads und angeforderte Funktionen. In Deutschland gilt § 25
          Abs. 2 TDDDG für die Übertragung und unbedingt erforderliche Zugriffe für ausdrücklich
          gewünschte Dienste. Freiwillige Speicherung erfolgt mit Einwilligung (§ 25 Abs. 1 TDDDG
          und bei personenbezogenen Daten Art. 6 Abs. 1 lit. a DSGVO).
        </p>
        <ul>
          <li>
            <strong>Geräteeinstellungen.</strong> Suchverlauf einschließlich Zielen, letzte
            Kartenansicht und offline gespeicherte Orte sind zunächst ausgeschaltet. Beim
            Ausschalten in den Einstellungen wird die jeweilige Kopie entfernt. Optionale Daten
            zuletzt betrachteter Karten können besuchte Bereiche erkennen lassen. Daten zur Lage von
            3D-Objekten bleiben bis zu 7 Tage, Modelle bis zu 30 Tage. Sie können sie unter Speicher
            löschen.
          </li>
          <li>
            <strong>Gemeinsam genutzte Geräte.</strong> Andere können die lokale Kopie von Listen,
            Koordinaten, Labels und Notizen offline oder während der Anmeldeprüfung sehen. Eine
            bestätigte Abmeldung entfernt sie. Parkmarkierungen, Timer, Notizen und Einstellungen
            können bleiben. Entfernen Sie diese oder löschen Sie die Websitedaten. Die Einstellungen
            für Verlauf, Kartenansicht und Offline-Nutzung gelten in diesem Browser auch bei
            späteren Anmeldungen. Beim Teilen oder Navigieren zu einer Markierung wird deren
            Standort übermittelt.
          </li>
          <li>
            <strong>Speicher installierter Erweiterungen</strong> in localStorage und IndexedDB (
            <code>openmapx:ext:&lt;id&gt;</code>, Verzeichnis{" "}
            <code>openmapx:extensions:storage-owners</code>) kann mehreren Konten zugänglich sein.
            Er wird in der Regel geleert, wenn Sie Ihr Konto in diesem Browser löschen.
          </li>
          <li>
            <strong>Service-Worker-Cache.</strong> Öffentliche Programmdateien, Schriften und lokale
            Kacheln können bleiben. Solange Gebiete heruntergeladen sind, behalten der Browser und
            die Android-App auch eine Kopie von OpenMapX ohne Kontodaten. Lokale Kacheln verfallen
            nach 30 Tagen, Erweiterungsdateien (<code>openmapx:integration-files</code>) nach
            30 Tagen ohne Nutzung. Downloads können nach der Abmeldung bleiben. Entfernen Sie
            Gebiete auf jedem Gerät und in der App für jeden Server einzeln. Die lokale Bereinigung
            nach Kontolöschung kann fehlschlagen und erreicht keine anderen Geräte.
          </li>
        </ul>
      </Section>
      <Section title={T.caching}>
        <p>
          Um schneller zu antworten und externe Anfragen zu begrenzen (Art. 6 Abs. 1 lit. f DSGVO),
          verwenden wir Ergebnisse wie Routen, Orte und Wetter erneut. Schlüssel oder Ergebnisse
          können Anfragen und Koordinaten erkennen lassen. Viele Einträge verfallen nach Minuten bis
          48 Stunden, manche nach einer Woche. Öffentliche Datensätze können länger bleiben.
        </p>
      </Section>
      <Section title={T.email}>
        <p>
          Für Konto- und Sicherheitsnachrichten nutzen wir E-Mail-Adresse und Nachrichteninhalt.
          Supportanfragen bearbeiten wir zur Vertragserfüllung oder in unserem berechtigten
          Interesse an der Problemlösung (Art. 6 Abs. 1 lit. b oder f DSGVO) bis zur Klärung,
          vorbehaltlich gesetzlicher Fristen und Rechtsansprüche.
        </p>
        <MailProvider disclosures={disclosures} locale="de" />
      </Section>
      <Section title={T.rights}>
        <p>
          Wenden Sie sich für Auskunft, Berichtigung, Löschung, Einschränkung oder
          Datenübertragbarkeit im Rahmen der Art. 15–20 DSGVO an uns. Sie können Einwilligungen
          jederzeit über dieselben Einstellungen oder durch Mitteilung an uns widerrufen. Die
          Rechtmäßigkeit der bisherigen Verarbeitung bleibt unberührt.
        </p>
        <p>
          <strong>
            Widerspruchsrecht (Art. 21 DSGVO). Sie können einer Verarbeitung aufgrund berechtigter
            Interessen aus Gründen Ihrer besonderen Situation widersprechen. Wir müssen sie
            einstellen, sofern keine zwingenden überwiegenden Gründe oder Rechtsansprüche die
            Fortsetzung rechtfertigen.
          </strong>
        </p>
        <p>
          Sie können sich bei einer Aufsichtsbehörde beschweren, insbesondere an Ihrem Wohnort,
          Arbeitsplatz oder am Ort des vermuteten Verstoßes (Art. 77 DSGVO).{" "}
          {supervisoryAuthority && (
            <>
              Für uns ist{" "}
              <Link href={safeHref(supervisoryAuthorityUrl)}>{supervisoryAuthority}</Link>{" "}
              zuständig.
            </>
          )}
        </p>
        <p>
          In den Kontoeinstellungen können Sie nach erneuter Anmeldung Ihre Daten als Archiv
          herunterladen. Das fertige Archiv bewahren wir nicht auf. Ausgewählte Browserdaten laden
          Sie separat herunter. Fragen Sie uns nach verwalteten Standortverläufen, Sicherungen und
          fehlenden Einträgen. Siehe <Link href="/delete-account">Konto löschen</Link>.
        </p>
      </Section>
      <Section title={T.retention}>
        <p>
          Konto und synchronisierte Inhalte bleiben bis zur Löschung bestehen. Für weitere Daten
          gelten die folgenden Fristen. Die regelmäßige Bereinigung kann später erfolgen. Eine
          laufende Datenschutzanfrage kann die Löschung betroffener Daten bis zum Abschluss
          aufschieben.
        </p>
        <ul>
          <li>
            <strong>Datenschutzanfragen.</strong> Wir verarbeiten Angaben zu Identität und Prüfung,
            Schriftverkehr und Vorgangsdaten zur Erfüllung gesetzlicher Pflichten (Art. 6 Abs. 1
            lit. c und Art. 12–23 DSGVO). Zum Nachweis und zur Abwehr von Ansprüchen bleiben
            Vorgangsdaten {legal.dsarCaseRetentionDays} Tage nach Abschluss erhalten (Art. 6 Abs. 1
            lit. f).
          </li>
          <li>
            <strong>Sitzungen, Anmeldebestätigungen und Token verbundener Apps</strong> werden
            30 Tage nach ihrem Ablauf gelöscht.
          </li>
          <li>
            <strong>Freigabelinks</strong> bleiben bis zum Widerruf oder zur Kontolöschung. Einen
            befristeten Link löschen wir 30 Tage nach seinem Ablauf.
          </li>
          <li>
            <strong>Der Zugriff auf eine geteilte Liste</strong> bleibt, bis eines der beiden Konten
            ihn beendet oder die Liste oder eines der beiden Konten gelöscht wird.
          </li>
          <li>
            <strong>Offline-Pakete.</strong> Die zugehörigen Einträge bleiben bis zum Entfernen oder
            zur Kontolöschung. Wiederhergestellte Einträge ohne Konto werden nach 30 Tagen zur
            Löschung fällig.
          </li>
          <li>
            <strong>Belege administrativer Änderungen</strong> löschen wir ein Jahr nach der
            Änderung. Der neueste Beleg je Konto und Integration bleibt bis zur Ablösung erhalten.
          </li>
          <li>
            <strong>Protokoll administrativer Tätigkeiten.</strong> Einträge einschließlich
            IP-Adresse und Browser werden nach {legal.auditLogRetentionDays} Tagen gelöscht.
          </li>
          <li>
            <strong>Aufzeichnungen über Offenlegungen</strong> bewahren wir drei Jahre auf.
          </li>
          <IntegrationRetentionItems integrations={notices} locale="de" />
          <li>
            <strong>Sicherungskopien</strong> bleiben bis zu {legal.backupRetentionDays} Tage und
            dienen nur der Wiederherstellung nach einem Ausfall. Kürzlich gelöschte Daten können bis
            zum Ablauf enthalten sein. Diese Instanz löscht jede Sicherung, wenn diese Frist endet.{" "}
            {backupTarget && (
              <>
                {backupTarget.encrypted === null
                  ? `${backupTarget.label} ist als Ziel für externe Kopien eingerichtet.`
                  : `Die bei ${backupTarget.label} gespeicherten Sicherungsdateien sind ${backupTarget.encrypted ? "verschlüsselt" : "nicht verschlüsselt"}.`}{" "}
                Für Kopien dort soll die Ablaufregel des Speicheranbieters dieselbe
                Aufbewahrungsfrist durchsetzen.{" "}
              </>
            )}
            Bei der Wiederherstellung wenden wir ein pseudonymes Löschjournal an. Fragen richten Sie
            an {legal.dataRequestEmail}.
          </li>
        </ul>
      </Section>
      <Section title={T.security}>
        <p>
          Wir beschränken Zugriffe und nutzen Protokolle und Sicherungen zum Schutz von Konten, zur
          Untersuchung von Missbrauch und zur Wiederherstellung des Dienstes (Art. 6 Abs. 1 lit. f
          DSGVO). Nutzen Sie HTTPS und schützen Sie Ihr Gerät und Freigabelinks. Die
          Kontosynchronisierung ist nicht Ende-zu-Ende-verschlüsselt.
        </p>
      </Section>
      <Section title={T.children}>
        <p>
          Der Dienst richtet sich an die Allgemeinheit. Ist für die Einwilligung eines Kindes die
          Zustimmung der Sorgeberechtigten erforderlich, müssen diese sie erteilen. Bitte melden Sie
          uns eine mögliche unrechtmäßige Verarbeitung von Kinderdaten.
        </p>
      </Section>
      <Section title={T.changes}>
        <p>
          Wir veröffentlichen Änderungen hier und weisen vor Inkrafttreten auf wesentliche
          Änderungen hin. Erfordert eine neue Nutzung eine erneute Einwilligung, fragen wir Sie
          nochmals.
        </p>
      </Section>
    </>
  );
}
