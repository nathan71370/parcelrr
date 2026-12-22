// FedEx "Track" API (developer.fedex.com, free: create a project with the Track API, copy its API key and secret key).
//   POST https://apis.fedex.com/oauth/token                  client credentials → a token good for an hour
//   POST https://apis.fedex.com/track/v1/trackingnumbers     header Authorization: Bearer, X-locale for the wording
// FedEx's own tracking page sits behind a bot wall, so this documented API is the only way to ask.
import { dayIn } from '../dates.ts';
import type { Status } from '../types.ts';
import { TrackError, type TrackEvent, type TrackResult, type Tracker } from './index.ts';

const API_HOST = 'https://apis.fedex.com';

/** FedEx status and scan codes that are not plain "in transit". */
const BY_CODE: Record<string, Status> = {
  OC: 'info_received', // label created, parcel not handed over yet
  IN: 'info_received',
  OD: 'out_for_delivery',
  HL: 'pickup', // held at a FedEx location
  HP: 'pickup', // ready for pickup
  DE: 'problem', // delivery exception
  SE: 'problem', // shipment exception
  CA: 'problem', // cancelled
  CD: 'problem', // clearance delay
  RS: 'returned',
  RT: 'returned',
  DL: 'delivered',
};
const code = (v: unknown): string => (typeof v === 'string' ? v.trim().toUpperCase() : '');
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const statusOfCode = (c: string): Status => BY_CODE[c] ?? 'in_transit';
const time = (v: unknown): number | null => {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? null : ms;
};

type RawPlace = { city?: unknown; countryCode?: unknown };
type RawScan = { date?: unknown; eventType?: unknown; eventDescription?: unknown; exceptionDescription?: unknown; derivedStatusCode?: unknown; scanLocation?: RawPlace };
type RawWindow = { window?: { begins?: unknown; ends?: unknown } };
export type RawTrack = {
  latestStatusDetail?: { code?: unknown; derivedCode?: unknown; statusByLocale?: unknown; description?: unknown };
  dateAndTimes?: { type?: unknown; dateTime?: unknown }[];
  scanEvents?: RawScan[];
  estimatedDeliveryTimeWindow?: RawWindow;
  standardTransitTimeWindow?: RawWindow;
  error?: { code?: unknown; message?: unknown };
};

/** Turns one `trackResults` entry of an answer into what Parcelrr keeps. */
export function readTrack(t: RawTrack, timeZone: string): TrackResult {
  const events: TrackEvent[] = (Array.isArray(t.scanEvents) ? t.scanEvents : [])
    .flatMap((e) => {
      const at = time(e?.date);
      const c = code(e?.eventType) || code(e?.derivedStatusCode);
      const what = [text(e?.eventDescription), text(e?.exceptionDescription)].filter(Boolean).join(' – ');
      const city = text(e?.scanLocation?.city);
      const where = city ? ` (${[city, code(e?.scanLocation?.countryCode)].filter(Boolean).join(', ')})` : '';
      return at !== null && (c || what) ? [{ at, text: `${what || c}${where}`, status: c ? statusOfCode(c) : null }] : [];
    })
    .sort((a, b) => b.at - a.at);
  const latest = code(t.latestStatusDetail?.code) || code(t.latestStatusDetail?.derivedCode);
  const status: Status = latest ? statusOfCode(latest) : (events[0]?.status ?? (events.length ? 'in_transit' : 'pending'));
  const dated = (type: string): number | null => time((Array.isArray(t.dateAndTimes) ? t.dateAndTimes : []).find((d) => code(d?.type) === type)?.dateTime);
  const from = time(t.estimatedDeliveryTimeWindow?.window?.begins);
  const to = time(t.estimatedDeliveryTimeWindow?.window?.ends);
  const estimated = dated('ESTIMATED_DELIVERY') ?? to ?? time(t.standardTransitTimeWindow?.window?.ends);
  const delivered = dated('ACTUAL_DELIVERY') ?? (status === 'delivered' && events[0] ? events[0].at : null);
  return {
    status,
    events,
    expectedDate: estimated !== null ? dayIn(estimated, timeZone) : null,
    deliveredDate: status === 'delivered' && delivered !== null ? dayIn(delivered, timeZone) : null,
    // A window of hours is a driver's promise; FedEx also uses the field for "by the end of the day".
    slot: status !== 'out_for_delivery' ? null : from !== null && to !== null && to > from && to - from <= 8 * 3_600_000 ? { from, to } : undefined,
  };
}

