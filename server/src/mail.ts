// Mails come in two ways, and both go through the same handling:
// - Parcelrr reads the mailboxes itself over IMAP, read-only: nothing is marked as read, moved or deleted, and no
//   mail is stored. A bookmark per mailbox (the last UID seen) is kept in the settings so each mail is read once.
// - another program that already reads the mailbox pushes each mail here (POST /api/mail, see createMailIntake).
// Either way a mail is handled once: its Message-ID is remembered.
import { createHash } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import type { Ctx } from './ctx.ts';
import { getSetting, setSetting } from './db.ts';
import { bodyOf, codeIn, extractParcels, isDropOffProof, looksLikeShipping, trackingAnchors, type Found, type Mail } from './extract.ts';
import type { Follower } from './follow.ts';
import { isIgnored, matchesIgnore, orderRefsIn, rememberIgnored } from './ignore.ts';
import { ingestFound, parcelByNumber } from './parcels.ts';
import { carrierOf, trackerFor } from './carriers/index.ts';
import { llmNeeded } from './decide.ts';
import { isFinal, type Status } from './types.ts';

export type MailConfig = {
  host: string; port: number; secure: boolean; user: string; password: string;
  mailbox: string;
  /** how far back the first reading goes */
  lookbackDays: number;
  /** prefix of this mailbox's bookmark in the settings: `mail` for the first one, `mail:<user>` for the others */
  key: string;
};

type Env = Record<string, string | undefined>;

/**
 * The mailboxes the environment describes: the IMAP_* variables give the first one, IMAP_EXTRA_ACCOUNTS (a JSON
 * list) the others. An extra mailbox needs `user` and `password`; `host`, `port`, `tls` and `mailbox` default to
 * the first mailbox's. Entries that cannot be used are reported, never fatal.
 */
export function mailConfigs(env: Env): { configs: MailConfig[]; problems: string[] } {
  const get = (k: string) => env[k]?.trim() || undefined;
  const portOf = (v: unknown, fallback: number) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : fallback; };
  const secureOf = (v: unknown, port: number) => (v === undefined || v === null || v === '' ? port !== 143 : String(v) !== 'false');
  const days = Number(get('MAIL_LOOKBACK_DAYS'));
  const lookbackDays = get('MAIL_LOOKBACK_DAYS') !== undefined && Number.isFinite(days) && days >= 0 ? days : 14;
  const port = portOf(get('IMAP_PORT'), 993);
  const main = { host: get('IMAP_HOST'), port, secure: secureOf(get('IMAP_TLS'), port), mailbox: get('IMAP_MAILBOX') ?? 'INBOX' };
  const configs: MailConfig[] = [];
  const problems: string[] = [];
  const user = get('IMAP_USER');
  const password = get('IMAP_PASSWORD');
  if (main.host && user && password) configs.push({ host: main.host, port: main.port, secure: main.secure, user, password, mailbox: main.mailbox, lookbackDays, key: 'mail' });
  const raw = get('IMAP_EXTRA_ACCOUNTS');
  if (!raw) return { configs, problems };
  let list: unknown;
  try { list = JSON.parse(raw); } catch { list = null; }
  if (!Array.isArray(list)) return { configs, problems: ['IMAP_EXTRA_ACCOUNTS is not a JSON list'] };
  list.forEach((entry, i) => {
    const e = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const str = (k: string) => (typeof e[k] === 'string' && (e[k] as string).trim() ? (e[k] as string).trim() : undefined);
    const host = str('host') ?? main.host;
    const u = str('user');
    const pw = str('password');
    if (!host || !u || !pw) { problems.push(`IMAP_EXTRA_ACCOUNTS: entry ${i + 1} needs user and password (and host when IMAP_HOST is empty)`); return; }
    const key = `mail:${u.toLowerCase()}`;
    if (configs.some((c) => c.key === key || (c.key === 'mail' && c.user.toLowerCase() === u.toLowerCase() && c.host === host))) { problems.push(`IMAP_EXTRA_ACCOUNTS: entry ${i + 1} repeats a mailbox`); return; }
    const p = e.port === undefined ? (str('host') ? 993 : main.port) : portOf(e.port, 993);
    configs.push({ host, port: p, secure: e.tls === undefined && !str('host') ? main.secure : secureOf(e.tls, p), user: u, password: pw, mailbox: str('mailbox') ?? main.mailbox, lookbackDays, key });
  });
  return { configs, problems };
}

