import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { migrate } from "../../scripts/migrate";

const dir = join(process.cwd(), "db", "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

function urlFor(base: string, schema: string) {
  const url = new URL(base);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}

async function appliedNames(connectionString: string) {
  const pool = new Pool({ connectionString });
  try {
    const result = await pool.query<{ name: string }>(
      "SELECT name FROM schema_migrations"
    );
    return result.rows.map(({ name }) => name);
  } finally {
    await pool.end();
  }
}

async function main() {
  const configured = process.env.TEST_DATABASE_URL;
  if (!configured) {
    console.log("Migration database tests skipped: set TEST_DATABASE_URL");
    return;
  }
  const base: string = configured;

  const admin = new Pool({ connectionString: base });
  const schemas: string[] = [];

  async function withSchema(run: (connectionString: string) => Promise<void>) {
    const schema = `migration_test_${randomUUID().replaceAll("-", "")}`;
    schemas.push(schema);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const connectionString = urlFor(base, schema);
    process.env.DATABASE_URL = connectionString;
    await run(connectionString);
  }

  try {
    // The reported state: 016_email_sign_in.sql had been applied before the file
    // was renumbered to 018, so the table exists and the old name is recorded.
    await withSchema(async (connectionString) => {
      const setup = new Pool({ connectionString });
      await setup.query(`
        CREATE TABLE schema_migrations (
          id BIGSERIAL PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      const email = files.find((f) => f.endsWith("_email_sign_in.sql"));
      assert.ok(email, "the email sign-in migration must exist");
      await setup.query(readFileSync(join(dir, email), "utf8"));
      await setup.query(
        "INSERT INTO schema_migrations(name) VALUES ($1)",
        ["016_email_sign_in.sql"]
      );
      await setup.end();

      await migrate();

      const names = await appliedNames(connectionString);
      for (const file of files) {
        assert.ok(names.includes(file), `${file} must be recorded as applied`);
      }
      assert.ok(
        names.includes("016_email_sign_in.sql"),
        "the old name stays in the history"
      );

      const check = new Pool({ connectionString });
      const table = await check.query<{ name: string | null }>(
        "SELECT to_regclass('email_sign_in_codes')::text AS name"
      );
      assert.equal(table.rows[0].name, "email_sign_in_codes");
      await check.end();

      // Running again changes nothing and does not trip the unique name.
      await migrate();
      assert.equal((await appliedNames(connectionString)).length, names.length);
    });

    // A database that has never migrated still gets every file.
    await withSchema(async (connectionString) => {
      await migrate();
      const names = await appliedNames(connectionString);
      assert.deepEqual(names.slice().sort(), files);
    });

    // 035 must end work still pending through the removed provider, leave history
    // alone, keep the provider check valid for old rows, and drop Buffer's tables.
    await withSchema(async (connectionString) => {
      const pool = new Pool({ connectionString });
      const client = await pool.connect();
      try {
        for (const file of files.filter(f => !f.startsWith("035_"))) {
          await client.query(readFileSync(join(dir, file), "utf8"));
        }
        await client.query("INSERT INTO auth_users(id,email) VALUES('migration-owner','migration-owner@example.invalid')");
        const business = Number((await client.query(
          "INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic','UTC','migration-owner') RETURNING id"
        )).rows[0].id);
        const pending = Number((await client.query(
          "INSERT INTO draft_posts(business_id,quote_text,caption_text,image_path,status) VALUES($1,'Q','Caption','/api/media/x.png','scheduled') RETURNING id",
          [business]
        )).rows[0].id);
        const sent = Number((await client.query(
          "INSERT INTO draft_posts(business_id,quote_text,caption_text,image_path,status) VALUES($1,'Q','Caption','/api/media/y.png','published') RETURNING id",
          [business]
        )).rows[0].id);
        await client.query(
          "INSERT INTO posting_slot_claims(business_id,instant,draft_id,state,provider,image_token_hash) VALUES($1,'2026-11-27T10:00:00Z',$2,'queued','buffer',repeat('a',64))",
          [business, pending]
        );
        await client.query(
          "INSERT INTO posting_slot_claims(business_id,instant,draft_id,state,provider) VALUES($1,'2026-11-28T10:00:00Z',$2,'sent','buffer')",
          [business, sent]
        );
        const connection = Number((await client.query(
          "INSERT INTO buffer_connections(owner_id,organization_id,encrypted_access_token,encrypted_refresh_token,access_expires_at,scope) VALUES('migration-owner','org','a','r',now()+interval '1 hour','s') RETURNING id"
        )).rows[0].id);
        await client.query(
          "INSERT INTO business_buffer_channels(business_id,connection_id,channel_id,channel_name,service) VALUES($1,$2,'ch','Synthetic','instagram')",
          [business, connection]
        );

        // The migration sets transaction-local audit settings, so apply it in one
        // transaction exactly as scripts/migrate.ts does.
        await client.query("BEGIN");
        await client.query(readFileSync(join(dir, "035_remove_buffer.sql"), "utf8"));
        await client.query("COMMIT");

        const claim = async (draft: number) => (await client.query(
          "SELECT state,error_code,image_token_hash FROM posting_slot_claims WHERE draft_id=$1", [draft]
        )).rows[0];
        assert.deepEqual(await claim(pending), { state: "error", error_code: "provider_removed", image_token_hash: null });
        assert.deepEqual(await claim(sent), { state: "sent", error_code: null, image_token_hash: null });
        assert.equal((await client.query("SELECT status FROM draft_posts WHERE id=$1", [pending])).rows[0].status, "failed");
        assert.equal((await client.query("SELECT status FROM draft_posts WHERE id=$1", [sent])).rows[0].status, "published");
        const event = (await client.query(
          "SELECT actor_id,action,reason,from_status,to_status FROM draft_events WHERE draft_id=$1", [pending]
        )).rows[0];
        assert.deepEqual(event, { actor_id: "worker", action: "posting", reason: "provider_removed", from_status: "scheduled", to_status: "failed" });
        const tables = (await client.query(
          "SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name IN ('buffer_connections','buffer_oauth_states','business_buffer_channels')"
        )).rows;
        assert.deepEqual(tables, [], "Buffer-only tables are gone");
        const columns = (await client.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='posting_slot_claims' AND column_name IN ('buffer_status','provider_status')"
        )).rows;
        assert.deepEqual(columns, [{ column_name: "provider_status" }], "the shared status column is renamed");
      } finally {
        client.release();
        await pool.end();
      }
    });

    console.log("migration tests passed");
  } finally {
    for (const schema of schemas) {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    }
    await admin.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
