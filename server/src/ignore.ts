// Mails to leave alone: MAIL_IGNORE_TEXT lists phrases (a name, a town, a postcode and town), and a mail that
// contains one is not turned into a parcel. This is for orders placed with your account for someone else, which
// are delivered elsewhere. The order and tracking numbers of such a mail are remembered (never its content), so
// the mails that follow about the same order are left alone too, even when they no longer give the address.
import type { Ctx } from './ctx.ts';
import { bodyOf, htmlToText, type Mail } from './extract.ts';

/** How long the numbers of an ignored mail are remembered. */
const KEEP_MS = 180 * 86_400_000;

/** Lower case, no accents, and every run of spaces, line breaks, hyphens or underscores as one space. */
export const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[\s\-‐-―_]+/g, ' ').trim();

/** The phrases of MAIL_IGNORE_TEXT, separated by `;` or line breaks. Phrases under 3 characters are dropped. */
export const ignorePhrases = (raw: string | undefined): string[] => [...new Set((raw ?? '').split(/[;\n]/).map(fold).filter((p) => p.length >= 3))];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when the subject or the body (text part and HTML read as text) holds one of the phrases, as whole words. */
export function matchesIgnore(mail: Pick<Mail, 'subject' | 'text' | 'html'>, phrases: string[]): boolean {
  if (!phrases.length) return false;
  const hay = fold(`${mail.subject}\n${mail.text}\n${mail.html ? htmlToText(mail.html) : ''}`);
  return phrases.some((p) => new RegExp(`(?<![a-z0-9])${escape(p)}(?![a-z0-9])`).test(hay));
}

const AMAZON_ORDER = /\b\d{3}-\d{7}-\d{7}\b/g;
const LABELLED_ORDER = /(?:commande|order|bestellung|pedido|ordine)\s*(?:n[°ºo]\.?|num[ée]ro|number|nr\.?|id)?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-]{5,24})(?![A-Z0-9])/gi;

/** The order numbers a mail gives ("Commande n° 12345678", "Order #AB-123456", an Amazon order number). */
export function orderRefsIn(mail: Pick<Mail, 'subject' | 'text' | 'html'>): string[] {
  const text = `${mail.subject}\n${bodyOf(mail)}`;
  const out = new Set<string>();
  for (const m of text.matchAll(AMAZON_ORDER)) out.add(m[0]);
  for (const m of text.matchAll(LABELLED_ORDER)) if (/\d{4}/.test(m[1].replace(/-/g, ''))) out.add(m[1].toUpperCase().replace(/-+$/, ''));
  return [...out].slice(0, 20);
}

export function rememberIgnored(ctx: Ctx, refs: string[]): void {
  const add = ctx.db.prepare('INSERT INTO ignored_refs (ref, at) VALUES (?, ?) ON CONFLICT(ref) DO UPDATE SET at = excluded.at');
  for (const ref of refs) if (ref) add.run(ref.toUpperCase(), ctx.now());
  ctx.db.prepare('DELETE FROM ignored_refs WHERE at < ?').run(ctx.now() - KEEP_MS);
}

export const isIgnored = (ctx: Ctx, refs: string[]): boolean => refs.some((ref) => !!ref && !!ctx.db.prepare('SELECT 1 FROM ignored_refs WHERE ref = ?').get(ref.toUpperCase()));
