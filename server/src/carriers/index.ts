// The carriers Parcelrr knows: how to recognise their tracking links and numbers, where their tracking page is,
// and, for some, how to ask them where a parcel is (see `track`). Adding a carrier = adding an entry here.
import type { Status } from '../types.ts';

export type TrackEvent = { at: number; text: string; status: Status | null };

/** What a carrier answers about one parcel. */
export type TrackResult = {
  status: Status;
  /** every event known, any order */
  events: TrackEvent[];
  /** YYYY-MM-DD */
  expectedDate?: string | null;
  deliveredDate?: string | null;
  /** the carrier's own tracking page for this parcel */
  url?: string | null;
  pickupPoint?: string | null;
  /** the carrier that really holds the parcel, when the API tells (La Poste answers for Colissimo and Chronopost) */
  carrier?: string;
  /** the time window the driver announces, as instants; null = none any more, absent = not asked */
  slot?: { from: number; to: number } | null;
};

export type TrackErrorKind = 'not_found' | 'invalid_number' | 'invalid_key' | 'quota' | 'unavailable';
export class TrackError extends Error {
  kind: TrackErrorKind;
  constructor(kind: TrackErrorKind, detail = '') {
    super(`${kind}${detail ? `: ${detail}` : ''}`);
    this.kind = kind;
  }
}

/** Asks a carrier where a parcel is. Throws a TrackError. */
export type Tracker = (number: string, opts: { lang: 'fr' | 'en'; timeZone: string; /** what a mail gave to ask about this parcel, for a carrier that `needsRef` */ ref?: string | null }) => Promise<TrackResult>;

export type Carrier = {
  key: string;
  name: string;
  /** Each pattern is tried on a link found in a mail; group 1 is the tracking number. */
  links: RegExp[];
  /** How the carrier is named in a mail, to guess who carries a number found in plain text. */
  mention: RegExp;
  /** Shape of its numbers, tried on a number whose carrier is mentioned in the mail. */
  shape?: RegExp;
  /** A shape so distinctive that it names the carrier on its own. */
  distinctive?: RegExp;
  /** Tracking page of a number; null when the page cannot be built from the number alone. */
  page(number: string): string | null;
  /** Keep the link found in the mail instead of `page()` (the page needs more than the number). */
  keepLink?: boolean;
  /** Key of the tracker that answers for this carrier (see `Trackers`). */
  tracker?: string;
  /** The tracker cannot ask with the number alone: it needs the key found in a link of the carrier's mails. */
  needsRef?: boolean;
};

const enc = encodeURIComponent;

