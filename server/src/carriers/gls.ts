// GLS France has no public API, but the "follow my parcel" link of its mails opens a page that reads the parcel
// from a JSON service, with the key found in that link. Parcelrr asks the same service:
//   GET https://public.infra-prod.prod.cloud.fr.gls-group.com/consignee-ws/api/v1/command/{key}
// On the day of delivery the page shows the driver's time window, which comes from the round planner (Proxipick),
// reached through the short link the first answer gives. None of this is documented: every step is read defensively,
// and a missing time window never loses the tracking itself.
import { dayIn, instantIn } from '../dates.ts';
import type { Status } from '../types.ts';
import { TrackError, type TrackEvent, type TrackResult, type Tracker } from './index.ts';

const API_URL = 'https://public.infra-prod.prod.cloud.fr.gls-group.com/consignee-ws/api/v1/command/';
const ROUND_HOST = 'https://gls.proxipick.com';
/** GLS France writes its dates as local time. */
const GLS_TZ = 'Europe/Paris';

/** The key of a parcel in a link of a GLS France mail: https://moncolis.gls-france.com/fr/{key}?… */
export function glsRefIn(links: string[]): string | null {
  for (const link of links) {
    const m = link.match(/^https:\/\/moncolis\.gls-france\.com\/[a-z]{2}\/([A-Za-z0-9]{24,96})(?:[/?#]|$)/);
    if (m) return m[1];
  }
  return null;
}

/** GLS event codes: what they mean for the parcel, and how to say it. Unknown codes are plain "in transit". */
const CODES: Record<string, [Status, string, string]> = {
  CON: ['info_received', 'Colis annoncé à GLS', 'Parcel announced to GLS'],
  EXP: ['in_transit', 'Colis en route', 'Parcel on its way'],
  PBC: ['in_transit', 'Colis en route', 'Parcel on its way'],
  TRA: ['in_transit', 'Colis en transit', 'Parcel in transit'],
  REC: ['in_transit', 'Arrivé à l’agence de livraison', 'Arrived at the delivery depot'],
  DOU: ['in_transit', 'En cours de dédouanement', 'Being cleared through customs'],
  DEP: ['in_transit', 'Bientôt disponible au Relais GLS', 'Soon available at the GLS pickup point'],
  DEK: ['in_transit', 'Bientôt disponible en Locker GLS', 'Soon available at the GLS locker'],
  TRV: ['out_for_delivery', 'En cours de livraison', 'Out for delivery'],
  LIP: ['pickup', 'Disponible au Relais GLS', 'Available at the GLS pickup point'],
  LTP: ['pickup', 'Disponible au Relais GLS', 'Available at the GLS pickup point'],
  LIK: ['pickup', 'Disponible en Locker GLS', 'Available at the GLS locker'],
  LTK: ['pickup', 'Disponible en Locker GLS', 'Available at the GLS locker'],
  PAQ: ['pickup', 'Le colis attend à l’agence GLS', 'The parcel is waiting at the GLS depot'],
  DEL: ['problem', 'Livraison reportée', 'Delivery postponed'],
  INC: ['problem', 'Livraison reportée', 'Delivery postponed'],
  PBP: ['problem', 'Incident : pas de livraison aujourd’hui', 'Incident: no delivery today'],
  PBA: ['problem', 'Problème d’adresse', 'Address problem'],
  SIN: ['problem', 'Le colis n’a pas pu être livré', 'The parcel could not be delivered'],
  NLI: ['problem', 'Le colis n’a pas pu être livré', 'The parcel could not be delivered'],
  NLK: ['problem', 'Le colis n’a pas pu être livré', 'The parcel could not be delivered'],
  NLP: ['problem', 'Le colis n’a pas pu être déposé au Relais GLS', 'The parcel could not be left at the GLS pickup point'],
  RET: ['returned', 'Retourné à l’expéditeur', 'Returned to the sender'],
  LIR: ['returned', 'Livré en retour chez l’expéditeur', 'Delivered back to the sender'],
  LIV: ['delivered', 'Colis livré', 'Parcel delivered'],
  LTV: ['delivered', 'Colis livré', 'Parcel delivered'],
  LTL: ['delivered', 'Colis livré', 'Parcel delivered'],
  LIL: ['delivered', 'Colis livré', 'Parcel delivered'],
  LIT: ['delivered', 'Colis livré', 'Parcel delivered'],
  LTT: ['delivered', 'Colis livré', 'Parcel delivered'],
};
const code = (v: unknown): string => (typeof v === 'string' ? v.trim().toUpperCase() : '');
const statusOfCode = (c: string): Status => CODES[c]?.[0] ?? 'in_transit';
const textOfCode = (c: string, lang: 'fr' | 'en'): string => CODES[c]?.[lang === 'fr' ? 1 : 2] ?? c;

type RawEvent = { typeEvenement?: unknown; datecreation?: unknown };
type RawCommand = { colis?: { statutColis?: unknown; dateTheoriqueLivraison?: unknown }; evenements?: RawEvent[]; linkTF?: unknown };

/** Turns an answer of the service into what Parcelrr keeps (without the time window, asked elsewhere). */
export function readCommand(c: RawCommand, lang: 'fr' | 'en', timeZone: string): TrackResult {
  const events: TrackEvent[] = (Array.isArray(c.evenements) ? c.evenements : [])
    .flatMap((e) => {
      const type = code(e?.typeEvenement);
      const at = typeof e?.datecreation === 'string' ? instantIn(e.datecreation, GLS_TZ) : null;
      return type && at !== null ? [{ at, text: textOfCode(type, lang), status: statusOfCode(type) }] : [];
    })
    .sort((a, b) => b.at - a.at);
  const last = events[0];
  const current = code(c.colis?.statutColis);
  const status: Status = current ? statusOfCode(current) : (last?.status ?? 'pending');
  const planned = typeof c.colis?.dateTheoriqueLivraison === 'string' ? instantIn(c.colis.dateTheoriqueLivraison.replace(/ 00:00:00/, ' 12:00:00'), GLS_TZ) : null;
  return {
    status,
    events,
    expectedDate: planned !== null && status !== 'delivered' && status !== 'returned' ? dayIn(planned, GLS_TZ) : null,
    deliveredDate: status === 'delivered' && last ? dayIn(last.at, timeZone) : null,
  };
}

/** A time window as the round planner writes it. */
export function readWindow(eta: unknown): { from: number; to: number } | null {
  const e = eta && typeof eta === 'object' ? (eta as { dateMin?: unknown; dateMax?: unknown }) : {};
  const from = typeof e.dateMin === 'string' ? Date.parse(e.dateMin) : NaN;
  const to = typeof e.dateMax === 'string' ? Date.parse(e.dateMax) : NaN;
  return Number.isFinite(from) && Number.isFinite(to) && to >= from && to - from <= 24 * 3_600_000 ? { from, to } : null;
}

export function createGlsTracker({ fetch: f = fetch, timeoutMs = 15_000 }: { fetch?: typeof fetch; timeoutMs?: number } = {}): Tracker {
  const get = (url: string, init: RequestInit = {}) => f(url, { ...init, headers: { Accept: 'application/json', ...(init.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(timeoutMs) });

  /** The driver's time window, from the short link of the answer. Only fixed hosts are ever asked. */
  async function windowOf(shortLink: unknown): Promise<{ from: number; to: number } | null> {
    if (typeof shortLink !== 'string' || !/^https:\/\/gls\.tf\/[A-Za-z0-9]{4,40}$/.test(shortLink)) return null;
    // gls.tf → gls.proxipick.com/tracking/short/{id} → (Refresh header) …/tracking/{order key}
    const hop = await get(shortLink, { redirect: 'manual' });
    const short = hop.headers.get('location') ?? '';
    if (!/^https:\/\/gls\.proxipick\.com\/tracking\/short\/[A-Za-z0-9]{4,40}$/.test(short)) return null;
    const page = await get(short, { redirect: 'manual' });
    const key = `${page.headers.get('refresh') ?? ''} ${page.headers.get('location') ?? ''}`.match(/gls\.proxipick\.com\/(?:[a-z]{2}\/)?tracking\/([A-Fa-f0-9]{32})\b/)?.[1];
    if (!key) return null;
    const res = await get(`${ROUND_HOST}/api/track?orderKey=${key}`);
    const order = res.ok ? ((await res.json().catch(() => null)) as { order?: { etaAvailable?: unknown; lastKnownEta?: unknown } } | null)?.order : undefined;
    if (!order) return null;
    const known = readWindow(order.lastKnownEta);
    if (known || order.etaAvailable !== true) return known;
    // The page asks for the window this way the first time it is opened.
    const asked = await get(`${ROUND_HOST}/backend/api/public/orders/${key}/subscribe_eta`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    return asked.ok ? readWindow(await asked.json().catch(() => null)) : null;
  }

  return async (_number, { lang, timeZone, ref }) => {
    if (!ref || !/^[A-Za-z0-9]{24,96}$/.test(ref)) throw new TrackError('not_found', 'no link from a GLS mail yet');
    let res: Response;
    try {
      res = await get(`${API_URL}${ref}`);
    } catch (e) {
      throw new TrackError('unavailable', e instanceof Error ? e.name : '');
    }
    const body = (await res.json().catch(() => null)) as RawCommand | null;
    if (res.status === 404 || (res.ok && !body?.colis)) throw new TrackError('not_found');
    if (!res.ok || !body) throw new TrackError('unavailable', `HTTP ${res.status}`);
    const result = readCommand(body, lang, timeZone);
    if (result.status === 'out_for_delivery') {
      // undefined = could not ask: keep the window already known.
      result.slot = await windowOf(body.linkTF).catch(() => undefined);
    }
    return result;
  };
}
