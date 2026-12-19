// Rules first. The LLM (see llm.ts) is asked only about a mail the rules cannot settle on their own, and each
// call says why. LLM_WHEN=always brings back the former behaviour: every mail that looks like a shipment is sent.
import { CARRIERS, OTHER } from './carriers/index.ts';
import { looksLikeShipping, statusIn, bodyOf, trackingAnchors, type Found, type Mail } from './extract.ts';

export type LlmWhen = 'needed' | 'always';
export const llmWhenOf = (raw: string | undefined): LlmWhen => (raw?.trim().toLowerCase() === 'always' ? 'always' : 'needed');

/** Why a mail goes to the LLM; null when the rules are enough. */
export type Reason = 'asked for every mail' | 'no tracking number found' | 'carrier not recognised' | 'no status found' | 'shop not named';

// A subject that announces a parcel on the move, as opposed to an order just placed, an invoice or an advertisement.
const ANNOUNCES = /\bcolis\b|\bparcel|\bpackage|exp[ée]di(?!teur)|\bshipped\b|\bshipment\b|dispatched|tracking|point relais|\blivr[ée]e?s?\b|en (?:cours de )?livraison|\bdelivered\b|out for delivery|on (?:its|the) way|en route|en chemin|suivi de (?:votre |ta |ma )?(?:commande|livraison)|(?:pr[êe]te?|disponible) (?:à|a|en|pour) (?:[êe]tre )?retir|ready (?:for|to) (?:pick ?up|collect)/i;
// A receipt, an invoice, an account notice: not news of a parcel, whatever the small print says.
const NOT_NEWS = /\bre[çc]u\b|\bfacture|\binvoice|\breceipt|\bpaiement|\bpayment|\bcompte\b|\baccount\b|mot de passe|password|\bavis\b|\breview|\brelev[ée]|\bstatement/i;
const fromCarrier = (from: Mail['from']): boolean => {
  const site = from.address.split('@')[1]?.toLowerCase().split('.').slice(-2, -1)[0] ?? '';
  return CARRIERS.some((c) => c.mention.test(from.name) || c.mention.test(site));
};

/**
 * A mail with no number the rules could read, which nevertheless tells of a parcel on the move: a carrier wrote it,
 * its subject announces a shipment, or it carries a "track my parcel" link and says where the parcel is.
 */
export function announcesShipment(mail: Mail): boolean {
  if (!looksLikeShipping(mail) || NOT_NEWS.test(mail.subject)) return false;
  if (ANNOUNCES.test(mail.subject)) return true;
  // A carrier also writes about accounts and invoices, a shop links to "track my order" from its newsletters:
  // either must also say where a parcel is.
  return (fromCarrier(mail.from) || trackingAnchors(mail).length > 0) && statusIn(mail.subject, bodyOf(mail)) !== null;
}

/**
 * Whether the LLM must read this mail. `found` is what the rules read; `known` tells whether a number is already
 * a parcel of the list (a follow-up mail has nothing to learn about the shop); `live` whether the carrier itself
 * is asked about a parcel (see carriers).
 */
export function llmNeeded(mail: Mail, found: Found[], known: (number: string) => boolean, when: LlmWhen = 'needed', live: (f: Found) => boolean = () => false): Reason | null {
  if (when === 'always') return found.length || looksLikeShipping(mail) ? 'asked for every mail' : null;
  if (!found.length) return announcesShipment(mail) ? 'no tracking number found' : null;
  if (found.some((f) => f.carrier === OTHER)) return 'carrier not recognised';
  // A carrier that answers for this parcel says where it is better than any mail.
  if (found.some((f) => !f.status && !live(f))) return 'no status found';
  if (found.some((f) => !f.merchant && !known(f.number))) return 'shop not named';
  return null;
}
