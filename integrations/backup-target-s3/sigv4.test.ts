import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  canonicalS3Request,
  EMPTY_PAYLOAD_SHA256,
  encodeS3QueryComponent,
  MULTIPART_THRESHOLD,
  multipartPartSize,
  signS3Request,
} from "./sigv4.js";

const ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

interface SigningVector {
  source: string;
  input: {
    method: string;
    url: string;
    headers: Record<string, string>;
    payloadSha256: string;
    region: string;
    now: string;
  };
  canonicalRequest: string[];
  signedHeaders: string;
  signature: string;
}

const fixtureDir = new URL("./__fixtures__/sigv4/", import.meta.url);
const vectors = readdirSync(fixtureDir)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => {
    const vector = JSON.parse(readFileSync(new URL(file, fixtureDir), "utf8")) as SigningVector;
    return [file.replace(/\.json$/, ""), vector] as const;
  });

function inputOf(vector: SigningVector) {
  return {
    method: vector.input.method,
    url: new URL(vector.input.url),
    headers: vector.input.headers,
    payloadSha256: vector.input.payloadSha256,
    region: vector.input.region,
    accessKeyId: ACCESS_KEY_ID,
    secretAccessKey: SECRET_ACCESS_KEY,
    now: new Date(vector.input.now),
  };
}

describe("S3 signature version 4", () => {
  it("has the four published examples and the hand-computed cases", () => {
    expect(vectors.map(([name]) => name)).toEqual([
      "aws-get-bucket-lifecycle",
      "aws-get-bucket",
      "aws-get-object",
      "aws-put-object",
      "create-multipart-upload",
      "host-with-port",
      "list-continuation",
      "upload-part",
    ]);
  });

  it.each(vectors)("%s: builds the canonical request, then the signature", (_name, vector) => {
    const input = inputOf(vector);
    const canonical = canonicalS3Request(input);
    expect(canonical.canonicalRequest).toBe(vector.canonicalRequest.join("\n"));
    expect(canonical.signedHeaders).toBe(vector.signedHeaders);

    const headers = signS3Request(input);
    expect(headers.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY_ID}/${vector.input.now.slice(0, 10).replaceAll("-", "")}/${vector.input.region}/s3/aws4_request,SignedHeaders=${vector.signedHeaders},Signature=${vector.signature}`,
    );
    expect(headers["x-amz-date"]).toBe("20130524T000000Z");
    expect(headers["x-amz-content-sha256"]).toBe(vector.input.payloadSha256);
    expect(headers.host).toBe(input.url.host);
  });

  it("keeps the caller's headers and never signs an unsigned payload", () => {
    const headers = signS3Request({
      method: "HEAD",
      url: new URL("https://examplebucket.s3.amazonaws.com/a"),
      headers: { "Content-Type": "application/octet-stream" },
      payloadSha256: EMPTY_PAYLOAD_SHA256,
      region: "eu-central-1",
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      now: new Date("2026-12-01T10:11:12.345Z"),
    });
    expect(headers["Content-Type"]).toBe("application/octet-stream");
    expect(headers["x-amz-date"]).toBe("20261201T101112Z");
    expect(headers.authorization).toContain("/20261201/eu-central-1/s3/aws4_request,");
    expect(headers.authorization).toContain("SignedHeaders=content-type;host;");
    expect(JSON.stringify(headers)).not.toContain("UNSIGNED-PAYLOAD");
    expect(JSON.stringify(headers)).not.toContain(SECRET_ACCESS_KEY);
  });

  it("refuses a payload hash that is not a SHA-256 digest", () => {
    const [, vector] = vectors[0] ?? [];
    if (!vector) throw new Error("no signing vectors");
    expect(() =>
      signS3Request({
        ...inputOf(vector),
        payloadSha256: "UNSIGNED-PAYLOAD",
      }),
    ).toThrow(/payload/);
  });

  it("encodes query components per RFC 3986", () => {
    expect(encodeS3QueryComponent("a/b+c=d e~f-g_h.i*j")).toBe("a%2Fb%2Bc%3Dd%20e~f-g_h.i%2Aj");
    expect(encodeS3QueryComponent("ü")).toBe("%C3%BC");
  });
});

describe("multipart sizes", () => {
  it("never needs more than 9000 parts", () => {
    expect(Math.ceil((700 * GiB) / multipartPartSize(700 * GiB))).toBeLessThanOrEqual(9000);
    expect(Math.ceil((5 * 1024 * GiB) / multipartPartSize(5 * 1024 * GiB))).toBeLessThanOrEqual(
      9000,
    );
    expect(multipartPartSize(10 * MiB)).toBe(64 * MiB);
    expect(multipartPartSize(200 * MiB)).toBe(64 * MiB);
    expect(MULTIPART_THRESHOLD).toBe(64 * MiB);
  });

  it("takes a smaller minimum part size for tests and keeps the same arithmetic", () => {
    expect(multipartPartSize(3500, 1024)).toBe(1024);
    expect(multipartPartSize(9000 * 2048 + 1, 1024)).toBe(2049);
  });
});
