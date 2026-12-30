import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS parcels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      -- tracking number, upper case; NULL when only a link is known
      number TEXT COLLATE NOCASE,
      carrier TEXT NOT NULL DEFAULT 'other',
      title TEXT,
      merchant TEXT,
      url TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      expected_date TEXT,
      delivered_date TEXT,
      last_event TEXT,
      last_event_at INTEGER,
      pickup_point TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      archived INTEGER NOT NULL DEFAULT 0,
      check_error TEXT,
      checked_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS parcels_number ON parcels(number) WHERE number IS NOT NULL;
    -- What happened to a parcel: carrier scans, mails received, changes made by hand.
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parcel_id INTEGER NOT NULL REFERENCES parcels(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      status TEXT,
      text TEXT NOT NULL,
      source TEXT NOT NULL,
      UNIQUE (parcel_id, at, text)
    );
    CREATE INDEX IF NOT EXISTS events_parcel ON events(parcel_id, at);
    -- Shared settings (notification choices) and the mail reader's bookmark.
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    -- Mails already handled (their Message-ID, never their content): a mail that comes twice counts once.
    CREATE TABLE IF NOT EXISTS mails_seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    -- Other numbers that stand for a parcel: the shop's order number of a parcel followed by its carrier's number,
    -- the second order sent in the same package (see parcels.ts, joinParcels).
    CREATE TABLE IF NOT EXISTS aliases (number TEXT PRIMARY KEY COLLATE NOCASE, parcel_id INTEGER NOT NULL REFERENCES parcels(id) ON DELETE CASCADE);
    -- Order and tracking numbers of the mails left alone (MAIL_IGNORE_TEXT), so their follow-ups are left alone too.
    CREATE TABLE IF NOT EXISTS ignored_refs (ref TEXT PRIMARY KEY, at INTEGER NOT NULL);
  `);
  // Columns added after the first release.
  const columns = (db.prepare('PRAGMA table_info(parcels)').all() as { name: string }[]).map((c) => c.name);
  if (!columns.includes('code')) db.exec('ALTER TABLE parcels ADD COLUMN code TEXT');
  // track_ref: what a mail gave to ask the carrier about the parcel; slot_*: the announced delivery window.
  if (!columns.includes('track_ref')) db.exec('ALTER TABLE parcels ADD COLUMN track_ref TEXT; ALTER TABLE parcels ADD COLUMN slot_from INTEGER; ALTER TABLE parcels ADD COLUMN slot_to INTEGER;');
  return db;
}

export const getSetting = (db: DatabaseSync, key: string): string | null => (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
export const setSetting = (db: DatabaseSync, key: string, value: string): void => {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
};
