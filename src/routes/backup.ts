import { Router } from 'express';
import mongoose from 'mongoose';
import { BACKUP_FORMAT, SKIPPED_COLLECTIONS } from '../services/backup.js';

export const backupRouter = Router();

const { EJSON } = mongoose.mongo.BSON;

/**
 * Every collection in the database as one JSON file, to keep on your computer before clearing data.
 * Written as MongoDB Extended JSON, so ids, dates and numbers come back exactly as they were when the
 * file is restored (`npm run restore -- <file>`). Login accounts are left out: they hold password
 * hashes, and the database you restore into keeps its own login.
 *
 * Streamed one document at a time, so a large database never has to fit in the server's memory.
 */
backupRouter.get('/', async (_req, res) => {
  const db = mongoose.connection.db;
  if (!db) throw new Error('The database is not connected');

  const names = (await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray())
    .map((c) => c.name)
    .filter((n) => !n.startsWith('system.') && !SKIPPED_COLLECTIONS.includes(n))
    .sort();
  const counts = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await db.collection(n).estimatedDocumentCount()] as const)));

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="misu-backup-${stamp}.json"`);
  res.setHeader('Cache-Control', 'no-store');

  // Wait when the connection is slower than the database, instead of piling the file up in memory
  // and stop when the download is cancelled
  const write = (chunk: string) => {
    if (res.destroyed) return Promise.reject(new Error('The download was cancelled'));
    if (res.write(chunk)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        res.off('drain', done);
        res.off('close', done);
        if (res.destroyed) reject(new Error('The download was cancelled'));
        else resolve();
      };
      res.on('drain', done);
      res.on('close', done);
    });
  };

  try {
    await streamCollections(names, counts, write);
    res.end('\n}}\n');
  } catch (err) {
    // Halfway through a file the only honest answer is a broken download, never a short file that looks whole
    console.error('Backup stopped:', err instanceof Error ? err.message : err);
    res.destroy();
  }
});

async function streamCollections(names: string[], counts: Record<string, number>, write: (chunk: string) => Promise<void>) {
  const db = mongoose.connection.db!;
  await write(`{"format":${JSON.stringify(BACKUP_FORMAT)},"exportedAt":${JSON.stringify(new Date().toISOString())},"counts":${JSON.stringify(counts)},"collections":{`);
  for (const [i, name] of names.entries()) {
    await write(`${i ? ',' : ''}\n${JSON.stringify(name)}:[`);
    let first = true;
    for await (const doc of db.collection(name).find({}, { sort: { _id: 1 } })) {
      await write(`${first ? '' : ','}\n${EJSON.stringify(doc, { relaxed: false })}`);
      first = false;
    }
    await write(']');
  }
}
