// Parcels: reading and writing them, what a mail or a carrier's answer changes, and the notifications that follow.
import type { Hono } from 'hono';
import { carrierName, carrierOf, fromLink, guessCarrier, isCarrier, normalizeNumber, OTHER, pageOf, TrackError, trackerFor, type TrackResult } from './carriers/index.ts';
import type { Ctx } from './ctx.ts';
import { clockIn, dayIn, isDay } from './dates.ts';
import { getSetting } from './db.ts';
import type { Found } from './extract.ts';
import { MESSAGES, messagesFor } from './messages.ts';
import { sendAll } from './notify.ts';
import { DEFAULT_NOTIFY, isFinal, isStatus, NOTIFY_KINDS, parcelName, STATUSES, todayOf, type NotifyKind, type NotifyPrefs, type Parcel, type ParcelEvent, type Status } from './types.ts';

type Row = {
  id: number; number: string | null; carrier: string; title: string | null; merchant: string | null; url: string | null; status: string;
  expected_date: string | null; delivered_date: string | null; last_event: string | null; last_event_at: number | null; pickup_point: string | null; code: string | null;
  track_ref: string | null; slot_from: number | null; slot_to: number | null;
  source: string; archived: number; check_error: string | null; checked_at: number | null; created_at: number; updated_at: number;
};

const toParcel = (r: Row, ctx: Ctx): Parcel => ({
  id: r.id, number: r.number, carrier: r.carrier, title: r.title, merchant: r.merchant, url: r.url,
  status: isStatus(r.status) ? r.status : 'pending',
  expectedDate: r.expected_date, deliveredDate: r.delivered_date, lastEvent: r.last_event, lastEventAt: r.last_event_at, pickupPoint: r.pickup_point,
  slot: r.slot_from !== null && r.slot_to !== null ? { from: r.slot_from, to: r.slot_to } : null, code: r.code,
  source: r.source === 'mail' || r.source === 'assistant' ? r.source : 'manual',
  archived: !!r.archived,
  live: !!r.number && !!trackerFor(r.carrier, ctx.trackers) && (!carrierOf(r.carrier)?.needsRef || !!r.track_ref),
  checkError: r.check_error, checkedAt: r.checked_at, createdAt: r.created_at, updatedAt: r.updated_at,
});

/** Every parcel, the ones that need attention first, then the most recent. */
export function allParcels(ctx: Ctx): Parcel[] {
  return (ctx.db.prepare('SELECT * FROM parcels ORDER BY created_at DESC, id DESC').all() as Row[]).map((r) => toParcel(r, ctx));
}
export function oneParcel(ctx: Ctx, id: number): Parcel | undefined {
  const r = ctx.db.prepare('SELECT * FROM parcels WHERE id = ?').get(id) as Row | undefined;
  return r && toParcel(r, ctx);
}
/** The parcel a number stands for: its tracking number, or the order number it was first known by. */
export function parcelByNumber(ctx: Ctx, number: string): Parcel | undefined {
  const r = (ctx.db.prepare('SELECT * FROM parcels WHERE number = ?').get(number)
    ?? ctx.db.prepare('SELECT p.* FROM parcels p JOIN aliases a ON a.parcel_id = p.id WHERE a.number = ?').get(number)) as Row | undefined;
  return r && toParcel(r, ctx);
}
/** What a mail gave to ask the carrier about a parcel. Kept on the server: it opens the carrier's page for that parcel. */
const trackRefOf = (ctx: Ctx, id: number): string | null => (ctx.db.prepare('SELECT track_ref FROM parcels WHERE id = ?').get(id) as { track_ref: string | null } | undefined)?.track_ref ?? null;
export function eventsOf(ctx: Ctx, id: number): ParcelEvent[] {
  return (ctx.db.prepare('SELECT id, at, status, text, source FROM events WHERE parcel_id = ? ORDER BY at DESC, id DESC').all(id) as { id: number; at: number; status: string | null; text: string; source: string }[])
    .map((e) => ({ id: e.id, at: e.at, status: isStatus(e.status) ? e.status : null, text: e.text, source: e.source === 'carrier' || e.source === 'mail' ? e.source : 'user' }));
}
const addEvent = (ctx: Ctx, id: number, at: number, status: Status | null, text: string, source: ParcelEvent['source']): void => {
  ctx.db.prepare('INSERT OR IGNORE INTO events (parcel_id, at, status, text, source) VALUES (?, ?, ?, ?, ?)').run(id, at, status, text.slice(0, 500), source);
};

