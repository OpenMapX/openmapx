import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  Encrypter,
  generateHybridIdentity,
  generateX25519Identity,
  identityToRecipient,
} from "age-encryption";
import { describe, expect, it } from "vitest";
import {
  AGE_RECIPIENT_MAX_LENGTH,
  AGE_RECIPIENT_PATTERN,
  ageRecipientKind,
  backupRecipientsSchema,
  decryptStream,
  encryptStream,
  isAgeEncrypted,
  MAX_BACKUP_RECIPIENTS,
  MIXED_RECIPIENTS_MESSAGE,
  mixesRecipientKinds,
  parseRecipientList,
} from "../backup-encryption";

const fixtures = join(import.meta.dirname, "fixtures", "portable");

// Frozen once released: every later release must open this file, which the
// stock `age` CLI (v1.4.0) encrypted to the X25519 recipient of
// `fixture-identity.txt`. Never regenerate or edit either; a change here is a
// new encryption format.
const ENCRYPTED_FIXTURE_SHA256 = "3c4bcb06517ce3817f779af5c14ce91b2dd8b03aec6f7160250b257568a77982";
// Frozen the same way: the stock `age` CLI (v1.4.0) encrypted the portable
// fixture to the post-quantum hybrid recipient of `fixture-identity-pq.txt`
// (plain `age-keygen`). Never regenerate or edit either.
const HYBRID_ENCRYPTED_FIXTURE_SHA256 =
  "3a4bb0b50cbc8dec00611ac0425bc2da3dbdc8e493d767441ca6f79de3fd76bf";
const PORTABLE_FIXTURE_SHA256 = "f445333d7262acb99ad2f61ca9fa54559e2851d081a658c8b6aa0c7d86ec2dbc";

const VALID = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
const OTHER = "age14g25eupeta6p0dk329dnvv9r0ayez2w78w49czy6w52vk2t2juzse76ye9";
// The hybrid recipient of `fixture-identity-pq.txt`.
const HYBRID = readFileSync(join(fixtures, "fixture-identity-pq.txt"), "utf8").match(
  /^# public key: (age1pq1\S+)$/m,
)?.[1] as string;
const PASSPHRASE_REFUSAL =
  "This file is encrypted with a passphrase; OpenMapX backups use age public keys";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fromBase64 = (name: string) =>
  Buffer.from(readFileSync(join(fixtures, name), "utf8").replace(/\s+/g, ""), "base64");
// A test-only key: it protects nothing but these fixtures and is never used elsewhere.
const fixtureIdentity = () => readFileSync(join(fixtures, "fixture-identity.txt"), "utf8");
// A test-only hybrid key, likewise protecting nothing but its fixture.
const hybridFixtureIdentity = () => readFileSync(join(fixtures, "fixture-identity-pq.txt"), "utf8");

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    chunks.push(value);
  }
}

/** Splits the bytes into uneven chunks, so no read lines up with an age chunk. */
function streamOf(bytes: Uint8Array, chunk = 7_000): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) controller.close();
      else {
        controller.enqueue(new Uint8Array(bytes.subarray(offset, offset + chunk)));
        offset += chunk;
      }
    },
  });
}

async function identityFile() {
  const identity = await generateX25519Identity();
  return { text: `# test key\n\n${identity}\n`, recipient: await identityToRecipient(identity) };
}

