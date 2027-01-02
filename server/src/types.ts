// Types shared by the server and the client (the client re-exports them).
export type Lang = 'fr' | 'en';
export const LANGS: Lang[] = ['fr', 'en'];

/**
 * Where a parcel is. The order is the usual life of a parcel: a status read in a mail only ever
 * moves a parcel forward in this list, while a carrier's answer is taken as it comes.
 */
export const STATUSES = ['pending', 'info_received', 'in_transit', 'out_for_delivery', 'pickup', 'problem', 'delivered', 'returned'] as const;
export type Status = (typeof STATUSES)[number];
export const isStatus = (v: unknown): v is Status => typeof v === 'string' && (STATUSES as readonly string[]).includes(v);
/** Nothing more will happen to a parcel in one of these. */
export const FINAL: readonly Status[] = ['delivered', 'returned'];
export const isFinal = (s: Status): boolean => FINAL.includes(s);

export type Parcel = {
  id: number;
  /** tracking number, upper case, no spaces; null when only a tracking link is known */
  number: string | null;
  /** key of a carrier in the registry, 'other' when unknown */
  carrier: string;
  /** name given by the user; null = show the merchant, else the carrier */
  title: string | null;
  /** who sent it, read in the mail */
  merchant: string | null;
  /** page to follow the parcel */
  url: string | null;
  status: Status;
  /** day the carrier or the merchant announces, YYYY-MM-DD */
  expectedDate: string | null;
  /** day it was delivered, YYYY-MM-DD */
  deliveredDate: string | null;
  /** text of the latest event */
  lastEvent: string | null;
  lastEventAt: number | null;
  /** where to collect it, when the carrier says so */
  pickupPoint: string | null;
  /** the time window the driver announces for the delivery, as instants; null when none is known */
  slot: { from: number; to: number } | null;
  /** the code to give the courier or to type at the locker, when a mail gave one */
  code: string | null;
  source: 'mail' | 'manual' | 'assistant';
  archived: boolean;
  /** whether a carrier API is asked for this parcel (otherwise mails are its only news) */
  live: boolean;
  /** why the last carrier check failed: 'not_found', 'invalid_key', 'quota', 'unavailable'; null when fine */
  checkError: string | null;
  checkedAt: number | null;
  createdAt: number;
  updatedAt: number;
};

export type ParcelEvent = {
  id: number;
  at: number;
  /** status this event put the parcel in, when known */
  status: Status | null;
  text: string;
  source: 'carrier' | 'mail' | 'user';
};

/** What can trigger a notification. */
export const NOTIFY_KINDS = ['new', 'in_transit', 'out_for_delivery', 'slot', 'pickup', 'delivered', 'problem'] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];
export type NotifyPrefs = Record<NotifyKind, boolean>;
export const DEFAULT_NOTIFY: NotifyPrefs = { new: true, in_transit: false, out_for_delivery: true, slot: true, pickup: true, delivered: true, problem: true };

export type CarrierInfo = { key: string; name: string; /** a carrier API answers for it, and its key is set */ live: boolean; /** a carrier API exists for it */ liveCapable: boolean };

export type Setup = {
  mail: { configured: boolean; account: string | null; lastScanAt: number | null; lastError: string | null };
  carriers: CarrierInfo[];
  /** notification channels with their settings filled in: 'gotify', 'ntfy', 'apprise', 'webhook' */
  channels: string[];
  llm: boolean;
  mcp: boolean;
};

/** `homeHref`: where the home button of the header leads; no button without it. */
export type State = { parcels: Parcel[]; today: string; setup: Setup; notify: NotifyPrefs; homeHref?: string };

/** The short answer to "what is coming today?", for a morning summary or another app. */
export type Today = { today: string; arriving: Parcel[]; pickup: Parcel[]; problems: Parcel[] };

/** The name to show for a parcel. */
export const parcelName = (p: Pick<Parcel, 'title' | 'merchant'>, carrierName: string): string => p.title ?? p.merchant ?? carrierName;

/** True when the parcel is expected today: out for delivery, or announced for today (or earlier and still not here). */
export function arrivesToday(p: Parcel, today: string): boolean {
  if (p.archived || isFinal(p.status) || p.status === 'pickup') return false;
  return p.status === 'out_for_delivery' || p.expectedDate === today;
}

export function todayOf(parcels: Parcel[], today: string): Today {
  const active = parcels.filter((p) => !p.archived && !isFinal(p.status));
  return {
    today,
    arriving: active.filter((p) => arrivesToday(p, today)),
    pickup: active.filter((p) => p.status === 'pickup'),
    problems: active.filter((p) => p.status === 'problem'),
  };
}
