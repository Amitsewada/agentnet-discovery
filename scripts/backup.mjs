import { constants } from 'node:fs';
import { access, link, mkdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export async function snapshot(source, destination) {
  const input = resolve(source);
  const output = resolve(destination);
  if (input === output) throw new Error('Choose a separate backup file');
  await access(input, constants.R_OK);
  await mkdir(dirname(output), { recursive: true });
  const staged = output + '.' + crypto.randomUUID() + '.tmp';
  const db = new DatabaseSync(input, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare('VACUUM INTO ?').run(staged);
    const check = new DatabaseSync(staged, { readOnly: true });
    try {
      if (check.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('Snapshot integrity check failed');
    } finally {
      check.close();
    }
    await link(staged, output);
    return output;
  } finally {
    db.close();
    await rm(staged, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const destination = process.argv[2];
  if (!destination) throw new Error('Usage: npm run backup -- <new-backup-file>');
  console.log('Verified SQLite snapshot', await snapshot(process.env.DB_FILE || '.state/node.sqlite', destination));
}
