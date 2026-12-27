import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { container } from "../dawarich-postgis/service.json";

const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 120_000 }).trim();

// biome-ignore lint/suspicious/noUndeclaredEnvVars: The database test launcher runs Vitest directly.
it.skipIf(process.env.OPENMAPX_RUN_RESTORE_DATABASE_TESTS !== "1")(
  "restores a fresh Dawarich PostGIS dump without removing extensions",
  () => {
    const { image, digest, environment } = container;
    const id = docker(
      "run",
      "--rm",
      "-d",
      "--network",
      "none",
      "-e",
      "POSTGRES_PASSWORD=restore-fixture",
      "-e",
      `POSTGRES_USER=${environment.POSTGRES_USER}`,
      "-e",
      `POSTGRES_DB=${environment.POSTGRES_DB}`,
      `${image}@${digest}`,
    );
    try {
      // Only the final server listens on TCP, after the image has installed its extensions.
      const result = docker(
        "exec",
        id,
        "sh",
        "-ec",
        `
        export PGUSER="$POSTGRES_USER"
        until pg_isready -q -h 127.0.0.1 -d "$POSTGRES_DB"; do sleep 1; done
        psql -X -qAt -v ON_ERROR_STOP=1 -d "$POSTGRES_DB" <<'SQL'
SELECT count(*) FROM pg_extension WHERE extname = 'postgis_tiger_geocoder';
CREATE TABLE checkpoints (spot geometry(Point,4326) NOT NULL);
INSERT INTO checkpoints VALUES (ST_SetSRID(ST_Point(9.9,54.1),4326));
SQL
        pg_dump -Fc -f /tmp/test.dump "$POSTGRES_DB"
        createdb -T template0 restored
        pg_restore --exit-on-error --single-transaction --dbname=restored /tmp/test.dump
        psql -X -qAt -v ON_ERROR_STOP=1 -d restored -c 'SELECT ST_AsText(spot) FROM checkpoints'
      `,
      );
      expect(result.split("\n")).toEqual(["0", "POINT(9.9 54.1)"]);
    } finally {
      docker("rm", "--force", "--volumes", id);
    }
  },
  300_000,
);
