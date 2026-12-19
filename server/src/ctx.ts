import type { DatabaseSync } from 'node:sqlite';
import type { Trackers } from './carriers/index.ts';
import type { Channel } from './notify.ts';
import type { Lang } from './types.ts';

/** What every module of the server works with. */
export type Ctx = {
  db: DatabaseSync;
  now: () => number;
  /** today, YYYY-MM-DD, in the chosen time zone */
  today: () => string;
  timeZone: string;
  /** language of notifications and of carrier answers */
  lang: Lang;
  /** carrier APIs that are switched on */
  trackers: Trackers;
  /** notification channels that are switched on */
  channels: Channel[];
  log: (message: string) => void;
  /** phrases of MAIL_IGNORE_TEXT, folded (see ignore.ts); a mail that holds one is left alone */
  ignoreText?: string[];
};