export const CARRIERS: Carrier[] = [
  {
    key: 'colissimo', name: 'Colissimo', tracker: 'laposte',
    links: [/laposte\.fr\/[^\s"'<>]*[?&]code=([A-Z0-9]{11,15})\b/i, /colissimo\.fr\/[^\s"'<>]*[?&](?:colispart|parcelnumber|code)=([A-Z0-9]{11,15})\b/i],
    mention: /colissimo|la\s?poste/i,
    shape: /^(?:[0-9][A-Z][0-9]{11}|[A-Z]{2}[0-9]{9}[A-Z]{2})$/,
    distinctive: /^[5-9][A-Z][0-9]{11}$/,
    page: (n) => `https://www.laposte.fr/outils/suivre-vos-envois?code=${enc(n)}`,
  },
  {
    key: 'chronopost', name: 'Chronopost', tracker: 'laposte',
    links: [/chronopost\.fr\/[^\s"'<>]*[?&](?:listeNumerosLT|listeNumeros|numLT)=([A-Z0-9]{11,15})\b/i],
    mention: /chronopost|chrono\s?relais|shop2shop/i,
    shape: /^(?:[A-Z]{2}[0-9]{9}[A-Z]{2}|[A-Z0-9]{13,15})$/,
    page: (n) => `https://www.chronopost.fr/tracking-no-cms/suivi-page?listeNumerosLT=${enc(n)}`,
  },
  {
    // Tracked letters and international parcels: same API as Colissimo.
    key: 'laposte', name: 'La Poste', tracker: 'laposte',
    links: [],
    mention: /lettre suivie|courrier suivi/i,
    shape: /^[A-Z0-9]{11,15}$/,
    distinctive: /^[A-Z]{2}[0-9]{9}[A-Z]{2}$/,
    page: (n) => `https://www.laposte.fr/outils/suivre-vos-envois?code=${enc(n)}`,
  },
  {
    key: 'mondialrelay', name: 'Mondial Relay', keepLink: true,
    links: [/mondialrelay\.[a-z]{2,3}\/[^\s"'<>]*[?&](?:numeroExpedition|shipmentNumber|NumeroExpedition)=([0-9]{8,12})\b/i],
    mention: /mondial\s?relay|inpost/i,
    shape: /^[0-9]{8,12}$/,
    // The page also wants the postcode: without the link from the mail, send to the search form.
    page: (n) => `https://www.mondialrelay.fr/suivi-de-colis/?numeroExpedition=${enc(n)}`,
  },
  {
    key: 'dpd', name: 'DPD',
    links: [/dpd\.[a-z.]{2,6}\/(?:[a-z]{2}\/)?trace\/([A-Z0-9]{10,28})\b/i, /dpd\.[a-z.]{2,6}\/[^\s"'<>]*[?&](?:parcelNumber|parcelno|pknr)=([A-Z0-9]{10,28})\b/i],
    mention: /\bdpd\b|predict/i,
    shape: /^[A-Z0-9]{10,28}$/,
    page: (n) => `https://trace.dpd.fr/fr/trace/${enc(n)}`,
  },
  {
    key: 'dhl', name: 'DHL',
    links: [/dhl\.[a-z.]{2,6}\/[^\s"'<>]*[?&](?:tracking-id|piececode|trackingNumber|AWB|idc)=([A-Z0-9]{8,39})\b/i],
    mention: /\bdhl\b/i,
    shape: /^[A-Z0-9]{8,39}$/,
    page: (n) => `https://www.dhl.com/fr-fr/home/tracking.html?tracking-id=${enc(n)}`,
  },
  {
    key: 'ups', name: 'UPS',
    links: [/ups\.com\/[^\s"'<>]*[?&](?:tracknum|trackNums|InquiryNumber1|trackingNumber)=([A-Z0-9]{9,22})\b/i],
    mention: /\bups\b/i,
    shape: /^(?:1Z[0-9A-Z]{16}|[0-9]{9,22})$/,
    distinctive: /^1Z[0-9A-Z]{16}$/,
    page: (n) => `https://www.ups.com/track?tracknum=${enc(n)}`,
  },
  {
    key: 'gls', name: 'GLS', tracker: 'gls', needsRef: true,
    links: [/gls-[a-z]+\.[a-z]{2,3}\/[^\s"'<>]*[?&](?:match|txtRefNo|parcelNo)=([A-Z0-9]{8,20})\b/i],
    mention: /\bgls\b/i,
    shape: /^[A-Z0-9]{8,20}$/,
    page: (n) => `https://gls-group.com/FR/fr/suivi-colis/?match=${enc(n)}`,
  },
  {
    key: 'fedex', name: 'FedEx', tracker: 'fedex',
    links: [/fedex\.com\/[^\s"'<>]*[?&](?:trknbr|tracknumbers|trackingnumber)=([0-9]{10,22})\b/i],
    mention: /fedex|\btnt\b/i,
    shape: /^[0-9]{10,22}$/,
    page: (n) => `https://www.fedex.com/fedextrack/?trknbr=${enc(n)}`,
  },
  {
    key: 'colisprive', name: 'Colis Privé',
    links: [/colisprive\.[a-z]{2,3}\/[^\s"'<>]*[?&]numColis=([A-Z0-9]{10,30})\b/i],
    mention: /colis\s?priv[ée]/i,
    shape: /^[A-Z0-9]{10,30}$/,
    page: (n) => `https://www.colisprive.com/moncolis/pages/detailColis.aspx?numColis=${enc(n)}`,
  },
  {
    key: 'relaiscolis', name: 'Relais Colis',
    links: [/relaiscolis\.com\/suivi-de-colis\/index\/tracking\/reference\/([A-Z0-9]{8,20})\b/i],
    mention: /relais\s?colis/i,
    shape: /^[A-Z0-9]{8,20}$/,
    page: (n) => `https://www.relaiscolis.com/suivi-de-colis/index/tracking/reference/${enc(n)}/`,
  },
  {
    // Amazon delivers most of its parcels itself: the order number stands for the tracking number.
    // Its tracking page needs the shipment too (the order alone answers "unable to get the tracking information"):
    // the link of the mail is kept, and the order page stands in when there is none.
    key: 'amazon', name: 'Amazon', keepLink: true,
    links: [/amazon\.[a-z.]{2,6}\/(?![^\s"'<>]*intent=feedback)[^\s"'<>]*(?:ship-?track|progress-tracker|your-orders|order-details)[^\s"'<>]*[?&]orderI[dD]=([0-9]{3}-[0-9]{7}-[0-9]{7})\b/i],
    mention: /amazon/i,
    shape: /^[0-9]{3}-[0-9]{7}-[0-9]{7}$/,
    distinctive: /^[0-9]{3}-[0-9]{7}-[0-9]{7}$/,
    page: (n) => `https://www.amazon.fr/your-orders/order-details?orderID=${enc(n)}`,
  },
];

export const OTHER = 'other';
const BY_KEY = new Map(CARRIERS.map((c) => [c.key, c]));
export const carrierOf = (key: string): Carrier | undefined => BY_KEY.get(key);
export const isCarrier = (key: unknown): key is string => typeof key === 'string' && (key === OTHER || BY_KEY.has(key));
export const carrierName = (key: string): string => BY_KEY.get(key)?.name ?? '';

/** A tracking number as stored: upper case, without the spaces, dots and dashes a mail or a person adds. */
export function normalizeNumber(raw: string): string | null {
  const v = raw.trim().toUpperCase();
  // Amazon order numbers keep their dashes.
  if (/^[0-9]{3}-[0-9]{7}-[0-9]{7}$/.test(v)) return v;
  const n = v.replace(/[\s.\-_]/g, '');
  return /^[A-Z0-9]{8,39}$/.test(n) && (n.match(/[0-9]/g) ?? []).length >= 3 ? n : null;
}

/** The carrier's own address carried by a click tracker in one of its parameters, when it is about this number. */
function wrappedIn(link: string, re: RegExp, number: string): string | null {
  try {
    for (const v of new URL(link).searchParams.values()) {
      if (!/^https:\/\/\S+$/i.test(v)) continue;
      const m = v.match(re);
      if (m && normalizeNumber(m[1]) === number) return v;
    }
  } catch { /* not an address: no inner link */ }
  return null;
}

/** The carrier and number a link points to, if it is a tracking link of a known carrier. */
export function fromLink(link: string): { carrier: string; number: string; url: string } | null {
  // Shops wrap links in click trackers: the real address is often inside, percent-encoded once or twice.
  const forms = [link];
  for (let i = 0; i < 2; i++) {
    try {
      const d = decodeURIComponent(forms[forms.length - 1]);
      if (d === forms[forms.length - 1]) break;
      forms.push(d);
    } catch { break; }
  }
  for (const form of forms) {
    for (const c of CARRIERS) {
      for (const re of c.links) {
        const m = form.match(re);
        const number = m && normalizeNumber(m[1]);
        if (!number) continue;
        // A direct link is kept when the page needs more than the number; a wrapped one cannot be trusted to last,
        // but the address it wraps can.
        const direct = form === link && /^https:\/\//i.test(link);
        return { carrier: c.key, number, url: c.keepLink ? (direct ? link : (wrappedIn(link, re, number) ?? c.page(number) ?? link)) : (c.page(number) ?? link) };
      }
    }
  }
  // A shop's own tracking page (Narvar and the like) names the carrier in the path and the number in the query.
  for (const form of forms) {
    const m = form.match(/[?&]tracking_?numbers?=([A-Z0-9]{8,39})\b/i);
    const number = m && normalizeNumber(m[1]);
    if (!number) continue;
    const carrier = guessCarrier(number, form.replace(/[/?&=._-]+/g, ' '));
    return { carrier, number, url: pageOf(carrier, number) ?? (/^https:\/\/\S+$/i.test(link) ? link : null) ?? link };
  }
  return null;
}

/** Who carries this number: its shape when it is distinctive, else the carrier the text names. */
export function guessCarrier(number: string, text = ''): string {
  for (const c of CARRIERS) if (c.distinctive?.test(number)) return c.key;
  for (const c of CARRIERS) if (c.mention.test(text) && (!c.shape || c.shape.test(number))) return c.key;
  return OTHER;
}

export const pageOf = (carrier: string, number: string | null): string | null => (number ? (BY_KEY.get(carrier)?.page(number) ?? null) : null);

/** The trackers that are switched on, by key (`laposte`…). */
export type Trackers = Record<string, Tracker>;
export const trackerFor = (carrier: string, trackers: Trackers): Tracker | undefined => {
  const key = BY_KEY.get(carrier)?.tracker;
  return key ? trackers[key] : undefined;
};
