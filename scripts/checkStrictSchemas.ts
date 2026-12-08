/**
 * Read-only: run every active document type's schema through the OpenAI
 * strict-mode check. Exits 1 if any fails.
 *
 *   npx tsx scripts/checkStrictSchemas.ts
 */
import 'dotenv/config';
import pg from 'pg';
import { findStrictSchemaViolations } from '../src/utils/openaiStrictSchema.ts';

const url = process.env.DEV_DATABASE_URL || process.env.DATABASE_URL;
if (!url) throw new Error('Set DEV_DATABASE_URL or DATABASE_URL');

const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await client.connect();
try {
  await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
  const { rows } = await client.query(`
    SELECT dt.slug, s.version, s.json_schema
    FROM document_types dt
    JOIN schemas s ON s.id = dt.current_schema_version_id
    WHERE dt.status = 'active' AND s.status = 'active'
    ORDER BY dt.slug`);
  let failed = 0;
  for (const r of rows) {
    const v = findStrictSchemaViolations(r.json_schema);
    if (v.length) failed++;
    console.log(`${v.length ? 'FAIL' : 'ok  '} ${r.slug} v${r.version}${v.length ? ` — ${v.length} violation(s)` : ''}`);
    for (const x of v.slice(0, 10)) console.log(`       ${x.path}: ${x.problem}`);
  }
  console.log(`\n${rows.length - failed}/${rows.length} active schemas pass strict mode`);
  process.exitCode = failed ? 1 : 0;
} finally {
  await client.end();
}