type Answer = { output?: { completeTrackResults?: { trackResults?: RawTrack[] }[] }; errors?: { code?: unknown; message?: unknown }[] };

export function createFedexTracker({ apiKey, secretKey, fetch: f = fetch, timeoutMs = 15_000, now = Date.now, host = API_HOST }: { apiKey: string; secretKey: string; fetch?: typeof fetch; timeoutMs?: number; now?: () => number; host?: string }): Tracker {
  let token: { value: string; until: number } | null = null;
  const call = async (path: string, init: RequestInit): Promise<Response> => {
    try {
      return await f(`${host}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new TrackError('unavailable', e instanceof Error ? e.name : '');
    }
  };
  const signIn = async (): Promise<string> => {
    if (token && token.until > now()) return token.value;
    const res = await call('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: apiKey, client_secret: secretKey }).toString(),
    });
    const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
    if (res.status === 400 || res.status === 401 || res.status === 403) throw new TrackError('invalid_key');
    if (res.status === 429) throw new TrackError('quota');
    if (!res.ok || typeof body?.access_token !== 'string') throw new TrackError('unavailable', `token HTTP ${res.status}`);
    const life = typeof body.expires_in === 'number' && body.expires_in > 120 ? body.expires_in : 600;
    token = { value: body.access_token, until: now() + (life - 60) * 1000 };
    return token.value;
  };
  const ask = async (number: string, lang: 'fr' | 'en'): Promise<Response> => call('/track/v1/trackingnumbers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${await signIn()}`, 'X-locale': lang === 'fr' ? 'fr_FR' : 'en_US' },
    body: JSON.stringify({ includeDetailedScans: true, trackingInfo: [{ trackingNumberInfo: { trackingNumber: number } }] }),
  });
  return async (number, { lang, timeZone }) => {
    if (!/^[0-9]{10,34}$/.test(number)) throw new TrackError('invalid_number');
    let res = await ask(number, lang);
    if (res.status === 401) {
      // The token was withdrawn before its time: one fresh one, then the answer stands.
      token = null;
      res = await ask(number, lang);
    }
    const body = (await res.json().catch(() => null)) as Answer | null;
    const first = body?.errors?.[0];
    const detail = `${text(first?.code)} ${text(first?.message)}`.trim().slice(0, 200);
    if (res.status === 401 || res.status === 403) throw new TrackError('invalid_key', detail);
    if (res.status === 429) throw new TrackError('quota', detail);
    if (res.status === 404 || /NOTFOUND/i.test(detail)) throw new TrackError('not_found', detail);
    if (!res.ok) throw new TrackError(res.status === 400 ? 'invalid_number' : 'unavailable', `HTTP ${res.status} ${detail}`.trim());
    // One number can stand for several shipments over the years: the first is the latest.
    const track = body?.output?.completeTrackResults?.[0]?.trackResults?.[0];
    if (!track || typeof track !== 'object') throw new TrackError('unavailable', 'no track result');
    if (track.error && (track.error.code || track.error.message)) {
      const why = `${text(track.error.code)} ${text(track.error.message)}`.trim().slice(0, 200);
      throw new TrackError(/NOTFOUND|NOT_FOUND|no record/i.test(why) ? 'not_found' : 'unavailable', why);
    }
    return readTrack(track, timeZone);
  };
}