describe("backup encryption (fixture from the stock age CLI v1.4.0)", () => {
  it("opens a file the stock age CLI encrypted", async () => {
    const cipher = fromBase64("fixture-backup.omxbackup.age.b64");
    expect(sha256(cipher)).toBe(ENCRYPTED_FIXTURE_SHA256);
    expect(isAgeEncrypted(cipher)).toBe(true);
    const plain = await collect(await decryptStream(streamOf(cipher), fixtureIdentity()));
    expect(sha256(plain)).toBe(PORTABLE_FIXTURE_SHA256);
    expect(plain).toEqual(fromBase64("fixture-backup.omxbackup.b64"));
  });

  it("round-trips with two recipients and reports the length of what it streams", async () => {
    const [a, b] = [await identityFile(), await identityFile()];
    const plain = randomBytes(200_000);
    const stream = await encryptStream(streamOf(plain), [a.recipient, b.recipient]);
    const expected = stream.size(plain.length);
    const cipher = await collect(stream);
    expect(cipher.length).toBe(expected);
    expect(isAgeEncrypted(cipher)).toBe(true);
    expect(await collect(await decryptStream(streamOf(cipher), b.text))).toEqual(plain);
    expect(await collect(await decryptStream(streamOf(cipher), a.text))).toEqual(plain);
  });

  it("encrypts an empty stream", async () => {
    const { text, recipient } = await identityFile();
    const stream = await encryptStream(streamOf(new Uint8Array(0)), [recipient]);
    const expected = stream.size(0);
    const cipher = await collect(stream);
    expect(cipher.length).toBe(expected);
    expect((await collect(await decryptStream(streamOf(cipher), text))).length).toBe(0);
  });

  it("fails on a truncated ciphertext", async () => {
    const { text, recipient } = await identityFile();
    const cipher = await collect(await encryptStream(streamOf(randomBytes(100_000)), [recipient]));
    await expect(
      collect(await decryptStream(streamOf(cipher.subarray(0, cipher.length - 10)), text)),
    ).rejects.toThrow();
  });

  it("fails on a changed byte", async () => {
    const { text, recipient } = await identityFile();
    const cipher = await collect(await encryptStream(streamOf(randomBytes(100_000)), [recipient]));
    const index = cipher.length - 1_000;
    cipher[index] = (cipher[index] ?? 0) ^ 1;
    await expect(collect(await decryptStream(streamOf(cipher), text))).rejects.toThrow();
  });

  it("refuses an identity file that holds a different key", async () => {
    const cipher = fromBase64("fixture-backup.omxbackup.age.b64");
    await expect(decryptStream(streamOf(cipher), (await identityFile()).text)).rejects.toThrow();
  });

  it("refuses an identity file without a secret key", async () => {
    await expect(
      decryptStream(streamOf(fromBase64("fixture-backup.omxbackup.age.b64")), "# nothing\n"),
    ).rejects.toThrow(
      "The identity file holds no age secret key (AGE-SECRET-KEY-1… or AGE-SECRET-KEY-PQ-1…)",
    );
  });

  it("refuses a passphrase-encrypted file", async () => {
    const encrypter = new Encrypter();
    encrypter.setPassphrase("correct horse battery staple");
    encrypter.setScryptWorkFactor(2);
    const cipher = await encrypter.encrypt(randomBytes(1_000));
    await expect(decryptStream(streamOf(cipher), fixtureIdentity())).rejects.toThrow(
      PASSPHRASE_REFUSAL,
    );
  });

  it("refuses to encrypt without recipients or to a recipient outside the grammar", async () => {
    await expect(encryptStream(streamOf(randomBytes(10)), [])).rejects.toThrow();
    await expect(encryptStream(streamOf(randomBytes(10)), ["age1short"])).rejects.toThrow();
    await expect(
      encryptStream(
        streamOf(randomBytes(10)),
        Array.from({ length: MAX_BACKUP_RECIPIENTS + 1 }, () => VALID),
      ),
    ).rejects.toThrow();
  });

  it("recognizes the age header", () => {
    expect(isAgeEncrypted(new TextEncoder().encode("age-encryption.org/v1\n-> X25519"))).toBe(true);
    expect(isAgeEncrypted(new TextEncoder().encode("age-encryption.org/v1"))).toBe(false);
    expect(isAgeEncrypted(new TextEncoder().encode("manifest.json"))).toBe(false);
    expect(isAgeEncrypted(fromBase64("fixture-backup.omxbackup.b64"))).toBe(false);
  });
});

