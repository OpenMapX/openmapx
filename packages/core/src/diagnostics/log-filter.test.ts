import { describe, expect, it } from "vitest";
import { CORPUS, PLANTED } from "./__fixtures__/log-corpus";
import { filterServiceLogLines, filterText, isDroppedLine } from "./log-filter";
import {
  normalizeDiagnosticLine,
  removeLinks,
  safeProcessDiagnostic,
  scrubPersonalData,
} from "./scrub";

const context = { domain: PLANTED.domain, instanceDir: PLANTED.instanceDir };

describe("diagnostic log filtering", () => {
  it("plants every value somewhere in the corpus", () => {
    for (const value of Object.values(PLANTED)) {
      expect(
        CORPUS.some(({ line }) => line.includes(value)),
        value,
      ).toBe(true);
    }
  });

  it("lets no planted value survive any line of the corpus", () => {
    for (const { service, line } of CORPUS) {
      const { lines } = filterServiceLogLines(service, [line], context);
      for (const out of lines) {
        for (const value of Object.values(PLANTED)) expect(out).not.toContain(value);
        expect(out).not.toMatch(/\d{1,3}\.\d{3,}\s*[,;\s]\s*\d{1,3}\.\d{3,}/);
      }
    }
  });

  it("drops request lines, prefixed database details, geocoder searches and invalid pino", () => {
    expect(filterServiceLogLines("api", ["not json at all"], context)).toEqual({
      lines: [],
      dropped: 1,
    });
    expect(
      filterServiceLogLines(
        "nominatim",
        ["2026-11-25 10:00:00: Query: GET /search?q=x HTTP/1.1"],
        context,
      ).lines,
    ).toEqual([]);
    expect(
      filterServiceLogLines(
        "postgis",
        ["2026-11-25 10:00:00.000 UTC [1] DETAIL:  Key (name)=(A B)", "STATEMENT:  SELECT 1"],
        context,
      ).dropped,
    ).toBe(2);
    for (const id of ["photon", "tachyon"]) {
      expect(filterServiceLogLines(id, ["search failed: Some Street 1"], context).lines).toEqual(
        [],
      );
    }
    expect(
      filterServiceLogLines("pelias-api", ["Query for q=Main+Street took 3ms"], context).lines,
    ).toEqual([]);
  });

  it.each(["GET", "POST", "PUT", "DELETE", "HEAD", "PATCH", "OPTIONS"])(
    "drops %s request text anywhere in the rendered message",
    (method) => {
      const msg = `request ${method} /search?q=Some+Street finished`;
      expect(isDroppedLine(null, msg)).toBe(true);
      expect(
        filterServiceLogLines(
          "api",
          [JSON.stringify({ time: 1764064800000, level: 30, msg })],
          context,
        ),
      ).toEqual({ lines: [], dropped: 1 });
    },
  );

  it("keeps and filters plain-text lines of web and ops-agent", () => {
    expect(
      filterServiceLogLines(
        "web",
        ["Error: upstream https://api.example.com/v1/x?k=1 failed"],
        context,
      ).lines,
    ).toEqual(["Error: upstream https://api.example.com/<path> failed"]);
    expect(
      filterServiceLogLines("ops-agent", ['Integration "x" is not loaded: missing key'], context)
        .lines,
    ).toEqual(['Integration "x" is not loaded: missing key']);
    const auditLine = `{"event":"ops.operation","kind":"service.restart","caller":"api","target":"${PLANTED.uuid}"}`;
    expect(filterServiceLogLines("ops-agent", [auditLine], context).lines).toEqual([
      '{"event":"ops.operation","kind":"service.restart","caller":"api","target":"<uuid>"}',
    ]);
  });

  it("applies the drop rules to every line of a multi-line job error", () => {
    expect(
      filterText(
        'duplicate key value violates unique constraint "user_name_key"\nDETAIL:  Key (name)=(Erika Mustermann) already exists.\nSTATEMENT:  SELECT 1\nready',
        context,
      ),
    ).toBe('duplicate key value violates unique constraint "user_name_key"\nready');
  });

  it("replaces queries without a scheme, every coordinate form and the parent domain", () => {
    expect(filterText("see /search?q=Marienplatz+8+München&x=1 now", context)).toBe(
      "see /search?<query> now",
    );
    expect(
      filterText(
        "at 48.137154;11.576124 and lon=11.57612&lat=48.13715 and 48.1371 11.5761",
        context,
      ),
    ).toBe("at <coordinate> and <coordinate> and <coordinate>");
    expect(filterText("www.example.org and example.org", context)).toBe("<domain> and <domain>");
    expect(filterText("registry.maps.example.org/x@sha256:abc", context)).toBe(
      "<domain>/x@sha256:abc",
    );
  });

  it("keeps only the useful pino fields", () => {
    const line = JSON.stringify({
      level: 50,
      time: 1764064800000,
      msg: "migration failed",
      err: { type: "DatabaseError", message: "secret" },
      req: { url: "/search?q=Some+Street" },
      hostname: "private-host",
      pid: 123,
    });
    for (const service of ["api", "data-manager"]) {
      expect(filterServiceLogLines(service, [line], context)).toEqual({
        lines: ["2025-11-25T10:00:00.000Z 50 migration failed (DatabaseError)"],
        dropped: 0,
      });
    }
  });

  it.each([
    "null",
    "[]",
    "42",
    '"secret"',
    "{}",
    '{"time":1e100,"level":30,"msg":"secret"}',
    '{"time":"invalid","level":30,"msg":"secret"}',
    '{"time":1764064800000,"level":30,"msg":{"secret":"value"}}',
  ])("fails closed for malformed pino records: %s", (line) => {
    expect(filterServiceLogLines("api", [line], context)).toEqual({ lines: [], dropped: 1 });
  });

  it("replaces credentials of any scheme, the domain and its subdomains, the instance path", () => {
    expect(filterText(`amqp://worker:${PLANTED.password}@queue:5672/`, context)).toBe(
      "amqp://<credentials>@queue:5672/",
    );
    expect(filterText("see https://tiles.example.com/styles/a?key=1#x", context)).toBe(
      "see https://tiles.example.com/<path>",
    );
    expect(filterText(`tiles.${PLANTED.domain} and MAPS.EXAMPLE.ORG`, context)).toBe(
      "<domain> and <domain>",
    );
    expect(filterText(`${PLANTED.instanceDir}/infra/docker`, context)).toBe(
      "<instance>/infra/docker",
    );
    expect(filterText("example.org.evil.net", context)).toBe("example.org.evil.net");
  });

  it("keeps versions, durations and timestamps", () => {
    expect(
      filterText("postgres 18.3.6 took 12.5ms at 2026-11-25T10:00:00Z, 10:00:00.123", context),
    ).toBe("postgres 18.3.6 took 12.5ms at 2026-11-25T10:00:00Z, 10:00:00.123");
  });

  it("removes every scheme and www link from notification titles", () => {
    expect(removeLinks("See https://evil.example/x and www.evil.example now")).toBe(
      "See [link removed] and [link removed] now",
    );
    expect(removeLinks("amqp://worker:pass@queue/ custom+test://host/path WWW.example.org/x")).toBe(
      "[link removed] [link removed] [link removed]",
    );
    expect(removeLinks(filterText("See https://maps.example.org/private now", context))).toBe(
      "See [link removed] now",
    );
  });
});