/**
 * After the first reading of a mailbox: parcels it brought that have already arrived are not kept. Replaying two
 * weeks of mail would otherwise fill the list with parcels that are long since in the owner's hands.
 */
export function dropArrived(ctx: Ctx, afterId: number): number {
  const rows = ctx.db.prepare("SELECT id, status FROM parcels WHERE id > ? AND source = 'mail'").all(afterId) as { id: number; status: Status }[];
  const gone = rows.filter((r) => isFinal(r.status));
  for (const r of gone) ctx.db.prepare('DELETE FROM parcels WHERE id = ?').run(r.id);
  return gone.length;
}

/** Completes what the rules found in a mail (see llm.ts). */
export type Enricher = (mail: Mail, found: Found[]) => Promise<Found[]>;

export type ScanResult = { read: number; created: number; updated: number };

/** Mails bigger than this are read up to this size: tracking details are at the top. */
const MAX_BYTES = 1_500_000;
/** At most this many mails per scan; the rest waits for the next one. */
const MAX_PER_SCAN = 500;
/** News older than this is no longer worth a notification. */
const STALE_MS = 24 * 3_600_000;

/** How long a handled mail is remembered. */
const SEEN_KEEP_MS = 180 * 86_400_000;

/** A raw mail (RFC 822) as the rules read it, with what identifies it: its Message-ID, or failing that a digest. */
export async function mailOf(source: Buffer, fallbackDate: number): Promise<{ mail: Mail; id: string }> {
  const parsed = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  const sender = parsed.from?.value[0];
  const mail: Mail = { from: { name: sender?.name ?? '', address: sender?.address ?? '' }, subject: parsed.subject ?? '', text: parsed.text ?? '', html: typeof parsed.html === 'string' ? parsed.html : '', date: parsed.date?.getTime() ?? fallbackDate };
  const id = parsed.messageId?.trim() || `sha256:${createHash('sha256').update(source).digest('hex')}`;
  return { mail, id: id.slice(0, 500) };
}

const seen = (ctx: Ctx, id: string): boolean => !!ctx.db.prepare('SELECT 1 FROM mails_seen WHERE id = ?').get(id);
function markSeen(ctx: Ctx, id: string): void {
  ctx.db.prepare('INSERT OR IGNORE INTO mails_seen (id, at) VALUES (?, ?)').run(id, ctx.now());
  ctx.db.prepare('DELETE FROM mails_seen WHERE at < ?').run(ctx.now() - SEEN_KEEP_MS);
}

