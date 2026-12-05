/**
 * Loads a backup file (Settings → Download backup) into a database.
 *
 *   npm run restore -- misu-backup-2026-12-02.json             # adds what is missing, keeps what is there
 *   npm run restore -- misu-backup-2026-12-02.json --replace   # empties each collection in the file first
 *
 * It writes to MONGODB_URI from server/.env, or to RESTORE_MONGODB_URI when that is set (to load into
 * another database without touching the app's own setting). It shows where it is going and asks before
 * writing; --yes skips the question.
 *
 * Without --replace a document whose _id is already there is left alone, so the same file can be
 * loaded twice, or into a database that has carried on since, without making copies.
 */
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import mongoose from 'mongoose';
import { BACKUP_FORMAT, SKIPPED_COLLECTIONS } from '../services/backup.js';
import { ensureBranches } from '../services/branches.js';

const { EJSON } = mongoose.mongo.BSON;
const BATCH = 500;

type Backup = { format: string; exportedAt: string; collections: Record<string, unknown[]> };

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { replace: { type: 'boolean', default: false }, yes: { type: 'boolean', default: false } },
  });
  const file = positionals[0];
  if (!file) throw new Error('Give the backup file: npm run restore -- <file.json> [--replace]');

  const backup = JSON.parse(await readFile(file, 'utf8')) as Backup;
  if (backup.format !== BACKUP_FORMAT || typeof backup.collections !== 'object') throw new Error('That is not a MISU backup file');

  const uri = process.env.RESTORE_MONGODB_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error('Set MONGODB_URI (or RESTORE_MONGODB_URI) in server/.env');

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000 });
  const db = mongoose.connection.db!;
  try {
    const names = Object.keys(backup.collections).filter((n) => !SKIPPED_COLLECTIONS.includes(n) && !n.startsWith('system.'));
    // Where it goes, without the password
    const host = mongoose.connection.host;
    console.log(`Backup from ${backup.exportedAt}`);
    console.log(`Into database "${db.databaseName}" on ${host}${values.replace ? ', REPLACING what is there' : ', adding what is missing'}`);
    for (const n of names) console.log(`  ${n.padEnd(16)} ${backup.collections[n].length} in the file, ${await db.collection(n).estimatedDocumentCount()} there now`);

    if (!values.yes) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question('Type yes to go ahead: ');
      rl.close();
      if (answer.trim().toLowerCase() !== 'yes') return console.log('Nothing changed.');
    }

    for (const name of names) {
      const docs = EJSON.deserialize(backup.collections[name], { relaxed: false }) as Record<string, unknown>[];
      const col = db.collection(name);
      if (values.replace) await col.deleteMany({});
      let added = 0;
      for (let i = 0; i < docs.length; i += BATCH) {
        try {
          const r = await col.insertMany(docs.slice(i, i + BATCH), { ordered: false });
          added += r.insertedCount;
        } catch (err) {
          // Already there (same _id) is expected when adding; anything else is a real problem
          const e = err as { insertedCount?: number; writeErrors?: { code?: number }[] | { code?: number }; code?: number };
          const writeErrors = Array.isArray(e.writeErrors) ? e.writeErrors : e.writeErrors ? [e.writeErrors] : [];
          if (values.replace || !writeErrors.length || writeErrors.some((w) => w.code !== 11000)) throw err;
          added += e.insertedCount ?? 0;
        }
      }
      console.log(`  ${name.padEnd(16)} ${added} added${docs.length - added ? `, ${docs.length - added} already there` : ''}`);
    }
    // A backup from before branches: its sales, made counts and sessions go into the first branch
    await ensureBranches();
    console.log('Done.');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('Restore failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