describe("post-quantum hybrid recipients (fixture from the stock age CLI v1.4.0)", () => {
  it("opens a file the stock age CLI encrypted to a hybrid recipient", async () => {
    const cipher = fromBase64("fixture-backup-pq.omxbackup.age.b64");
    expect(sha256(cipher)).toBe(HYBRID_ENCRYPTED_FIXTURE_SHA256);
    expect(isAgeEncrypted(cipher)).toBe(true);
    const plain = await collect(await decryptStream(streamOf(cipher), hybridFixtureIdentity()));
    expect(sha256(plain)).toBe(PORTABLE_FIXTURE_SHA256);
    expect(plain).toEqual(fromBase64("fixture-backup.omxbackup.b64"));
  });

  it("round-trips with two hybrid recipients and reports the length of what it streams", async () => {
    const identities = [await generateHybridIdentity(), await generateHybridIdentity()];
    const recipients = await Promise.all(
      identities.map((identity) => identityToRecipient(identity)),
    );
    expect(recipients.every((recipient) => ageRecipientKind(recipient) === "hybrid")).toBe(true);
    expect(recipients.every((recipient) => recipient.length === AGE_RECIPIENT_MAX_LENGTH)).toBe(
      true,
    );
    const plain = randomBytes(150_000);
    const stream = await encryptStream(streamOf(plain), recipients);
    const expected = stream.size(plain.length);
    const cipher = await collect(stream);
    expect(cipher.length).toBe(expected);
    for (const identity of identities)
      expect(await collect(await decryptStream(streamOf(cipher), `${identity}\n`))).toEqual(plain);
  });

  it("encrypts to eight hybrid recipients", async () => {
    const recipients = Array.from({ length: MAX_BACKUP_RECIPIENTS }, () => HYBRID);
    const cipher = await collect(await encryptStream(streamOf(randomBytes(1_000)), recipients));
    expect(
      (await collect(await decryptStream(streamOf(cipher), hybridFixtureIdentity()))).length,
    ).toBe(1_000);
  });

  it("refuses to encrypt to a list that mixes hybrid and classic recipients", async () => {
    await expect(encryptStream(streamOf(randomBytes(10)), [HYBRID, VALID])).rejects.toThrow(
      MIXED_RECIPIENTS_MESSAGE,
    );
  });
});

describe("recipient list", () => {
  it("accepts one kind per list, decoded by the age implementation", () => {
    expect(ageRecipientKind(VALID)).toBe("x25519");
    expect(ageRecipientKind(HYBRID)).toBe("hybrid");
    expect(parseRecipientList(`${HYBRID}, ${HYBRID}`)).toEqual([HYBRID, HYBRID]);
    expect(
      parseRecipientList(Array.from({ length: MAX_BACKUP_RECIPIENTS }, () => HYBRID).join(",")),
    ).toHaveLength(MAX_BACKUP_RECIPIENTS);
    expect(() => parseRecipientList(`${VALID},${HYBRID}`)).toThrow(MIXED_RECIPIENTS_MESSAGE);
    expect(mixesRecipientKinds([HYBRID, VALID])).toBe(true);
    expect(backupRecipientsSchema.safeParse([HYBRID, VALID]).success).toBe(false);
    expect(backupRecipientsSchema.safeParse([HYBRID]).success).toBe(true);
    expect(AGE_RECIPIENT_PATTERN.test(HYBRID)).toBe(true);
  });

  it("refuses a key whose checksum or bytes the age implementation rejects", () => {
    // The right alphabet and length, but the checksum no longer matches.
    const lastX = VALID.at(-1) === "q" ? "p" : "q";
    const badX25519 = `${VALID.slice(0, -1)}${lastX}`;
    const lastH = HYBRID.at(-1) === "q" ? "p" : "q";
    const badHybrid = `${HYBRID.slice(0, -1)}${lastH}`;
    for (const value of [badX25519, badHybrid, `age1${"q".repeat(58)}`]) {
      expect(ageRecipientKind(value)).toBeNull();
      expect(() => parseRecipientList(value)).toThrow(/BACKUP_RECIPIENTS entry 1/);
      expect(backupRecipientsSchema.safeParse([value]).success).toBe(false);
    }
  });

  it("parses a comma-separated host variable", () => {
    expect(parseRecipientList("")).toEqual([]);
    expect(parseRecipientList("  ")).toEqual([]);
    expect(parseRecipientList(VALID)).toEqual([VALID]);
    expect(parseRecipientList(` ${VALID} , ${OTHER} `)).toEqual([VALID, OTHER]);
    expect(
      parseRecipientList(Array.from({ length: MAX_BACKUP_RECIPIENTS }, () => VALID).join(",")),
    ).toHaveLength(MAX_BACKUP_RECIPIENTS);
    expect(AGE_RECIPIENT_PATTERN.test(VALID)).toBe(true);
  });

  it.each([
    "age1short",
    "ssh-ed25519 AAAA",
    `${VALID},`,
    `${VALID},,${OTHER}`,
    VALID.toUpperCase(),
    `age1pq1${"q".repeat(58)}`,
    Array.from({ length: 9 }, () => VALID).join(","),
  ])("refuses the recipient list %s", (value) => {
    expect(() => parseRecipientList(value)).toThrow(/BACKUP_RECIPIENTS/);
  });

  it("never repeats a refused value in its message", () => {
    const secretish = `age1${"b".repeat(58)}`;
    expect(() => parseRecipientList(secretish)).toThrow();
    try {
      parseRecipientList(secretish);
    } catch (error) {
      expect(String(error)).not.toContain(secretish);
    }
  });
});
