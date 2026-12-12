// Reads a mail and finds the parcels it talks about: tracking links first (the surest), then tracking
// numbers written in the text. Pure functions, no network: an optional LLM can complete them (see llm.ts).
import { CARRIERS, fromLink, guessCarrier, normalizeNumber, pageOf } from './carriers/index.ts';
import { dayIn } from './dates.ts';
import type { Status } from './types.ts';

export type Mail = {
  from: { name: string; address: string };
  subject: string;
  /** plain text part; may be empty */
  text: string;
  /** HTML part; may be empty */
  html: string;
  /** when it was sent */
  date: number;
};

export type Found = {
  number: string;
  carrier: string;
  url: string | null;
  merchant: string | null;
  /** what the mail says about the parcel; null when it says nothing clear */
  status: Status | null;
  /** YYYY-MM-DD */
  expectedDate: string | null;
};

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', eacute: 'é', egrave: 'è', agrave: 'à', ecirc: 'ê', ccedil: 'ç', ocirc: 'ô', ucirc: 'û', icirc: 'î', rsquo: '’', deg: '°' };
const decodeEntities = (s: string): string =>
  s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });

/** The text a person reads in an HTML mail. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>|<\/(p|div|tr|td|th|li|h[1-6]|table)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t ​‌﻿]+/g, ' ')
    .replace(/ ?\n[\s]*/g, '\n')
    .trim();
}

