import { describe, expect, it } from "vitest";
import { CORPUS, PLANTED } from "./__fixtures__/log-corpus";
import { filterServiceLogLines, filterText, isDroppedLine } from "./log-filter";
import { removeLinks, safeProcessDiagnostic, scrubPersonalData } from "./scrub";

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
    expect(
      filterServiceLogLines("photon", ["search failed: Some Street 1"], context).lines,
    ).toEqual([]);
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