/** Handles one mail, whatever brought it. */
export async function handleMail(ctx: Ctx, mail: Mail, opts: { silent?: boolean; enrich?: Enricher; follow?: Follower } = {}): Promise<{ created: number; updated: number }> {
  let found = extractParcels(mail, ctx.timeZone);
  // A mail to leave alone: it holds a phrase of MAIL_IGNORE_TEXT, or it follows up on a mail that did.
  const orders = orderRefsIn(mail);
  const leaveAlone = (why: string): { created: number; updated: number } => {
    rememberIgnored(ctx, [...orders, ...found.map((f) => f.number)]);
    ctx.log(`mail: 1 left alone (${why})`);
    return { created: 0, updated: 0 };
  };
  if (matchesIgnore(mail, ctx.ignoreText ?? [])) return leaveAlone('it holds a phrase of MAIL_IGNORE_TEXT');
  // A parcel the owner sends is not one to wait for: its proof of drop-off and the mails that follow are left alone.
  if (isDropOffProof(mail)) {
    rememberIgnored(ctx, found.map((f) => f.number));
    ctx.log('mail: 1 left alone (it is the proof of a parcel sent)');
    return { created: 0, updated: 0 };
  }
  if (isIgnored(ctx, [...orders, ...found.map((f) => f.number)])) return leaveAlone('it follows up on an ignored order');
  // Nothing written in the mail itself: the number may be behind its "track my order" link.
  if (!found.length && opts.follow && looksLikeShipping(mail)) {
    const anchors = trackingAnchors(mail);
    if (anchors.length) found = extractParcels(mail, ctx.timeZone, await opts.follow(anchors));
  }
  // Rules first: the LLM reads only what they cannot settle (see decide.ts).
  const why = opts.enrich
    ? llmNeeded(mail, found, (n) => !!parcelByNumber(ctx, n), ctx.llmWhen, (f) => !!trackerFor(f.carrier, ctx.trackers) && (!carrierOf(f.carrier)?.needsRef || !!f.ref))
    : null;
  if (why && opts.enrich) {
    ctx.log(`mail: 1 read by the LLM (${why})`);
    try {
      found = await opts.enrich(mail, found);
    } catch (e) {
      ctx.log(`LLM reading failed, keeping what the rules found: ${e instanceof Error ? e.message : e}`);
    }
  } else if (found.length) {
    ctx.log(`mail: 1 read by the rules${opts.enrich ? '' : ' (no LLM set)'}`);
  }
  // Numbers found behind a link or by the LLM may belong to an ignored order too.
  if (isIgnored(ctx, found.map((f) => f.number))) return leaveAlone('it follows up on an ignored order');
  const out = { created: 0, updated: 0 };
  // A parcel the rules did not find themselves (LLM) still gets the code its mail gives.
  if (found.length === 1 && !found[0].code && found[0].status !== 'delivered') found[0] = { ...found[0], code: codeIn(bodyOf(mail)) };
  for (const f of found) out[await ingestFound(ctx, f, { subject: mail.subject, date: mail.date }, opts)]++;
  return out;
}

