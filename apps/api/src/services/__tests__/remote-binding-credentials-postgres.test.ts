import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";
import { changeCredential, credentialStates, readForDispatch } from "../remote-binding-credentials";
import { resolveRemoteBinding } from "../remote-service-binding";
import { saveSystemSettings } from "../settings";

it.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "rotates one host credential atomically and retires it with the declaration",
  async () => {
    const fixture = await createMigratedPostgresFixture();
    const { db, sql } = fixture;
    const installed = {
      extensionId: "pack",
      integrationId: "reports",
      version: "1.0.0",
      revision: "one",
      urlKeys: ["base"],
      files: [["manifest.json", "abc"]],
    };
    const spec = {
      extensionId: "pack",
      integrationId: "reports",
      version: "1.0.0",
      setting: "base",
      schemaVersion: 2,
      network: "private",
      privateAddresses: ["10.1.1.1"],
      auth: "proxy-bearer",
      operations: [{ purpose: "discover", path: "/sources", query: {} }],
    };
    const binding = resolveRemoteBinding(installed, spec, { base: "https://10.1.1.1" });
    if (!binding) throw Error("missing definition");
    const key = binding.bindingKey;
    const save = (value: unknown) =>
      saveSystemSettings([{ key: "dataUse.remoteBindings", value }], null, db);
    const write = (generation: string | null, token?: string) =>
      changeCredential(key, generation, token, () => [binding], db);
    try {
      vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
      vi.stubEnv("OPENMAPX_SECRETS_KEY", randomBytes(32).toString("base64url"));
      await sql`insert into installed_extension(id,name,last_operation_id,installed_version,manifest) values ('pack','test','one','1.0.0','{}')`;
      await save([spec]);
      expect(await write(null, "first-secret")).toBe(true);
      const status = (await credentialStates([binding], db)).get(key);
      if (!status) throw Error("missing credential");
      expect(JSON.stringify(await sql`select * from remote_binding_secret`)).not.toContain(
        "first-secret",
      );
      expect(JSON.stringify(status)).not.toContain("first-secret");
      expect(await readForDispatch(key, status.generation, db)).toBe("first-secret");
      expect(await write(null, "lost-write")).toBe(false);
      const results = await Promise.all([
        write(status.generation, "second-secret"),
        write(status.generation, "third-secret"),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      await expect(readForDispatch(key, status.generation, db)).rejects.toThrow();
      expect(await write(status.generation)).toBe(false);
      vi.stubEnv("OPENMAPX_SECRETS_KEY", randomBytes(32).toString("base64url"));
      const broken = (await credentialStates([binding], db)).get(key);
      expect(broken?.unreadable).toBe(true);
      expect(await write(broken?.generation ?? null)).toBe(true);
      expect(await write(null, "last-secret")).toBe(true);
      await save([]);
      await save([spec]);
      expect((await credentialStates([binding], db)).size).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      await fixture.stop();
    }
  },
  120000,
);
