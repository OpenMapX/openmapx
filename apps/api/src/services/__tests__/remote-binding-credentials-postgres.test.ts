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
      await sql`insert into extension_setting(extension_id,key,value,targets)
        values ('pack','endpoint','https://10.1.1.1','[{"component":"integration:reports","key":"base"}]')`;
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
      const old = (await credentialStates([binding], db)).get(key);
      if (!old) throw Error("missing credential");
      await sql`update extension_setting set value='https://10.1.1.2' where extension_id='pack'`;
      await sql`update extension_setting set value='https://10.1.1.1' where extension_id='pack'`;
      await expect(readForDispatch(key, old.generation, db)).rejects.toThrow();
      expect(await write(null, "direct-secret")).toBe(true);
      const direct = (await credentialStates([binding], db)).get(key);
      if (!direct) throw Error("missing credential");
      expect(await changeCredential(key, direct.generation, undefined, () => [], db)).toBe(true);
      await sql`delete from extension_setting where extension_id='pack'`;
      await sql`insert into integration_config(integration_id,config) values ('reports','{"base":"https://10.1.1.1"}')`;
      expect(await write(null, "configured-secret")).toBe(true);
      await sql`update integration_config set config=config || '{"enabled":true}' where integration_id='reports'`;
      expect((await credentialStates([binding], db)).size).toBe(1);
      await sql`update integration_config set config='{}' where integration_id='reports'`;
      expect((await credentialStates([binding], db)).size).toBe(0);
      // Maintenance SQL writes the same rows from a session that searches
      // neither table's schema. It must still retire the grant.
      const restricted = (statement: string) =>
        sql.begin(async (tx) => {
          await tx.unsafe("SET LOCAL search_path = pg_catalog, pg_temp");
          await tx.unsafe(statement);
        });
      await sql`update integration_config set config='{"base":"https://10.1.1.1"}' where integration_id='reports'`;
      expect(await write(null, "restricted-secret")).toBe(true);
      await restricted(
        "update public.integration_config set config='{}' where integration_id='reports'",
      );
      expect((await credentialStates([binding], db)).size).toBe(0);
      await restricted("delete from public.integration_config where integration_id='reports'");
      expect(await write(null, "final-secret")).toBe(true);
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