export function createMailReader(ctx: Ctx, config: MailConfig | MailConfig[], enrich?: Enricher, follow?: Follower) {
  const configs = Array.isArray(config) ? config : [config];
  let running: Promise<ScanResult> | null = null;

  async function scanOne(cfg: MailConfig): Promise<ScanResult> {
    const result: ScanResult = { read: 0, created: 0, updated: 0 };
    const client = new ImapFlow({ host: cfg.host, port: cfg.port, secure: cfg.secure, auth: { user: cfg.user, pass: cfg.password }, logger: false, socketTimeout: 60_000 });
    // imapflow reports a dropped connection as an event: without a listener it would crash the server.
    client.on('error', () => {});
    await client.connect();
    try {
      const box = await client.mailboxOpen(cfg.mailbox, { readOnly: true });
      const validity = String(box.uidValidity);
      const first = getSetting(ctx.db, `${cfg.key}:uidvalidity`) !== validity;
      const last = first ? 0 : Number(getSetting(ctx.db, `${cfg.key}:lastuid`) ?? 0);
      const before = (ctx.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM parcels').get() as { id: number }).id;
      const query = first ? { since: new Date(ctx.now() - cfg.lookbackDays * 86_400_000) } : { uid: `${last + 1}:*` };
      const uids = ((await client.search(query, { uid: true })) || []).filter((u) => u > last).sort((a, b) => a - b).slice(0, MAX_PER_SCAN);
      // Nothing recent on a first reading: start from the end of the mailbox.
      let bookmark = first && uids.length === 0 ? Math.max(0, box.uidNext - 1) : last;
      for (const uid of uids) {
        const msg = await client.fetchOne(String(uid), { source: { start: 0, maxLength: MAX_BYTES }, internalDate: true }, { uid: true });
        if (msg && msg.source) {
          const { mail, id } = await mailOf(msg.source, msg.internalDate instanceof Date ? msg.internalDate.getTime() : ctx.now());
          // A mail already handled (pushed, or copied into another mailbox) is not handled again.
          if (!seen(ctx, id)) {
            // Old mail (a first reading replays weeks of it) fills the list without ringing for each parcel.
            const r = await handleMail(ctx, mail, { silent: first || mail.date < ctx.now() - STALE_MS, enrich, follow });
            markSeen(ctx, id);
            result.read++;
            result.created += r.created;
            result.updated += r.updated;
          }
        }
        bookmark = uid;
        setSetting(ctx.db, `${cfg.key}:lastuid`, String(bookmark));
        setSetting(ctx.db, `${cfg.key}:uidvalidity`, validity);
      }
      setSetting(ctx.db, `${cfg.key}:uidvalidity`, validity);
      setSetting(ctx.db, `${cfg.key}:lastuid`, String(bookmark));
      if (first && uids.length < MAX_PER_SCAN) {
        const dropped = dropArrived(ctx, before);
        result.created -= Math.min(dropped, result.created);
        ctx.log(`mail: first reading of ${cfg.user}: ${result.read} read, ${result.created} parcel(s) kept, ${dropped} already arrived left out`);
      }
    } finally {
      await client.logout().catch(() => client.close());
    }
    return result;
  }

  /** Every mailbox in turn; one that fails does not stop the others. */
  async function scanAll(): Promise<{ result: ScanResult; errors: string[] }> {
    const result: ScanResult = { read: 0, created: 0, updated: 0 };
    const errors: string[] = [];
    for (const cfg of configs) {
      try {
        const r = await scanOne(cfg);
        result.read += r.read;
        result.created += r.created;
        result.updated += r.updated;
      } catch (e) {
        const message = e instanceof Error ? ((e as { responseText?: string }).responseText ?? e.message) : String(e);
        errors.push(configs.length > 1 ? `${cfg.user}: ${message}` : message);
        ctx.log(`mail: reading ${cfg.user} failed: ${message}`);
      }
    }
    return { result, errors };
  }

  return {
    account: configs.map((c) => c.user).join(', '),
    /** Reads the new mails. One scan at a time: a second call joins the one in progress. Never throws. */
    scan(): Promise<ScanResult> {
      running ??= scanAll()
        .then(({ result: r, errors }) => {
          setSetting(ctx.db, 'mail:lastscan', String(ctx.now()));
          setSetting(ctx.db, 'mail:lasterror', errors.join(' · ').slice(0, 300));
          if (r.created || r.updated) ctx.log(`mail: ${r.read} read, ${r.created} new parcel(s), ${r.updated} updated`);
          return r;
        })
        .finally(() => { running = null; });
      return running;
    },
  };
}
export type MailReader = ReturnType<typeof createMailReader>;

export type Received = { duplicate: boolean; created: number; updated: number };

/**
 * Takes mails pushed by another program (POST /api/mail): the same handling as a mail read over IMAP, once per
 * Message-ID. Nothing of the mail is stored. Mails are handled one after the other.
 */
export function createMailIntake(ctx: Ctx, enrich?: Enricher, follow?: Follower) {
  let queue: Promise<unknown> = Promise.resolve();
  const pushed = (): Record<string, number> => {
    try {
      const v = JSON.parse(getSetting(ctx.db, 'mail:pushed') ?? '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  };
  async function take(source: Buffer, mailbox: string | undefined): Promise<Received> {
    const { mail, id } = await mailOf(source.subarray(0, MAX_BYTES), ctx.now());
    const name = mailbox?.trim().slice(0, 200);
    if (name) setSetting(ctx.db, 'mail:pushed', JSON.stringify({ ...pushed(), [name]: ctx.now() }));
    setSetting(ctx.db, 'mail:lastpush', String(ctx.now()));
    if (seen(ctx, id)) return { duplicate: true, created: 0, updated: 0 };
    const r = await handleMail(ctx, mail, { silent: mail.date < ctx.now() - STALE_MS, enrich, follow });
    markSeen(ctx, id);
    if (r.created || r.updated) ctx.log(`mail: 1 received${name ? ` from ${name}` : ''}, ${r.created} new parcel(s), ${r.updated} updated`);
    return { duplicate: false, ...r };
  }
  return {
    /** Never handles two mails at once; a failure is thrown to the caller, who sends the mail again later. */
    receive(source: Buffer, mailbox?: string): Promise<Received> {
      const next = queue.then(() => take(source, mailbox));
      queue = next.catch(() => {});
      return next;
    },
    /** The mailboxes mails were pushed from in the last 30 days, most recent first. */
    mailboxes(): string[] {
      const limit = ctx.now() - 30 * 86_400_000;
      return Object.entries(pushed()).filter(([, at]) => at > limit).sort((a, b) => b[1] - a[1]).map(([name]) => name);
    },
    lastAt: (): number | null => Number(getSetting(ctx.db, 'mail:lastpush')) || null,
  };
}
export type MailIntake = ReturnType<typeof createMailIntake>;
