// What the server writes for people: error messages (in the language the client asks for, Accept-Language)
// and notifications (in the language set for the server).
import type { Context } from 'hono';
import type { Lang, Status } from './types.ts';

const fr = {
  crossSite: 'Cette demande vient d’un autre site.',
  notFound: 'Introuvable.',
  parcelGone: 'Ce colis n’existe plus.',
  numberInvalid: 'Ce numéro de suivi n’est pas valide : 8 caractères au moins, des lettres et des chiffres.',
  needNumber: 'Donne un numéro de suivi ou un lien de suivi.',
  urlInvalid: 'Ce lien n’est pas valide : il doit commencer par https://.',
  carrierUnknown: 'Ce transporteur n’est pas connu.',
  dateInvalid: 'Cette date n’est pas valide.',
  statusInvalid: 'Cet état n’existe pas.',
  taken: (name: string) => `Ce numéro est déjà suivi (${name}).`,
  notifyOff: 'Aucun canal de notification n’est configuré.',
  notifyFailed: (detail: string) => `La notification n’est pas partie : ${detail}`,
  status: { pending: 'En attente', info_received: 'Annoncé', in_transit: 'En route', out_for_delivery: 'En cours de livraison', pickup: 'À retirer', problem: 'Problème', delivered: 'Livré', returned: 'Retourné' } as Record<Status, string>,
  event: { added: 'Colis ajouté', markedDelivered: 'Marqué comme livré', mail: (subject: string) => `Mail : ${subject}` },
  notify: {
    new: 'Nouveau colis suivi',
    expected: (when: string) => `Livraison prévue ${when}`,
    today: 'aujourd’hui', tomorrow: 'demain', on: (date: string) => `le ${date}`,
    pickupAt: (place: string) => `À retirer : ${place}`,
    code: (code: string) => `Code à donner : ${code}`,
    slot: (window: string) => `Livraison entre ${window.replace(' – ', ' et ')}`,
    slotTitle: 'Créneau de livraison',
    testTitle: 'Parcelrr',
    testBody: 'Les notifications fonctionnent.',
  },
  locale: 'fr-FR',
};
export type Messages = typeof fr;

const en: Messages = {
  crossSite: 'This request comes from another site.',
  notFound: 'Not found.',
  parcelGone: 'This parcel no longer exists.',
  numberInvalid: 'This tracking number is not valid: at least 8 characters, letters and digits.',
  needNumber: 'Give a tracking number or a tracking link.',
  urlInvalid: 'This link is not valid: it must start with https://.',
  carrierUnknown: 'This carrier is not known.',
  dateInvalid: 'This date is not valid.',
  statusInvalid: 'This status does not exist.',
  taken: (name) => `This number is already tracked (${name}).`,
  notifyOff: 'No notification channel is set up.',
  notifyFailed: (detail) => `The notification was not sent: ${detail}`,
  status: { pending: 'Waiting', info_received: 'Announced', in_transit: 'On the way', out_for_delivery: 'Out for delivery', pickup: 'Ready to collect', problem: 'Problem', delivered: 'Delivered', returned: 'Returned' },
  event: { added: 'Parcel added', markedDelivered: 'Marked as delivered', mail: (subject) => `Mail: ${subject}` },
  notify: {
    new: 'New parcel tracked',
    expected: (when) => `Delivery expected ${when}`,
    today: 'today', tomorrow: 'tomorrow', on: (date) => `on ${date}`,
    pickupAt: (place) => `Collect at: ${place}`,
    code: (code) => `Code to give: ${code}`,
    slot: (window) => `Delivery between ${window.replace(' – ', ' and ')}`,
    slotTitle: 'Delivery window',
    testTitle: 'Parcelrr',
    testBody: 'Notifications are working.',
  },
  locale: 'en-GB',
};

export const MESSAGES: Record<Lang, Messages> = { fr, en };
export const langOf = (c: Context): Lang => (/^\s*fr\b/i.test(c.req.header('accept-language') ?? '') ? 'fr' : 'en');
export const messagesFor = (c: Context): Messages => MESSAGES[langOf(c)];
