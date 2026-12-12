// Reads the mailbox over IMAP, read-only: nothing is marked as read, moved or deleted, and no mail is stored.
// A bookmark (the last UID seen) is kept in the settings so each mail is read once.
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import type { Ctx } from './ctx.ts';
import { getSetting, setSetting } from './db.ts';
import { bodyOf, codeIn, extractParcels, looksLikeShipping, trackingAnchors, type Found, type Mail } from './extract.ts';
import type { Follower } from './follow.ts';
import { ingestFound } from './parcels.ts';

export type MailConfig = {
  host: string; port: number; secure: boolean; user: string; password: string;
  mailbox: string;
  /** how far back the first reading goes */
  lookbackDays: number;
};

/** Completes what the rules found in a mail (see llm.ts). */
export type Enricher = (mail: Mail, found: Found[]) => Promise<Found[]>;

export type ScanResult = { read: number; created: number; updated: number };

/** Mails bigger than this are read up to this size: tracking details are at the top. */
const MAX_BYTES = 1_500_000;
/** At most this many mails per scan; the rest waits for the next one. */
const MAX_PER_SCAN = 500;
/** News older than this is no longer worth a notification. */
const STALE_MS = 24 * 3_600_000;

/** Handles one mail, whatever brought it. */
export async function handleMail(ctx: Ctx, mail: Mail, opts: { silent?: boolean; enrich?: Enricher; follow?: Follower } = {}): Promise<{ created: number; updated: number }> {
  let found = extractParcels(mail, ctx.timeZone);
  // Nothing written in the mail itself: the number may be behind its "track my order" link.
  if (!found.length && opts.follow && looksLikeShipping(mail)) {
    const anchors = trackingAnchors(mail);
    if (anchors.length) found = extractParcels(mail, ctx.timeZone, await opts.follow(anchors));
  }
  if (opts.enrich && (found.length || looksLikeShipping(mail))) {
    try {
      found = await opts.enrich(mail, found);
    } catch (e) {
      ctx.log(`LLM reading failed, keeping what the rules found: ${e instanceof Error ? e.message : e}`);
    }
  }
  const out = { created: 0, updated: 0 };
  // A parcel the rules did not find themselves (LLM) still gets the code its mail gives.
  if (found.length === 1 && !found[0].code && found[0].status !== 'delivered') found[0] = { ...found[0], code: codeIn(bodyOf(mail)) };
  for (const f of found) out[await ingestFound(ctx, f, { subject: mail.subject, date: mail.date }, opts)]++;
  return out;
}

export function createMailReader(ctx: Ctx, cfg: MailConfig, enrich?: Enricher, follow?: Follower) {
  let running: Promise<ScanResult> | null = null;

  async function scan(): Promise<ScanResult> {
    const result: ScanResult = { read: 0, created: 0, updated: 0 };
    const client = new ImapFlow({ host: cfg.host, port: cfg.port, secure: cfg.secure, auth: { user: cfg.user, pass: cfg.password }, logger: false, socketTimeout: 60_000 });
    // imapflow reports a dropped connection as an event: without a listener it would crash the server.
    client.on('error', () => {});
    await client.connect();
    try {
      const box = await client.mailboxOpen(cfg.mailbox, { readOnly: true });
      const validity = String(box.uidValidity);
      const first = getSetting(ctx.db, 'mail:uidvalidity') !== validity;
      const last = first ? 0 : Number(getSetting(ctx.db, 'mail:lastuid') ?? 0);
      const query = first ? { since: new Date(ctx.now() - cfg.lookbackDays * 86_400_000) } : { uid: `${last + 1}:*` };
      const uids = ((await client.search(query, { uid: true })) || []).filter((u) => u > last).sort((a, b) => a - b).slice(0, MAX_PER_SCAN);
      // Nothing recent on a first reading: start from the end of the mailbox.
      let bookmark = first && uids.length === 0 ? Math.max(0, box.uidNext - 1) : last;
      for (const uid of uids) {
        const msg = await client.fetchOne(String(uid), { source: { start: 0, maxLength: MAX_BYTES }, internalDate: true }, { uid: true });
        if (msg && msg.source) {
          const parsed = await simpleParser(msg.source, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
          const sender = parsed.from?.value[0];
          const date = parsed.date?.getTime() ?? (msg.internalDate instanceof Date ? msg.internalDate.getTime() : ctx.now());
          const mail: Mail = { from: { name: sender?.name ?? '', address: sender?.address ?? '' }, subject: parsed.subject ?? '', text: parsed.text ?? '', html: typeof parsed.html === 'string' ? parsed.html : '', date };
          // Old mail (a first reading replays weeks of it) fills the list without ringing for each parcel.
          const r = await handleMail(ctx, mail, { silent: first || date < ctx.now() - STALE_MS, enrich, follow });
          result.read++;
          result.created += r.created;
          result.updated += r.updated;
        }
        bookmark = uid;
        setSetting(ctx.db, 'mail:lastuid', String(bookmark));
        setSetting(ctx.db, 'mail:uidvalidity', validity);
      }
      setSetting(ctx.db, 'mail:uidvalidity', validity);
      setSetting(ctx.db, 'mail:lastuid', String(bookmark));
    } finally {
      await client.logout().catch(() => client.close());
    }
    return result;
  }

  return {
    account: cfg.user,
    /** Reads the new mails. One scan at a time: a second call joins the one in progress. Never throws. */
    scan(): Promise<ScanResult> {
      running ??= scan()
        .then((r) => {
          setSetting(ctx.db, 'mail:lastscan', String(ctx.now()));
          setSetting(ctx.db, 'mail:lasterror', '');
          if (r.created || r.updated) ctx.log(`mail: ${r.read} read, ${r.created} new parcel(s), ${r.updated} updated`);
          return r;
        })
        .catch((e) => {
          const message = e instanceof Error ? ((e as { responseText?: string }).responseText ?? e.message) : String(e);
          setSetting(ctx.db, 'mail:lastscan', String(ctx.now()));
          setSetting(ctx.db, 'mail:lasterror', message.slice(0, 300));
          ctx.log(`mail: reading failed: ${message}`);
          return { read: 0, created: 0, updated: 0 };
        })
        .finally(() => { running = null; });
      return running;
    },
  };
}
export type MailReader = ReturnType<typeof createMailReader>;