/** Every link of the mail, from the HTML and from the text, without duplicates. */
export function linksOf(mail: Pick<Mail, 'text' | 'html'>): string[] {
  const out = new Set<string>();
  for (const m of mail.html.matchAll(/href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) out.add(decodeEntities(m[1] ?? m[2]).trim());
  for (const m of `${mail.text}\n${mail.html.replace(/<[^>]+>/g, ' ')}`.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) out.add(decodeEntities(m[0]).replace(/[.,;:!?]+$/, ''));
  return [...out].filter((l) => /^https?:\/\//i.test(l));
}

/** The links a person would click to follow the parcel ("Suivre mon colis", "Track your order"), https only. */
export function trackingAnchors(mail: Pick<Mail, 'html'>): string[] {
  const out = new Set<string>();
  for (const m of mail.html.matchAll(/<a\b[^>]*?href\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = htmlToText(m[3].replace(/<img\b[^>]*?alt\s*=\s*["']([^"']*)["'][^>]*>/gi, ' $1 '));
    const href = decodeEntities(m[1] ?? m[2]).trim();
    if (/^https:\/\//i.test(href) && label.length <= 80 && /suiv|track|o[uù] est (?:mon|ma|votre)|where is (?:my|your)/i.test(label)) out.add(href);
  }
  return [...out];
}

/** The body as text: the text part, or the HTML read as text when the text part is missing or a stub. */
export function bodyOf(mail: Pick<Mail, 'text' | 'html'>): string {
  const fromHtml = mail.html ? htmlToText(mail.html) : '';
  return mail.text.trim().length >= fromHtml.length / 4 && mail.text.trim() ? mail.text : fromHtml;
}

const SHIPPING = /colis|livraison|livr[ée]|exp[ée]di|suivi|point relais|commande|parcel|package|shipment|shipped|delivery|delivered|tracking|dispatched|your order/i;
/** A mail worth a closer look (and worth an LLM call). */
export const looksLikeShipping = (mail: Pick<Mail, 'subject' | 'text' | 'html'>): boolean => SHIPPING.test(mail.subject) || SHIPPING.test(bodyOf(mail).slice(0, 4000));

// "Numéro de suivi : 6A12345678901", "Tracking number 1Z…", "colis n° 12345678"…
const LABELLED = /(?:num[ée]ro\s+(?:de\s+|du\s+)?(?:suivi|colis|d[’']exp[ée]dition|tracking|bordereau)|n[°ºo]\.?\s*(?:de\s+|du\s+)?(?:suivi|colis|tracking|bordereau)|(?:suivi|colis|exp[ée]dition|bordereau)\s+n[°ºo]\.?|waybill\s+(?:number|no\.?)|tracking\s+(?:number|no\.?|id|code|#)|tracking\s*:|parcel\s+(?:number|no\.?|id)|shipment\s+(?:number|id)|consignment\s+(?:number|no\.?))\s*(?:est|is|:|#|-|–)?\s*:?\s*\n?\s*([A-Z0-9][A-Z0-9 .\-]{6,38}[A-Z0-9])/gi;
// Shapes that can be trusted without a label, in a mail that talks about shipping.
const BARE = [/\b1Z[0-9A-Z]{16}\b/g, /\b[5-9][A-Z][0-9]{11}\b/g, /\b[A-Z]{2}[0-9]{9}[A-Z]{2}\b/g];

const MONTHS: [RegExp, number][] = [
  [/^jan/i, 1], [/^f[ée]v|^feb/i, 2], [/^mar/i, 3], [/^avr|^apr/i, 4], [/^mai|^may/i, 5], [/^juin|^jun/i, 6],
  [/^juil|^jul/i, 7], [/^ao[uû]|^aug/i, 8], [/^sep/i, 9], [/^oct/i, 10], [/^nov/i, 11], [/^d[ée]c/i, 12],
];
const monthOf = (word: string): number | null => MONTHS.find(([re]) => re.test(word))?.[1] ?? null;
const MONTH_WORD = '(janv(?:ier|\\.)?|f[ée]v(?:rier|\\.)?|mars|avr(?:il|\\.)?|mai|juin|juil(?:let|\\.)?|ao[uû]t|sept(?:embre|\\.)?|oct(?:obre|\\.)?|nov(?:embre|\\.)?|d[ée]c(?:embre|\\.)?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)';
// Words that announce a delivery date, then at most a few words before the date itself.
const DELIVERY = '(?:livraison|livr[ée]e?s?|arriv[\\wéè]+|remis|delivery|delivered|arriving|arrives?|expected|estimated)';
const GAP = '[^\\n.!?]{0,60}?';
const DATE_PATTERNS: RegExp[] = [
  new RegExp(`${DELIVERY}${GAP}\\b(\\d{1,2})(?:er|st|nd|rd|th)?\\s+${MONTH_WORD}\\b(?:\\s+(\\d{4}))?`, 'i'), // 12 décembre (2026)
  new RegExp(`${DELIVERY}${GAP}\\b${MONTH_WORD}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?`, 'i'), // December 12(, 2026)
  new RegExp(`${DELIVERY}${GAP}\\b(\\d{1,2})[/.](\\d{1,2})(?:[/.](\\d{4}|\\d{2}))?\\b`, 'i'), // 12/12(/2026), day first
];
const TODAY = new RegExp(`${DELIVERY}${GAP}\\b(aujourd[’']hui|today|ce jour)\\b|\\b(aujourd[’']hui|today)\\b${GAP}${DELIVERY}`, 'i');
const TOMORROW = new RegExp(`${DELIVERY}${GAP}\\b(demain|tomorrow)\\b|\\b(demain|tomorrow)\\b${GAP}${DELIVERY}`, 'i');

const pad = (n: number) => String(n).padStart(2, '0');
const realDay = (y: number, m: number, d: number): string | null => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null;
};
const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The delivery day a mail announces, if it announces one. `sent` is the day the mail was sent, YYYY-MM-DD. */
export function expectedDateIn(text: string, sent: string): string | null {
  if (TODAY.test(text)) return sent;
  if (TOMORROW.test(text)) return addDays(sent, 1);
  const sentYear = Number(sent.slice(0, 4));
  const settle = (d: number, m: number | null, y: number | null): string | null => {
    if (!m) return null;
    // Without a year: the next time that day comes, counted from a month before the mail (a mail can announce a past delivery).
    const year = y ?? ([sentYear, sentYear + 1].find((c) => (realDay(c, m, d) ?? '') >= addDays(sent, -31)) ?? sentYear);
    const day = realDay(year < 100 ? 2000 + year : year, m, d);
    // A date far from the mail is something else (a birthday, an invoice): leave it.
    return day && day >= addDays(sent, -31) && day <= addDays(sent, 120) ? day : null;
  };
  const a = text.match(DATE_PATTERNS[0]);
  if (a) return settle(Number(a[1]), monthOf(a[2]), a[3] ? Number(a[3]) : null);
  const b = text.match(DATE_PATTERNS[1]);
  if (b) return settle(Number(b[2]), monthOf(b[1]), b[3] ? Number(b[3]) : null);
  const c = text.match(DATE_PATTERNS[2]);
  if (c) return settle(Number(c[1]), Number(c[2]) >= 1 && Number(c[2]) <= 12 ? Number(c[2]) : null, c[3] ? Number(c[3]) : null);
  return null;
}

const STATUS_WORDS: [Status, RegExp][] = [
  ['delivered', /(?:a|ont) (?:bien )?[ée]t[ée] (?:livr|distribu|d[ée]pos[ée]e?s? dans|remis(?:e|es)? (?:en main|au destinataire|(?:à|a) (?:son|votre) destinataire|contre signature))|(?:colis|commande) (?:est |a [ée]t[ée] )?livr[ée]|^\s*livr[ée] ?!|\bdelivered ?!|est arriv[ée]|(?:has|have|was|were) (?:been )?delivered|\bdelivered:|\blivr[ée]e? ?:/i],
  ['pickup', /disponible (?:en|dans|au|à|chez)|vous attend|pr[êe]te? (?:à|a) [êe]tre retir|(?:à|a) retirer|ready (?:for|to) (?:pick ?up|collect)|available for (?:pick ?up|collection)|awaiting collection|waiting for you/i],
  ['problem', /n[’']a pas pu [êe]tre (?:livr|remis|distribu)|[ée]chec de (?:la )?livraison|tentative de livraison|retourn[ée] (?:à|a) l[’']exp[ée]diteur|could not be delivered|delivery (?:attempt )?failed|unable to deliver|returned to (?:the )?sender/i],
  ['out_for_delivery', /en cours de livraison|en livraison|livr[ée]e?s? (?:aujourd[’']hui|ce jour)|arrive(?:ra)? aujourd[’']hui|pr[ée]vue? (?:pour )?aujourd[’']hui|(?:delivery|delivered) (?:is )?today|out for delivery|arriving today|delivered today|with (?:the|your) (?:courier|driver)/i],
  ['in_transit', /exp[ée]di[ée]|a [ée]t[ée] envoy|en route|en chemin|en cours d[’']acheminement|pris en charge|remis au transporteur|a quitt[ée]|\bshipped\b|on its way|on the way|dispatched|in transit|has left/i],
];
/** What a mail says about its parcel. The subject speaks louder than the body. */
export function statusIn(subject: string, body: string): Status | null {
  for (const text of [subject, body.slice(0, 1500)]) {
    for (const [status, re] of STATUS_WORDS) if (re.test(text)) return status;
  }
  return null;
}

/** The shop behind a mail: the sender's display name, unless the sender is a carrier. */
export function merchantOf(from: Mail['from']): string | null {
  const name = from.name.replace(/["<>]/g, '').replace(/\s+/g, ' ').trim();
  const domain = from.address.split('@')[1]?.toLowerCase() ?? '';
  if (CARRIERS.some((c) => c.key !== 'amazon' && (c.mention.test(name) || c.mention.test(domain.split('.').slice(-2, -1)[0] ?? '')))) return null;
  // "Amazon.fr", "Commandes Fnac", "noreply": keep a name a person would recognise.
  const clean = name
    .replace(/^l[’'][ée]quipe\s+/i, '')
    .replace(/\b(?:no-?reply|ne[- ]pas[- ]r[ée]pondre|service client|customer service|notifications?|commandes?|orders?|info|contact|team|[ée]quipe|support)\b/gi, '')
    .replace(/\.(?:fr|com|net|org|eu|de|be|co\.uk)\b/gi, '')
    .replace(/^[\s\-–|:]+|[\s\-–|:]+$/g, '')
    .trim();
  if (clean.length >= 2) return clean.slice(0, 60);
  const site = domain.split('.').slice(-2, -1)[0] ?? '';
  return site.length >= 2 && !/^(gmail|outlook|hotmail|yahoo|orange|free|icloud|proton|protonmail|laposte|sfr|wanadoo)$/.test(site) ? site[0].toUpperCase() + site.slice(1) : null;
}

export const MAX_PER_MAIL = 5;

/**
 * The parcels a mail talks about. Empty for a mail that is not about a shipment.
 * `moreLinks`: addresses the mail's own links lead to (see follow.ts).
 */
export function extractParcels(mail: Mail, timeZone = 'UTC', moreLinks: string[] = []): Found[] {
  const body = bodyOf(mail);
  const found = new Map<string, { carrier: string; url: string | null }>();
  for (const link of [...linksOf(mail), ...moreLinks]) {
    const hit = fromLink(link);
    if (hit && !found.has(hit.number)) found.set(hit.number, { carrier: hit.carrier, url: hit.url });
  }
  const context = `${mail.from.name} ${mail.from.address} ${mail.subject}\n${body}`;
  const add = (raw: string) => {
    const number = normalizeNumber(raw);
    if (!number || found.has(number)) return;
    const carrier = guessCarrier(number, context);
    found.set(number, { carrier, url: pageOf(carrier, number) });
  };
  for (const text of [mail.subject, body]) {
    for (const m of text.matchAll(LABELLED)) {
      // The capture is greedy: keep the first run that is a plausible number ("6A123 4567 8901 Livraison" → stop at the word).
      const token = m[1].split(/\s{2,}|\n/)[0].replace(/\s+[A-Za-z]+\b.*$/, '');
      add(token);
    }
  }
  if (looksLikeShipping(mail)) for (const re of BARE) for (const m of `${mail.subject}\n${body}`.matchAll(re)) add(m[0]);
  if (!found.size) return [];
  const status = statusIn(mail.subject, body);
  const expectedDate = status === 'delivered' ? null : expectedDateIn(`${mail.subject}\n${body}`, dayIn(mail.date, timeZone));
  const merchant = merchantOf(mail.from);
  return [...found].slice(0, MAX_PER_MAIL).map(([number, f]) => ({ number, carrier: f.carrier, url: f.url, merchant: f.carrier === 'amazon' ? 'Amazon' : merchant, status, expectedDate }));
}