export const nameOf = (p: Parcel): string => parcelName(p, carrierName(p.carrier) || (p.number ?? '?'));

export function notifyPrefs(ctx: Ctx): NotifyPrefs {
  let saved: Record<string, unknown> = {};
  try { saved = JSON.parse(getSetting(ctx.db, 'notify') ?? '{}'); } catch { /* keep the defaults */ }
  const prefs = { ...DEFAULT_NOTIFY };
  for (const k of NOTIFY_KINDS) if (typeof saved[k] === 'boolean') prefs[k] = saved[k];
  return prefs;
}

/** The notification a status deserves, if any. */
const kindOf = (s: Status): NotifyKind | null => (s === 'returned' ? 'problem' : s === 'pending' || s === 'info_received' ? null : s);

/** Tells every channel about a parcel, when the owner asked for this kind of news. Never throws. */
/** "10:40 – 12:25", when the window is worth saying: the parcel is on the driver's round. */
const slotOf = (ctx: Ctx, p: Parcel): string | null => (p.slot && p.status === 'out_for_delivery' ? `${clockIn(p.slot.from, ctx.timeZone)} – ${clockIn(p.slot.to, ctx.timeZone)}` : null);
/** A window that moves by less than this is not announced again. */
const SLOT_SHIFT_MS = 30 * 60_000;

