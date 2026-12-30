// Reads a mail and finds the parcels it talks about: tracking links first (the surest), then tracking
// numbers written in the text. Pure functions, no network: an optional LLM can complete them (see llm.ts).
import { glsRefIn } from './carriers/gls.ts';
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
  /** what the mail gives to ask the carrier about this parcel, when its tracker needs more than the number */
  ref?: string | null;
  number: string;
  /** other numbers the mail gives for the same parcel (a second order sent in the same package) */
  also?: string[];
  carrier: string;
  url: string | null;
  merchant: string | null;
  /** what the mail says about the parcel; null when it says nothing clear */
  status: Status | null;
  /** YYYY-MM-DD */
  expectedDate: string | null;
  /** the code to give the courier or to type at the locker */
  code: string | null;
  /** where to collect it, when the mail says so */
  pickupPoint: string | null;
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
const LABELLED = /(?:num[ée]ro\s+(?:de\s+|du\s+)?(?:suivi|colis|d[’']exp[ée]dition|tracking|bordereau)|n[°ºo]\.?\s*(?:de\s+|du\s+)?(?:suivi|colis|tracking|bordereau)|(?:suivi|colis|exp[ée]dition|bordereau)(?:\s+[\w.\-]{2,30}){0,2}\s+n[°ºo]\.?|waybill\s+(?:number|no\.?)|tracking\s+(?:number|no\.?|id|code|#)|tracking\s*:|parcel\s+(?:number|no\.?|id)|shipment\s+(?:number|id)|consignment\s+(?:number|no\.?))\s*(?:est|is|:|#|-|–)?\s*:?\s*\n?\s*([A-Z0-9][A-Z0-9 .\-]{6,38}[A-Z0-9])/gi;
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
  ['pickup', /pr[êe]te?s? pour (?:le |un )?retrait|disponible (?:en|dans|au|à|chez)|(?<!\bde (?:votre|vos|la|ma|mon) )(?:colis|commande)[^\n.!?]{0,40} est disponible|vous attend(?:ent)?\b|pr[êe]te? (?:à|a) [êe]tre retir|(?:à|a) retirer|ready (?:for|to) (?:pick ?up|collect)|available for (?:pick ?up|collection)|awaiting collection|waiting for you/i],
  ['problem', /n[’']a pas pu [êe]tre (?:livr|remis|distribu)|[ée]chec de (?:la )?livraison|tentative de livraison|retourn[ée] (?:à|a) l[’']exp[ée]diteur|could not be delivered|delivery (?:attempt )?failed|unable to deliver|returned to (?:the )?sender/i],
  ['out_for_delivery', /en cours de livraison|en livraison|livr[ée]e?s? (?:aujourd[’']hui|ce jour)|arrive(?:ra)? aujourd[’']hui|pr[ée]vue? (?:pour )?aujourd[’']hui|(?:delivery|delivered) (?:is )?today|out for delivery|arriving today|delivered today|with (?:the|your) (?:courier|driver)/i],
  ['in_transit', /exp[ée]di[ée]|a [ée]t[ée] envoy|en route|en chemin|en cours d[’']acheminement|\ben transit\b|pris en charge|remis au transporteur|a quitt[ée]|\bshipped\b|on its way|on the way|dispatched|in transit|has left/i],
];
/**
 * The status to keep between the mail's description block and its words. The block is the surer of the two, but it
 * has no value for "out for delivery": a carrier writes "in transit" there until the parcel is delivered.
 */
const statusOf = (described: Status | null, words: Status | null): Status | null => (described === 'in_transit' && words === 'out_for_delivery' ? words : described ?? words);
// Shops draw the life of an order as a row of steps ("Commandé · Expédié · En cours de livraison · Livré") in
// every mail, whatever step the order is at: three such labels in a row are a drawing, not news.
const STEP = /^(?:command[ée]e?|commande (?:pass[ée]e|confirm[ée]e|re[çc]ue)|confirm[ée]e?|(?:en )?pr[ée]paration|pr[ée]par[ée]e?|exp[ée]di[ée]e?|en route|en transit|en (?:cours de )?livraison|livr[ée]e?|ordered|order (?:placed|confirmed|received)|confirmed|processing|shipped|dispatched|in transit|on (?:its|the) way|out for delivery|delivered)$/i;
export function withoutSteps(body: string): string {
  const lines = body.split('\n');
  const drop = new Set<number>();
  let run: number[] = [];
  const close = () => { if (run.length >= 3) for (const i of run) drop.add(i); run = []; };
  lines.forEach((line, i) => {
    const t = line.trim();
    if (!t) return;
    if (STEP.test(t)) run.push(i); else close();
  });
  close();
  return drop.size ? lines.filter((_, i) => !drop.has(i)).join('\n') : body;
}
/** What a mail says about its parcel. The subject speaks louder than the body. */
export function statusIn(subject: string, body: string): Status | null {
  // "Commandé : « … »" (Amazon): an order just placed, whatever its small print says about shipping.
  if (/^\s*(?:command[ée]e?|ordered)\s*:/i.test(subject)) return 'info_received';
  for (const text of [subject, withoutSteps(body).slice(0, 1500)]) {
    for (const [status, re] of STATUS_WORDS) if (re.test(text)) return status;
  }
  return null;
}

// "Code de retrait 441362", "votre code de livraison : 4821", "PIN code 1234"… The value has at least three digits.
const CODE_VALUE = '((?=[A-Z0-9]*\\d[A-Z0-9]*\\d[A-Z0-9]*\\d)[A-Z0-9]{4,10})\\b';
const CODE_LABELLED = new RegExp(`(?:code\\s+(?:de\\s+|du\\s+)?(?:retrait|livraison|s[ée]curit[ée]|confidentiel|secret|r[ée]ception|remise|collecte|v[ée]rification|pin)|(?:pick-?up|collection|delivery|security|verification|locker|pin)\\s+code|one[- ]time\\s+(?:code|password|passcode)|\\botp|\\bpin)\\s*(?:est|is|:|-|–)?\\s*:?\\s*\\n?\\s*${CODE_VALUE}`, 'i');
// A bare "CODE : 323128", trusted only in a mail that speaks of handing a code to someone or of a locker.
const CODE_BARE = new RegExp(`(?:^|\\s)code\\s*:\\s*\\n?\\s*${CODE_VALUE}`, 'i');
const CODE_CONTEXT = /code[^\n.]{0,80}(?:livreur|facteur|retrait|consigne|courier|driver|locker|pick-?up)|(?:livreur|facteur|consigne|courier|driver|locker)[^\n.]{0,80}code/i;
/** The code a mail gives to receive the parcel (to tell the courier, to open a locker), if it gives one. */
export function codeIn(body: string): string | null {
  const m = body.match(CODE_LABELLED) ?? (CODE_CONTEXT.test(body) ? body.match(CODE_BARE) : null);
  return m ? m[1].toUpperCase() : null;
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

// A carrier's mail names the shop in passing: "Votre colis Maboutique est en transit", "expédié par MABOUTIQUE",
// "de la part de Maboutique", "from MABOUTIQUE has been delivered". The name starts with a capital or a digit.
const SHOP = "([A-Z0-9][\\p{L}0-9.&'’\\-]*(?: [\\p{L}0-9.&'’\\-]+){0,3}?)";
const SHOP_PATTERNS: RegExp[] = [
  new RegExp(`[Vv]otre (?:colis|commande|envoi)\\s+${SHOP}\\s+(?:est|a [ée]t[ée]|sera|arrive)(?!\\p{L})`, 'u'),
  new RegExp(`[Ee]xp[ée]di[ée]e?s?\\s+par\\s+${SHOP}(?=\\s*(?:[.,;:!\\n]|$|\\s(?:est|a [ée]t[ée]|sera|le|du)(?!\\p{L})))`, 'u'),
  new RegExp(`[Dd]e la part de\\s+${SHOP}(?=\\s*(?:[.,;:!\\n]|$|\\s(?:est|a [ée]t[ée]|sera|le|du)(?!\\p{L})))`, 'u'),
  new RegExp(`\\bfrom\\s+${SHOP}\\s+(?:has|is|was|will)\\b`, 'u'),
  /\bde\s+([A-Z][A-Z0-9.&'’\-]+(?: [A-Z0-9.&'’\-]+){0,3})\s+a [ée]t[ée] (?:livr|exp[ée]di|pris|remis)/u,
];
const NOT_A_SHOP = /^(?:n[°ºo]|num[ée]ro|suivi|colis|commande|envoi|votre|notre|la|le|les|un|une|il|elle|qui|est|bien|tracking|order|parcel|your|our|the)\b/i;
/** The shop a carrier's mail names, if it names one. */
export function shopIn(text: string): string | null {
  for (const re of SHOP_PATTERNS) {
    const name = text.match(re)?.[1]?.trim().replace(/[.&'’\-]+$/, '');
    // A run of digits is a parcel number, not a name.
    if (name && name.length >= 2 && !NOT_A_SHOP.test(name) && (name.match(/\d/g)?.length ?? 0) < 5) return name.slice(0, 60);
  }
  return null;
}

// Carriers and shops describe the parcel for mail apps in a schema.org block (ParcelDelivery): the surest source.
type Described = { number: string; url: string | null; carrier: string; merchant: string | null; status: Status | null; expectedDate: string | null; pickupPoint: string | null };
const ORDER_STATUS: Record<string, Status> = { orderintransit: 'in_transit', orderpickupavailable: 'pickup', orderdelivered: 'delivered', orderproblem: 'problem', orderreturned: 'returned', orderprocessing: 'info_received' };
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
export function describedIn(html: string, timeZone = 'UTC'): Described[] {
  const out: Described[] = [];
  const visit = (node: unknown, depth = 0): void => {
    if (!node || typeof node !== 'object' || depth > 4) return;
    if (Array.isArray(node)) return node.slice(0, 20).forEach((n) => visit(n, depth + 1));
    const o = node as Record<string, unknown>;
    if (o['@graph']) visit(o['@graph'], depth + 1);
    if (str(o['@type']) !== 'ParcelDelivery') return;
    const number = normalizeNumber(str(o.trackingNumber));
    if (!number) return;
    const order = obj(o.partOfOrder);
    const status = ORDER_STATUS[(str(order.orderStatus) || str(o.orderStatus)).split('/').pop()!.toLowerCase()] ?? null;
    const place = obj(o.deliveryAddress);
    const pickupPoint = status === 'pickup' ? [str(place.name), str(place.streetAddress), [str(place.postalCode), str(place.addressLocality)].filter(Boolean).join(' ')].filter(Boolean).join(', ') : '';
    const arrival = Date.parse(str(o.expectedArrivalUntil) || str(o.expectedArrivalFrom));
    // Some carriers write the link as they would in a web page ("&amp;", "&#x3D;").
    const url = decodeEntities(str(o.trackingUrl));
    out.push({
      number, url: /^https:\/\/\S+$/i.test(url) ? url : null, carrier: str(obj(o.carrier).name),
      merchant: str(obj(order.merchant).name) || str(obj(o.originAddress).name) || null,
      status, expectedDate: status === 'in_transit' && Number.isFinite(arrival) ? dayIn(arrival, timeZone) : null, pickupPoint: pickupPoint.slice(0, 200) || null,
    });
  };
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { visit(JSON.parse(m[1])); } catch { /* not valid JSON: the rest of the mail is still read */ }
  }
  return out;
}

/** "MOTOBLOUZ" → "Motoblouz": a name shouted in capitals is written as a name. */
const merchantNamed = (name: string | null | undefined): string | null =>
  !name ? null : (/[a-z]/.test(name) ? name : name.toLowerCase().replace(/(^|[\s-])\p{L}/gu, (c) => c.toUpperCase())).slice(0, 60);

// The proof one gets for a parcel one has just sent: "votre colis déposé a été pris en charge", "preuve de dépôt".
const DROPPED_OFF = /preuve de d[ée]p[ôo]t|colis[^\n.!?]{0,40} d[ée]pos[ée] a (?:bien )?[ée]t[ée] pris en charge|(?:avez|as) (?:bien )?d[ée]pos[ée] (?:votre|ton|un|le) colis|proof of (?:deposit|drop-?off|postage)|(?:you(?: have|['’]ve)?|was) dropped off/i;

export const MAX_PER_MAIL = 5;

/**
 * The parcels a mail talks about. Empty for a mail that is not about a shipment.
 * `moreLinks`: addresses the mail's own links lead to (see follow.ts).
 */
export function extractParcels(mail: Mail, timeZone = 'UTC', moreLinks: string[] = []): Found[] {
  const body = bodyOf(mail);
  const found = new Map<string, { carrier: string; url: string | null }>();
  const context = `${mail.from.name} ${mail.from.address} ${mail.subject}\n${body}`;
  const described = new Map<string, Described>();
  for (const d of describedIn(mail.html, timeZone)) {
    if (described.has(d.number)) continue;
    described.set(d.number, d);
    const hit = d.url ? fromLink(d.url) : null;
    const carrier = hit?.number === d.number ? hit.carrier : guessCarrier(d.number, `${d.carrier} ${context}`);
    found.set(d.number, { carrier, url: d.url ?? pageOf(carrier, d.number) });
  }
  for (const link of [...linksOf(mail), ...moreLinks]) {
    const hit = fromLink(link);
    if (hit && !found.has(hit.number)) found.set(hit.number, { carrier: hit.carrier, url: hit.url });
  }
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
  const words = statusIn(mail.subject, body);
  // A parcel one sends is on its way: nothing waits for its sender, whatever the carrier's block says of the
  // recipient's pickup point.
  const sent = DROPPED_OFF.test(`${mail.subject}\n${body.slice(0, 4000)}`);
  const status = sent && (!words || words === 'pickup') ? 'in_transit' : words;
  const expectedDate = status === 'delivered' ? null : expectedDateIn(`${mail.subject}\n${body}`, dayIn(mail.date, timeZone));
  // A shop names itself by its sender; a carrier's mail may name the shop in its words.
  const merchant = merchantOf(mail.from) ?? merchantNamed(shopIn(`${mail.subject}\n${withoutSteps(body).slice(0, 2000)}`));
  // A code belongs to one parcel: with several in the mail there is no telling which.
  const code = found.size === 1 && status !== 'delivered' && !sent ? codeIn(htmlToText(mail.html) || body) : null;
  // Amazon sends several orders in one package: its mail then tracks one order and names another ("N° de commande").
  // Only a mail about a package on its way says so; an order mail may list orders that travel apart.
  const one = found.size === 1 ? [...found][0] : null;
  const also = one && one[1].carrier === 'amazon' && status && status !== 'info_received'
    ? [...new Set([...body.matchAll(/\b[0-9]{3}-[0-9]{7}-[0-9]{7}\b/g)].map((m) => m[0]))].filter((n) => n !== one[0]).slice(0, 4) : [];
  return [...found].slice(0, MAX_PER_MAIL).map(([number, f]) => ({ number, ...(also.length ? { also } : {}), carrier: f.carrier, url: f.url, merchant: f.carrier === 'amazon' ? 'Amazon' : (merchantNamed(described.get(number)?.merchant) ?? merchant),
    status: sent ? status : statusOf(described.get(number)?.status ?? null, status),
    expectedDate: expectedDate ?? described.get(number)?.expectedDate ?? null,
    code, pickupPoint: sent ? null : (described.get(number)?.pickupPoint ?? null),
    // The key of the carrier's own page is only trusted when the mail is about one parcel.
    ref: f.carrier === 'gls' && found.size === 1 ? glsRefIn(linksOf(mail)) : null,
  }));
}
