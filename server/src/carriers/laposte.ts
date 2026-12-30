// La Poste "Suivi v2" API (developer.laposte.fr, free key): one call answers for Colissimo, Chronopost,
// tracked letters and international mail.
//   GET https://api.laposte.fr/suivi/v2/idships/{number}?lang=fr_FR   header X-Okapi-Key
import { dayIn } from '../dates.ts';
import type { Status } from '../types.ts';
import { TrackError, type TrackEvent, type TrackResult, type Tracker } from './index.ts';

const API_URL = 'https://api.laposte.fr/suivi/v2/idships/';

/** Event codes of the API that are not plain "in transit". */
const BY_CODE: Record<string, Status> = {
  DR1: 'info_received', // declared by the sender
  // On the morning of the delivery La Poste sends MD1 ("at its delivery site, being prepared for the round") and ticks
  // "being delivered" on its own timeline: nothing else comes before the delivery itself.
  MD1: 'out_for_delivery',
  MD2: 'out_for_delivery',
  AG1: 'pickup', // waiting at a counter or a pickup point
  PB1: 'problem',
  ND1: 'problem', // could not be delivered
  DO3: 'problem', // held at customs
  RE1: 'returned', // on its way back to the sender
  DI1: 'delivered',
  DI2: 'returned', // delivered back to the sender
};
const statusOfCode = (code: string): Status => BY_CODE[code] ?? (code.startsWith('DI') ? 'delivered' : 'in_transit');

const time = (v: unknown): number | null => {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? null : ms;
};

type RawEvent = { code?: unknown; label?: unknown; date?: unknown };
type RawShipment = {
  holder?: unknown; isFinal?: unknown; estimDate?: unknown; deliveryDate?: unknown; url?: unknown;
  event?: RawEvent[]; contextData?: { removalPoint?: { name?: unknown } };
};

/** Turns the `shipment` of an answer into what Parcelrr keeps. */
export function readShipment(s: RawShipment, timeZone: string): TrackResult {
  const events: (TrackEvent & { code: string })[] = (Array.isArray(s.event) ? s.event : [])
    .flatMap((e) => {
      const at = time(e?.date);
      const code = typeof e?.code === 'string' ? e.code.toUpperCase() : '';
      const text = typeof e?.label === 'string' ? e.label.trim() : '';
      return at !== null && (code || text) ? [{ at, code, text: text || code, status: code ? statusOfCode(code) : null }] : [];
    })
    .sort((a, b) => b.at - a.at);
  // "Being prepared by the sender" comes first by nature, but Chronopost dates it at the moment it announces for the
  // delivery: left there, it would pass for the latest news on delivery day. It is put back just before the first scan.
  const firstScan = events.filter((e) => e.code !== 'DR1').at(-1);
  if (firstScan) {
    for (const e of events) if (e.code === 'DR1' && e.at >= firstScan.at) e.at = firstScan.at - 60_000;
    events.sort((a, b) => b.at - a.at);
  }
  const last = events[0];
  let status: Status = last ? (last.status ?? 'in_transit') : 'pending';
  // La Poste closes the tracking on codes that are not a delivery: a parcel that went back is returned, any other delivered.
  if (s.isFinal === true && status !== 'delivered' && status !== 'returned') status = status === 'problem' ? 'returned' : 'delivered';
  const estimated = time(s.estimDate);
  const delivered = time(s.deliveryDate) ?? (status === 'delivered' && last ? last.at : null);
  const pickup = s.contextData?.removalPoint?.name;
  const url = typeof s.url === 'string' && /^https:\/\//i.test(s.url) ? s.url : null;
  return {
    status,
    events: events.map(({ at, text, status: st }) => ({ at, text, status: st })),
    expectedDate: estimated !== null ? dayIn(estimated, timeZone) : null,
    deliveredDate: status === 'delivered' && delivered !== null ? dayIn(delivered, timeZone) : null,
    url,
    pickupPoint: typeof pickup === 'string' && pickup.trim() ? pickup.trim() : null,
    carrier: s.holder === 3 ? 'chronopost' : s.holder === 4 ? 'colissimo' : undefined,
  };
}

export function createLaPosteTracker({ apiKey, fetch: f = fetch, timeoutMs = 15_000 }: { apiKey: string; fetch?: typeof fetch; timeoutMs?: number }): Tracker {
  return async (number, { lang, timeZone }) => {
    if (!/^[A-Z0-9]{11,15}$/.test(number)) throw new TrackError('invalid_number');
    let res: Response;
    try {
      res = await f(`${API_URL}${encodeURIComponent(number)}?lang=${lang === 'fr' ? 'fr_FR' : 'en_GB'}`, {
        headers: { Accept: 'application/json', 'X-Okapi-Key': apiKey },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new TrackError('unavailable', e instanceof Error ? e.name : '');
    }
    // An unknown number can come back as a 404 with no JSON: the status decides.
    const body = (await res.json().catch(() => null)) as { shipment?: RawShipment; returnCode?: unknown; returnMessage?: unknown; message?: unknown } | null;
    if (res.ok && body?.shipment && typeof body.shipment === 'object') return readShipment(body.shipment, timeZone);
    const detail = String(body?.returnMessage ?? body?.message ?? '').slice(0, 200);
    const code = Number(body?.returnCode);
    if (res.status === 401 || res.status === 403) throw new TrackError('invalid_key', detail);
    if (res.status === 429) throw new TrackError('quota', detail);
    if (res.status === 404 || code === 104 || code === 105) throw new TrackError('not_found', detail);
    if (res.status === 400) throw new TrackError('invalid_number', detail);
    throw new TrackError('unavailable', `HTTP ${res.status} ${detail}`.trim());
  };
}