export async function notifyParcel(ctx: Ctx, p: Parcel, kind: NotifyKind): Promise<void> {
  if (!ctx.channels.length || !notifyPrefs(ctx)[kind]) return;
  const m = MESSAGES[ctx.lang];
  const name = nameOf(p);
  const lines: string[] = [];
  if (kind !== 'new' && p.lastEvent) lines.push(p.lastEvent);
  if (p.code && !isFinal(p.status)) lines.push(m.notify.code(p.code));
  if (p.status === 'pickup' && p.pickupPoint) lines.push(m.notify.pickupAt(p.pickupPoint));
  const slot = slotOf(ctx, p);
  if (slot) lines.push(m.notify.slot(slot));
  if (p.expectedDate && !isFinal(p.status) && p.status !== 'pickup' && !slot) {
    const today = ctx.today();
    const tomorrow = dayIn(Date.parse(`${today}T12:00:00Z`) + 86_400_000, 'UTC');
    const when = p.expectedDate === today ? m.notify.today : p.expectedDate === tomorrow ? m.notify.tomorrow
      : m.notify.on(new Intl.DateTimeFormat(m.locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(Date.parse(`${p.expectedDate}T12:00:00Z`)));
    lines.push(m.notify.expected(when));
  }
  const carrier = carrierName(p.carrier);
  const ref = [carrier !== name ? carrier : '', p.number ?? ''].filter(Boolean).join(' ');
  if (ref) lines.push(ref);
  const title = kind === 'new' ? `${m.notify.new} · ${name}` : kind === 'slot' ? `${name} · ${m.notify.slotTitle}` : `${name} · ${m.status[p.status]}`;
  const failed = await sendAll(ctx.channels, { kind, title, message: lines.join('\n') || m.status[p.status], url: p.url, parcel: p });
  for (const f of failed) ctx.log(`notification to ${f.channel} failed: ${f.error}`);
}

export type NewParcel = { number: string | null; carrier: string; title?: string | null; merchant?: string | null; url?: string | null; status?: Status; expectedDate?: string | null; source: Parcel['source'] };

export function insertParcel(ctx: Ctx, n: NewParcel, at = ctx.now()): Parcel {
  const url = n.url ?? pageOf(n.carrier, n.number);
  const r = ctx.db.prepare('INSERT INTO parcels (number, carrier, title, merchant, url, status, expected_date, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(n.number, n.carrier, n.title ?? null, n.merchant ?? null, url, n.status ?? 'pending', n.expectedDate ?? null, n.source, at, at);
  return oneParcel(ctx, Number(r.lastInsertRowid))!;
}

const rank = (s: Status): number => STATUSES.indexOf(s);

/**
 * Two parcels that turn out to be one: `keepId` stays and takes the other's history; the other's number (and the
 * numbers it already stood for) lead to it from now on. Returns the number that went.
 */
function joinParcels(ctx: Ctx, keepId: number, goneId: number): string | null {
  const gone = ctx.db.prepare('SELECT * FROM parcels WHERE id = ?').get(goneId) as Row;
  const keep = ctx.db.prepare('SELECT * FROM parcels WHERE id = ?').get(keepId) as Row;
  ctx.db.prepare('UPDATE OR IGNORE events SET parcel_id = ? WHERE parcel_id = ?').run(keepId, goneId);
  ctx.db.prepare('UPDATE aliases SET parcel_id = ? WHERE parcel_id = ?').run(keepId, goneId);
  ctx.db.prepare('DELETE FROM parcels WHERE id = ?').run(goneId);
  if (gone.number) ctx.db.prepare('INSERT OR REPLACE INTO aliases (number, parcel_id) VALUES (?, ?)').run(gone.number, keepId);
  ctx.db.prepare('UPDATE parcels SET title = ?, expected_date = ?, created_at = ?, updated_at = ? WHERE id = ?')
    .run(keep.title ?? gone.title, keep.expected_date ?? gone.expected_date, Math.min(keep.created_at, gone.created_at), ctx.now(), keepId);
  return gone.number;
}

/**
 * Another number a mail gives for the same parcel (two Amazon orders sent in one package: the mail that announces
 * the package names both). The parcel that number had, if any, is joined to this one.
 */
export function addAlias(ctx: Ctx, id: number, number: string): void {
  const other = parcelByNumber(ctx, number);
  if (other?.id === id) return;
  // Only two orders of the same shop are joined on a mail's word: never a parcel a carrier follows.
  if (other && (other.carrier !== oneParcel(ctx, id)?.carrier || other.number !== number)) return;
  if (other) {
    joinParcels(ctx, id, other.id);
    ctx.log(`orders ${number} and ${oneParcel(ctx, id)?.number} travel in one package: joined`);
  } else ctx.db.prepare('INSERT OR REPLACE INTO aliases (number, parcel_id) VALUES (?, ?)').run(number, id);
}

/** The shop's shipping mail and the carrier's first mail about the same parcel come within this of each other. */
const PAIR_WINDOW_MS = 6 * 3_600_000;

/**
 * Amazon names an order by its order number and tells nothing of the carrier; when another carrier delivers it,
 * that carrier's mails speak of their own number and nothing of the order. Nothing written links the two, only the
 * moment: the order was shipped when the carrier first wrote. When exactly one order and one carrier parcel fit,
 * they are one parcel: the carrier's, which keeps the order number (`order_ref`) so Amazon's later mails find it.
 * Returns the parcel that stays, or null when nothing was joined.
 */
export function pairWithOrder(ctx: Ctx, id: number): Parcel | null {
  // An order Amazon says it shipped, and nothing more since: once Amazon announces the delivery, it delivers itself.
  const orders = (shippedAt: number | null, orderId: number | null) => ctx.db.prepare(`
    SELECT p.id, MIN(e.at) AS at FROM parcels p JOIN events e ON e.parcel_id = p.id AND e.source = 'mail' AND e.status = 'in_transit'
    WHERE p.carrier = 'amazon' AND p.status = 'in_transit' AND p.archived = 0 AND p.source = 'mail' AND (?2 IS NULL OR p.id = ?2)
    GROUP BY p.id HAVING ?1 IS NULL OR ABS(MIN(e.at) - ?1) <= ${PAIR_WINDOW_MS}`).all(shippedAt, orderId) as { id: number; at: number }[];
  // A parcel another carrier's mail brought, sent by Amazon or one of its sellers, not joined to an order yet.
  const carried = (firstAt: number | null, parcelId: number | null) => ctx.db.prepare(`
    SELECT p.id, MIN(e.at) AS at FROM parcels p JOIN events e ON e.parcel_id = p.id AND e.source = 'mail'
    WHERE p.carrier <> 'amazon' AND p.merchant = 'Amazon' AND p.archived = 0 AND p.source = 'mail' AND NOT EXISTS (SELECT 1 FROM aliases a WHERE a.parcel_id = p.id) AND (?2 IS NULL OR p.id = ?2)
    GROUP BY p.id HAVING ?1 IS NULL OR ABS(MIN(e.at) - ?1) <= ${PAIR_WINDOW_MS}`).all(firstAt, parcelId) as { id: number; at: number }[];
  const asOrder = orders(null, id)[0];
  const asCarried = asOrder ? undefined : carried(null, id)[0];
  if (!asOrder && !asCarried) return null;
  const others = asOrder ? carried(asOrder.at, null) : orders(asCarried!.at, null);
  // Two that fit: no telling which, both stay.
  if (others.length !== 1) return null;
  const orderId = asOrder ? asOrder.id : others[0].id;
  const keepId = asOrder ? others[0].id : asCarried!.id;
  // The other side must see only one fit too: an order shipped between two carrier mails belongs to neither for sure.
  if ((asOrder ? orders(others[0].at, null) : carried(others[0].at, null)).length !== 1) return null;
  const gone = joinParcels(ctx, keepId, orderId);
  const keep = oneParcel(ctx, keepId)!;
  ctx.log(`order ${gone} and ${keep.carrier} ${keep.number} are one parcel: joined`);
  return oneParcel(ctx, keepId)!;
}

/**
 * A parcel found in a mail: created if new, else completed. What the mail says about the status only counts
 * while no carrier answers for the parcel, and only moves it forward. `silent` skips the notifications
 * (first reading of a mailbox, which replays weeks of old mails).
 */
export async function ingestFound(ctx: Ctx, f: Found, mail: { subject: string; date: number }, opts: { silent?: boolean } = {}): Promise<'created' | 'updated'> {
  const m = MESSAGES[ctx.lang];
  const subject = mail.subject.trim().slice(0, 200) || '…';
  const existing = parcelByNumber(ctx, f.number);
  if (!existing) {
    const status = f.status ?? 'info_received';
    const p = insertParcel(ctx, { number: f.number, carrier: f.carrier, merchant: f.merchant, url: f.url, status, expectedDate: f.expectedDate, source: 'mail' });
    ctx.db.prepare('UPDATE parcels SET last_event = ?, last_event_at = ?, delivered_date = ?, code = ?, pickup_point = ?, track_ref = ? WHERE id = ?')
      .run(m.event.mail(subject), mail.date, status === 'delivered' ? dayIn(mail.date, ctx.timeZone) : null, f.code, f.pickupPoint, f.ref ?? null, p.id);
    addEvent(ctx, p.id, mail.date, status, m.event.mail(subject), 'mail');
    const created = oneParcel(ctx, p.id)!;
    // A carrier that answers says more right away: one notification, with what it said.
    for (const a of f.also ?? []) addAlias(ctx, p.id, a);
    const fresh = isFinal(status) ? created : await checkParcel(ctx, created, { silent: true });
    // The carrier's side of an order already followed is not a new parcel: only real news is told.
    const joined = pairWithOrder(ctx, fresh.id);
    if (!opts.silent) {
      const kind = kindOf(fresh.status);
      if (!joined) await notifyParcel(ctx, fresh, !kind || kind === 'in_transit' ? 'new' : kind);
      else if (kind && kind !== 'in_transit') await notifyParcel(ctx, joined, kind);
    }
    return 'created';
  }
  addEvent(ctx, existing.id, mail.date, f.status, m.event.mail(subject), 'mail');
  // Found by its order number: the shop's mail about a parcel that is followed by its carrier's number.
  const byOrder = existing.number !== f.number;
  const answered = existing.live && existing.checkedAt !== null && !existing.checkError;
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  const set = (col: string, v: string | number | null) => { sets.push(`${col} = ?`); values.push(v); };
  if (!existing.merchant && f.merchant) set('merchant', f.merchant);
  if (!byOrder && existing.carrier === OTHER && f.carrier !== OTHER) set('carrier', f.carrier);
  if (!byOrder && (!existing.url || (existing.source === 'mail' && carrierOf(f.carrier)?.keepLink)) && f.url && f.url !== existing.url) set('url', f.url);
  // The code is kept whoever follows the parcel: only the mail has it.
  const newCode = !!f.code && f.code !== existing.code && !existing.archived && !isFinal(existing.status);
  if (newCode) set('code', f.code);
  if (f.pickupPoint && !existing.pickupPoint) set('pickup_point', f.pickupPoint);
  // The carrier is asked with it from the next round on.
  if (f.ref && f.ref !== trackRefOf(ctx, existing.id)) set('track_ref', f.ref);
  let moved: Status | null = null;
  if (!answered && !existing.archived && !isFinal(existing.status)) {
    const newer = mail.date >= (existing.lastEventAt ?? 0);
    if (f.expectedDate && newer && f.expectedDate !== existing.expectedDate) set('expected_date', f.expectedDate);
    if (f.status && (rank(f.status) > rank(existing.status) || (existing.status === 'problem' && newer && rank(f.status) >= rank('in_transit') && f.status !== 'problem'))) {
      moved = f.status;
      set('status', f.status);
      if (f.status === 'delivered') set('delivered_date', dayIn(mail.date, ctx.timeZone));
    }
    if (newer) { set('last_event', m.event.mail(subject)); set('last_event_at', mail.date); }
  }
  if (sets.length) {
    ctx.db.prepare(`UPDATE parcels SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values, ctx.now(), existing.id);
    const after = oneParcel(ctx, existing.id)!;
    // A code is worth a notification of its own, even when the status did not move.
    const kind = (moved && kindOf(moved)) ?? (newCode ? (after.status === 'pickup' ? 'pickup' as const : 'out_for_delivery' as const) : null);
    if (kind && !opts.silent) await notifyParcel(ctx, after, kind);
  }
  if (!byOrder) for (const a of f.also ?? []) addAlias(ctx, existing.id, a);
  pairWithOrder(ctx, existing.id);
  return 'updated';
}

/** Records a carrier's answer. Notifies when the status moves. */
export async function applyTracking(ctx: Ctx, p: Parcel, r: TrackResult, opts: { silent?: boolean } = {}): Promise<Parcel> {
  for (const e of r.events) addEvent(ctx, p.id, e.at, e.status, e.text, 'carrier');
  // "Announced by the sender" recorded after a real scan is a date the carrier has since corrected (see laposte.ts).
  ctx.db.prepare(`DELETE FROM events WHERE parcel_id = ?1 AND source = 'carrier' AND status = 'info_received'
    AND at > (SELECT MIN(at) FROM events WHERE parcel_id = ?1 AND source = 'carrier' AND status IS NOT NULL AND status <> 'info_received')`).run(p.id);
  const last = r.events.reduce<TrackResult['events'][number] | null>((a, e) => (!a || e.at > a.at ? e : a), null);
  // No event yet (label printed, parcel not handed over): keep what the mail said.
  const status = last ? r.status : p.status;
  const next = {
    status,
    carrier: r.carrier ?? p.carrier,
    url: r.url ?? p.url,
    expected_date: r.expectedDate ?? p.expectedDate,
    delivered_date: status === 'delivered' ? (r.deliveredDate ?? p.deliveredDate ?? (last ? dayIn(last.at, ctx.timeZone) : ctx.today())) : null,
    last_event: last ? last.text : p.lastEvent,
    last_event_at: last ? last.at : p.lastEventAt,
    pickup_point: r.pickupPoint ?? p.pickupPoint,
    // A window lasts as long as the round: gone once the parcel is no longer on it, kept when the carrier was not asked.
    slot: status !== 'out_for_delivery' ? null : r.slot === undefined ? p.slot : r.slot,
  };
  const changed = next.status !== p.status || next.carrier !== p.carrier || next.url !== p.url || next.expected_date !== p.expectedDate || next.delivered_date !== p.deliveredDate
    || next.last_event !== p.lastEvent || next.last_event_at !== p.lastEventAt || next.pickup_point !== p.pickupPoint
    || next.slot?.from !== p.slot?.from || next.slot?.to !== p.slot?.to;
  ctx.db.prepare(`UPDATE parcels SET status = ?, carrier = ?, url = ?, expected_date = ?, delivered_date = ?, last_event = ?, last_event_at = ?, pickup_point = ?, slot_from = ?, slot_to = ?, check_error = NULL, checked_at = ?, updated_at = ? WHERE id = ?`)
    .run(next.status, next.carrier, next.url, next.expected_date, next.delivered_date, next.last_event, next.last_event_at, next.pickup_point, next.slot?.from ?? null, next.slot?.to ?? null, ctx.now(), changed ? ctx.now() : p.updatedAt, p.id);
  const after = oneParcel(ctx, p.id)!;
  // A status that moves says the window with it; a window that appears or shifts later is news of its own.
  const kind = after.status !== p.status ? kindOf(after.status)
    : after.slot && (!p.slot || Math.abs(after.slot.from - p.slot.from) >= SLOT_SHIFT_MS || Math.abs(after.slot.to - p.slot.to) >= SLOT_SHIFT_MS) ? 'slot' as const : null;
  if (kind && !opts.silent) await notifyParcel(ctx, after, kind);
  return after;
}

/** Asks the carrier about one parcel, if a carrier answers for it. Never throws: a failure is written on the parcel. */
export async function checkParcel(ctx: Ctx, p: Parcel, opts: { silent?: boolean } = {}): Promise<Parcel> {
  const track = p.live ? trackerFor(p.carrier, ctx.trackers) : undefined;
  if (!track || !p.number) return p;
  try {
    return await applyTracking(ctx, p, await track(p.number, { lang: ctx.lang, timeZone: ctx.timeZone, ref: trackRefOf(ctx, p.id) }), opts);
  } catch (e) {
    const kind = e instanceof TrackError ? e.kind : 'unavailable';
    // "Not found" is the normal answer for a label that was just printed: not worth a log line.
    if (kind !== 'not_found') ctx.log(`tracking ${p.carrier} ${p.number} failed: ${e instanceof Error ? e.message : e}`);
    ctx.db.prepare('UPDATE parcels SET check_error = ?, checked_at = ? WHERE id = ?').run(kind, ctx.now(), p.id);
    return oneParcel(ctx, p.id)!;
  }
}

export type ParcelInput = { number?: unknown; carrier?: unknown; title?: unknown; url?: unknown; expectedDate?: unknown };
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** Adds a parcel by hand (or for an assistant). Returns the parcel, or the message that says what is wrong. */
export async function addParcel(ctx: Ctx, input: ParcelInput, source: Parcel['source'], m = MESSAGES.en): Promise<Parcel | string> {
  const url = str(input.url, 2000);
  if (url && !/^https:\/\/\S+$/i.test(url)) return m.urlInvalid;
  const link = url ? fromLink(url) : null;
  const typed = str(input.number, 60);
  const number = typed ? normalizeNumber(typed) : (link?.number ?? null);
  if (typed && !number) return m.numberInvalid;
  if (!number && !url) return m.needNumber;
  if (input.carrier !== undefined && input.carrier !== null && input.carrier !== '' && !isCarrier(input.carrier)) return m.carrierUnknown;
  if (input.expectedDate !== undefined && input.expectedDate !== null && input.expectedDate !== '' && !isDay(input.expectedDate)) return m.dateInvalid;
  const carrier = isCarrier(input.carrier) ? input.carrier : (link?.carrier ?? (number ? guessCarrier(number) : OTHER));
  if (number) {
    const twin = parcelByNumber(ctx, number);
    if (twin) return m.taken(nameOf(twin));
  }
  const p = insertParcel(ctx, { number, carrier, title: str(input.title, 80), url: link?.url ?? url, expectedDate: isDay(input.expectedDate) ? input.expectedDate : null, source });
  addEvent(ctx, p.id, ctx.now(), null, MESSAGES[ctx.lang].event.added, 'user');
  return checkParcel(ctx, p, { silent: true });
}

export type ParcelPatch = { title?: unknown; carrier?: unknown; expectedDate?: unknown; archived?: unknown; delivered?: unknown; url?: unknown };

export async function patchParcel(ctx: Ctx, p: Parcel, b: ParcelPatch, m = MESSAGES.en): Promise<Parcel | string> {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  const set = (col: string, v: string | number | null) => { sets.push(`${col} = ?`); values.push(v); };
  if ('title' in b) set('title', str(b.title, 80));
  if ('url' in b) {
    const url = str(b.url, 2000);
    if (url && !/^https:\/\/\S+$/i.test(url)) return m.urlInvalid;
    set('url', url ?? pageOf(p.carrier, p.number));
  }
  let recheck = false;
  if ('carrier' in b) {
    if (!isCarrier(b.carrier)) return m.carrierUnknown;
    if (b.carrier !== p.carrier) {
      set('carrier', b.carrier);
      // The tracking page follows the carrier, unless the link came with the parcel.
      if (!('url' in b) && (!p.url || p.url === pageOf(p.carrier, p.number))) set('url', pageOf(b.carrier, p.number));
      set('check_error', null);
      recheck = true;
    }
  }
  if ('expectedDate' in b) {
    if (b.expectedDate !== null && b.expectedDate !== '' && !isDay(b.expectedDate)) return m.dateInvalid;
    set('expected_date', isDay(b.expectedDate) ? b.expectedDate : null);
  }
  if ('archived' in b) set('archived', b.archived ? 1 : 0);
  if (b.delivered === true && p.status !== 'delivered') {
    set('status', 'delivered');
    set('delivered_date', ctx.today());
    set('last_event', MESSAGES[ctx.lang].event.markedDelivered);
    set('last_event_at', ctx.now());
    addEvent(ctx, p.id, ctx.now(), 'delivered', MESSAGES[ctx.lang].event.markedDelivered, 'user');
    recheck = false;
  }
  if (sets.length) ctx.db.prepare(`UPDATE parcels SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values, ctx.now(), p.id);
  const after = oneParcel(ctx, p.id)!;
  return recheck && !isFinal(after.status) ? checkParcel(ctx, after, { silent: true }) : after;
}

export function registerParcels(app: Hono, ctx: Ctx): void {
  const body = async (c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> => {
    try {
      const b = await c.req.json();
      return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
    } catch { return {}; }
  };
  const find = (raw: string) => (/^\d+$/.test(raw) ? oneParcel(ctx, Number(raw)) : undefined);

  // ?number=… finds one parcel by its tracking number (for another app that knows the number).
  app.get('/api/parcels', (c) => {
    const q = c.req.query('number');
    if (q === undefined) return c.json({ parcels: allParcels(ctx) });
    const number = normalizeNumber(q);
    const p = number ? parcelByNumber(ctx, number) : undefined;
    return c.json({ parcels: p ? [p] : [] });
  });
  app.get('/api/today', (c) => c.json(todayOf(allParcels(ctx), ctx.today())));
  app.get('/api/parcels/:id', (c) => {
    const p = find(c.req.param('id'));
    return p ? c.json({ parcel: p, events: eventsOf(ctx, p.id) }) : c.json({ error: 'not_found', message: messagesFor(c).parcelGone }, 404);
  });
  app.post('/api/parcels', async (c) => {
    const r = await addParcel(ctx, await body(c), 'manual', messagesFor(c));
    return typeof r === 'string' ? c.json({ error: 'invalid', message: r }, 400) : c.json(r, 201);
  });
  app.patch('/api/parcels/:id', async (c) => {
    const p = find(c.req.param('id'));
    if (!p) return c.json({ error: 'not_found', message: messagesFor(c).parcelGone }, 404);
    const r = await patchParcel(ctx, p, await body(c), messagesFor(c));
    return typeof r === 'string' ? c.json({ error: 'invalid', message: r }, 400) : c.json(r);
  });
  app.delete('/api/parcels/:id', (c) => {
    const p = find(c.req.param('id'));
    if (!p) return c.json({ error: 'not_found', message: messagesFor(c).parcelGone }, 404);
    ctx.db.prepare('DELETE FROM parcels WHERE id = ?').run(p.id);
    return c.json({ ok: true });
  });
}