describe("personal data scrubbing", () => {
  it.each([
    ["extension-demo-unreachable:10.1.2.3", "extension-demo-unreachable:<ip>"],
    ["addr:10.1.2.3", "addr:<ip>"],
    ["dial tcp:192.168.1.10:8123", "dial tcp:<ip>:8123"],
    ["x:2001:db8::1", "x:<ip>"],
    ["addr:2001:db8::1", "addr:<ip>"],
    ["10.0.0.5:5432", "<ip>:5432"],
    ["release 1.4.2 config.json 10:00:00", "release 1.4.2 config.json 10:00:00"],
    ["addr:999.1.2.3", "addr:999.1.2.3"],
    ["203.0.113.47:51234", "<ip>:51234"],
    ["peer 10.0.0.5:5432", "peer <ip>:5432"],
    ["ip\t203.0.113.4", "ip <ip>"],
    ["48.137154\t11.576124", "<coordinate>"],
    ["48.137154 N, 11.576124 E", "<coordinate>"],
    ["Lat 48.137154 Lon 11.576124", "<coordinate> <coordinate>"],
    ["48.137154 S; 11.576124 W", "<coordinate>"],
    ["password=[redacted]", "password=[redacted]"],
    ["password=[redacted]private-tail", "password=[redacted]"],
    ["Cookie: [redacted]; session=private-tail", "Cookie: [redacted]"],
    ['password="private value"', "password=[redacted]"],
    ["jdbc:postgresql://db/a?user=u&password=p", "jdbc:postgresql://db/<path>"],
    ["checks passed: 12", "checks passed: 12"],
    ["keyboard=ready", "keyboard=ready"],
    ["monkey: ready", "monkey: ready"],
    ["author=operator", "author=operator"],
    ["DB_PASSWORD=private", "DB_PASSWORD=[redacted]"],
    ["api_key=private", "api_key=[redacted]"],
    ["x-api-key: private", "x-api-key: [redacted]"],
    ["apiKey=private", "apiKey=[redacted]"],
  ])("preserves boundaries and existing redactions at every entry point: %s", (input, expected) => {
    expect(scrubPersonalData(input, {})).toBe(expected);
    expect(filterText(input, {})).toBe(expected);
    expect(filterServiceLogLines("web", [input], {})).toEqual({ lines: [expected], dropped: 0 });
  });

  it.each([
    ["one\ntwo", "one two"],
    ["one\rtwo", "one two"],
    ["one\ttwo", "one two"],
    ["one\u0000\u0007two", "one two"],
    ["one\u001b[31mtwo", "one two"],
    ["one\u001b]0;title\u0007two", "one two"],
    ["one\u009btwo", "one two"],
    ["one\u200btwo", "one two"],
    ["one\ntok\u0000en=two", "one token=two"],
  ])("spaces out controls instead of joining tokens: %s", (input, expected) => {
    expect(normalizeDiagnosticLine(input)).toBe(expected);
  });

  it.each([
    "line1\nSTATEMENT: INSERT Erika",
    "multi\nDETAIL: Key (name)=(Erika)",
    "line1\rDETAIL: Key (name)=(Erika)",
    "LOG: x\tDETAIL: Erika",
    "\u009bDETAIL: Erika",
    "x\u009bDETAIL: Erika",
    "DETAIL\u200b: Erika",
    "DETAIL\u200c: Erika",
    "DETAIL\u200d: Erika",
    "DETAIL\u2060: Erika",
    "DETAIL\ufeff: Erika",
    "DE\u0000TAIL: Erika",
  ])("drops database values after control normalization: %s", (msg) => {
    expect(isDroppedLine(null, msg)).toBe(true);
    expect(filterText(msg, {})).not.toContain("Erika");
    expect(filterServiceLogLines("postgis", [msg], {})).toEqual({ lines: [], dropped: 1 });
    for (const record of [
      { time: 1, level: 30, msg },
      { time: 1, level: 30, msg: "failed", err: { type: msg } },
    ]) {
      expect(filterServiceLogLines("api", [JSON.stringify(record)], {})).toEqual({
        lines: [],
        dropped: 1,
      });
    }
  });

  it.each(["G\u0000ET /private/Erika", "G\u001b[31mET /private/Erika"])(
    "drops requests with control-separated method letters: %s",
    (msg) => {
      expect(filterText(msg, {})).toBe("");
      expect(filterServiceLogLines("web", [msg], {})).toEqual({ lines: [], dropped: 1 });
    },
  );

  it.each([
    ["Update 1.4.2 available", "Update 1.4.2 available"],
    ["Node.js", "Node.js"],
    ["config.json", "config.json"],
    ["e.g.", "e.g."],
    ["see https://evil.example/x", "see [link removed]"],
    ["see //evil.example/x", "see [link removed]"],
    ["see evil.example/x", "see [link removed]"],
    ["see evil.example", "see [link removed]"],
    ["see example.com", "see [link removed]"],
    ["see example.de/path", "see [link removed]"],
  ])("removes title links while preserving ordinary dotted text: %s", (input, expected) => {
    expect(removeLinks(input)).toBe(expected);
  });

  it.each([
    '{"password":"planted-private-value"}',
    '{"TOKEN": "planted-private-value"}',
    '{"secret":"planted-private-value"}',
    '{"apiKey":"planted-private-value"}',
    '{"client_secret":"planted-private-value"}',
    "DB_PASSWORD=planted-private-value",
    "PGPASSWORD=planted-private-value",
    "SMTP_PASS=planted-private-value",
    "refresh_token=planted-private-value",
    "SERVICE_SECRET=planted-private-value",
    "SERVICE_KEY=planted-private-value",
    "x-api-key: planted-private-value",
    "aws_secret_access_key=planted-private-value",
    "Cookie: sid=public; session=planted-private-value",
    "Set-Cookie: sid=planted-private-value; Secure; HttpOnly",
    'password="planted-private-value with spaces"',
    'password="escaped \\" planted-private-value"',
    "Authorization: Bearer planted-private-value",
    '{"authorization":"Bearer planted-private-value"}',
    "AGE-SECRET-KEY-1PLANTEDPRIVATEVALUE1234",
    "AGE-SECRET-KEY-PQ-1PLANTEDPRIVATEVALUE1234",
    "age-secret-key-1plantedprivatevalue1234",
    "key=aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV",
    "value=aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV",
    "postgresql://openmapx:hun@ter2@db",
    `${"custom".repeat(10)}://openmapx:hun@ter2@db`,
  ])("redacts secret text at every diagnostic entry point: %s", (input) => {
    for (const output of [
      scrubPersonalData(input, {}),
      filterText(input, {}),
      ...filterServiceLogLines("web", [input], {}).lines,
    ]) {
      expect(output).not.toContain("planted-private-value");
      expect(output).not.toMatch(/plantedprivatevalue/i);
      expect(output).not.toContain("aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV");
      expect(output).not.toContain("ter2");
    }
  });

  it.each([
    "[1] \u001b[1mDETAIL\u001b[0m: Key (name)=(Erika)",
    "DETAIL\u0000: Key (name)=(Erika)",
    "\u0007STATEMENT: INSERT ('Erika')",
    "[1]DETAIL: Key (name)=(Erika)",
    'CONTEXT: COPY t, line 1, column c: "Erika"',
    "HINT: Erika is already present",
  ])("drops normalized database value-bearing lines: %s", (msg) => {
    expect(isDroppedLine(null, msg)).toBe(true);
    expect(filterText(msg, {})).toBe("");
    expect(filterServiceLogLines("postgis", [msg], {})).toEqual({ lines: [], dropped: 1 });
    expect(filterServiceLogLines("api", [JSON.stringify({ time: 1, level: 30, msg })], {})).toEqual(
      { lines: [], dropped: 1 },
    );
  });

  it.each(["Nominatim", "PHOTON", "PeLiAs-api", "dawarich", "Dawarich-sidekiq", "LOCAL-AI"])(
    "excludes every line of privacy-sensitive service %s",
    (service) => {
      const lines = ["ready", "s\u0000earch Erika", "text=Marienplatz+8 took 3ms"];
      expect(filterServiceLogLines(service, lines, {})).toEqual({ lines: [], dropped: 3 });
    },
  );

  it.each([
    '{"lat":48.137154,"lon":11.576124}',
    "lng=11.576124&lat=48.137154",
    "latitude=48.137154&longitude=11.576124",
    "lat: 48.137154 lng: 11.576124",
    "point=48.137154%2C11.576124",
    "point=48.137154%3B11.576124",
    "x=48.137154 y=11.576124",
  ])("scrubs labeled and encoded coordinates: %s", (input) => {
    expect(filterText(input, {})).not.toContain("48.137154");
    expect(filterText(input, {})).not.toContain("11.576124");
  });

  it.each(["erika.mustermann%40example.net", "erika@münchen.de", "user@localhost"])(
    "scrubs email variant %s",
    (input) => expect(scrubPersonalData(input, {})).toBe("<email>"),
  );

  it("scrubs padded IP addresses and home paths on path boundaries", () => {
    expect(scrubPersonalData("203.000.113.047", {})).toBe("<ip>");
    expect(scrubPersonalData("/home/erika/openmapxother", context)).toBe(
      "<instance>/openmapxother",
    );
    expect(scrubPersonalData("/home/erika /home/erikab /home/erika/openmapx", context)).toBe(
      "<instance> /home/erikab <instance>",
    );
    expect(scrubPersonalData("/Users/erika/logs", { instanceDir: "/Users/erika/map" })).toBe(
      "<instance>/logs",
    );
    expect(scrubPersonalData("/srv/maps-other /srv/maps/file", { instanceDir: "/srv/maps" })).toBe(
      "/srv/maps-other <instance>/file",
    );
  });

  it.each([
    '{"event":"ops.operation","kind":"stack.start","caller":"api"}',
    '{"ops.kind":"backup.schedule.run","file":"report-v1.json"}',
    "job-failed:data-manager:transit.sync",
    "operation release.inspect failed",
    "system.update service.restart backup.schedule.run",
    "Loading config.yaml report-v1.json README.md deploy.sh util.py lib.rs job.pl",
    "at Server.listen (server.js:12:34)",
    "Mu\u0308nchen हिन्दी 👩‍💻",
  ])("keeps diagnostic text intact: %s", (line) => {
    expect(removeLinks(filterText(line, {}))).toBe(line);
  });

  it("removes a bare link without losing the surrounding JSON fields", () => {
    expect(removeLinks('{"kind":"stack.start","host":"evil.photography/path"}')).toBe(
      '{"kind":"stack.start","host":"[link removed]"}',
    );
    expect(removeLinks("redirect/evil.org")).not.toContain("evil.org");
    expect(removeLinks("backup.museum evil.run evil.sh/path")).toBe(
      "[link removed] [link removed] [link removed]",
    );
  });

  it("filters disguised credentials, database details and labeled IPv6 addresses", () => {
    expect(filterText("pass\u0301word=private", {})).not.toContain("private");
    expect(filterText("pass\u0001word=private", {})).not.toContain("private");
    expect(filterText("DE\u00adTAIL: private", {})).toBe("");
    expect(filterText("G\u0301ET /private", {})).toBe("");
    expect(filterText("udp:addr:2001:db8::1", {})).toBe("udp:addr:<ip>");
  });

  it("removes bare and protocol-relative links from titles", () => {
    expect(removeLinks("evil.museum evil.photography evil.pl/x")).toBe(
      "[link removed] [link removed] [link removed]",
    );
    expect(removeLinks("see evil.example/x and //host/x and evil.example now")).toBe(
      "see [link removed] and [link removed] and [link removed] now",
    );
    expect(removeLinks("see (evil.example/x) now")).toBe("see [link removed] now");
  });

  it("removes a whole mail address, not only its domain", () => {
    expect(removeLinks("mail erika.m+ops@example.net now")).toBe("mail [link removed] now");
  });

  it("removes hosts under private network suffixes", () => {
    expect(removeLinks("nas.internal nas.local router.lan box.localdomain pc.home")).toBe(
      "[link removed] [link removed] [link removed] [link removed] [link removed]",
    );
  });

  it("scrubs configured domains followed by sentence punctuation", () => {
    expect(scrubPersonalData("ready at maps.example.org.", context)).toBe("ready at <domain>.");
  });

  it.each([")", "]", ",", "."])("keeps URL closing punctuation %s", (punctuation) => {
    expect(scrubPersonalData(`(https://h/private${punctuation}`, {})).toBe(
      `(https://h/<path>${punctuation}`,
    );
  });

  it("fails closed on oversized adversarial lines without blocking the event loop", () => {
    const started = performance.now();
    for (const prefix of ["a", "a.", "-", "\u001b["]) {
      const input = `${prefix.repeat(300_000)} password=private-tail`;
      expect(filterText(input, context)).not.toContain("private-tail");
      expect(filterServiceLogLines("web", [input], context).lines.join("")).not.toContain(
        "private-tail",
      );
      expect(scrubPersonalData(input, context)).not.toContain("private-tail");
      expect(removeLinks(input)).not.toContain("private-tail");
    }
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("keeps adversarial inputs within the accepted line limit fast", () => {
    const started = performance.now();
    for (const prefix of ["a", "a.", ":", "x:", "-", "\u001b[", "DETAIL ", "48.137154 N, "]) {
      const input = prefix.repeat(Math.floor(8000 / prefix.length));
      filterText(input, context);
      filterServiceLogLines("web", [input], context);
      scrubPersonalData(input, context);
      removeLinks(input);
    }
    expect(performance.now() - started).toBeLessThan(500);
  });

  it.each([
    ["2001:db8:0:0:0:8a2e:370:7334", "<ip>"],
    ["2001:db8::8a2e:370:7334", "<ip>"],
    ["::1", "<ip>"],
    ["::", "<ip>"],
    ["peer [2001:db8::1]:5672", "peer <ip>:5672"],
    ["::ffff:203.0.113.47", "<ip>"],
    ["0.0.0.0 255.255.255.255", "<ip> <ip>"],
    ["999.0.0.0 10:00:00", "999.0.0.0 10:00:00"],
    ["peer 203.0.113.47. peer 2001:db8::1.", "peer <ip>. peer <ip>."],
  ])("handles IP addresses without redacting timestamps: %s", (input, expected) => {
    expect(scrubPersonalData(input, {})).toBe(expected);
  });

  it("honours domain boundaries and missing context", () => {
    expect(
      scrubPersonalData("example.org.evil.net notexample.org example.org-x x.example.org", context),
    ).toBe("example.org.evil.net notexample.org example.org-x <domain>");
    expect(scrubPersonalData("maps.example.org", { domain: null, instanceDir: null })).toBe(
      "maps.example.org",
    );
    expect(scrubPersonalData("my.local local", { domain: "my.local" })).toBe("<domain> local");
    expect(
      scrubPersonalData("/home/erika/openmapx/infra", { instanceDir: `${PLANTED.instanceDir}/` }),
    ).toBe("<instance>/infra");
  });

  it("scrubs every coordinate form, JWTs, long hex and mixed base64 tokens", () => {
    expect(scrubPersonalData("lat=-48.13715&lon=11.57612 lon=11.57612&lat=-48.13715", {})).toBe(
      "<coordinate> <coordinate>",
    );
    expect(scrubPersonalData("-48.137154, 11.576124 -48.137154 ; -11.576124", {})).toBe(
      "<coordinate> <coordinate>",
    );
    expect(
      scrubPersonalData(`${PLANTED.jwt} ${PLANTED.hex} aB1_aB1_aB1_aB1_aB1_aB1_aB1_aB1_`, {}),
    ).toBe("<token> <token> <token>");
    expect(scrubPersonalData("/a/long/lowercase/path/without/any/digits", {})).toBe(
      "/a/long/lowercase/path/without/any/digits",
    );
  });

  it("scrubs hexadecimal runs even inside underscore-delimited identifiers", () => {
    expect(scrubPersonalData(`sha256_${PLANTED.hex}_digest`, {})).toBe("sha256_<token>_digest");
  });

  it("scrubs URL userinfo and tails after configured domains have become placeholders", () => {
    expect(
      scrubPersonalData("custom://user:pass@maps.example.org/private?q=secret#part", context),
    ).toBe("custom://<credentials>@<domain>/<path>");
    expect(
      scrubPersonalData(
        "custom://host/ custom://host custom://host?private custom://host#private",
        {},
      ),
    ).toBe("custom://host/ custom://host custom://host/<path> custom://host/<path>");
    expect(
      scrubPersonalData("custom://host/user/erika@example.net/profile/ErikaMustermann", {}),
    ).toBe("custom://host/<path>");
    expect(scrubPersonalData(`custom://host/${PLANTED.jwt}/private-name`, {})).toBe(
      "custom://host/<path>",
    );
  });

  it("preserves the shared process diagnostic sanitization", () => {
    expect(
      safeProcessDiagnostic('\u001b[31mfailed\u001b[0m\u0000 password="secret with spaces"'),
    ).toBe("failed password=[redacted]");
  });
});
