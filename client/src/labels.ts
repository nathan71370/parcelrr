// How parcels are grouped on screen and how their dates are worded. Pure functions: the words come in as arguments.
import { arrivesToday, isFinal, type Parcel } from './types.ts';

export type Groups = { today: Parcel[]; pickup: Parcel[]; onTheWay: Parcel[]; delivered: Parcel[]; archived: Parcel[] };

const byExpected = (a: Parcel, b: Parcel) => (a.expectedDate ?? '9999').localeCompare(b.expectedDate ?? '9999') || (b.lastEventAt ?? b.createdAt) - (a.lastEventAt ?? a.createdAt);
const byRecent = (a: Parcel, b: Parcel) => (b.deliveredDate ?? '').localeCompare(a.deliveredDate ?? '') || b.updatedAt - a.updatedAt;

/** Each parcel in one group. Within "on the way", problems come first, then the nearest delivery. */
export function groupParcels(parcels: Parcel[], today: string): Groups {
  const g: Groups = { today: [], pickup: [], onTheWay: [], delivered: [], archived: [] };
  for (const p of parcels) {
    if (p.archived) g.archived.push(p);
    else if (isFinal(p.status)) g.delivered.push(p);
    else if (p.status === 'pickup') g.pickup.push(p);
    else if (arrivesToday(p, today)) g.today.push(p);
    else g.onTheWay.push(p);
  }
  g.today.sort(byExpected);
  g.onTheWay.sort((a, b) => Number(b.status === 'problem') - Number(a.status === 'problem') || byExpected(a, b));
  g.delivered.sort(byRecent);
  g.archived.sort(byRecent);
  return g;
}

const DAY = 86_400_000;
const noon = (day: string) => Date.parse(`${day}T12:00:00Z`);
/** Whole days from `today` to `day` (negative in the past). */
export const daysBetween = (today: string, day: string): number => Math.round((noon(day) - noon(today)) / DAY);

export type WhenWords = { today: string; tomorrow: string; yesterday: string };
/** "today", "tomorrow", "yesterday", else "Sat 12 Dec" (with the year when it is not this one). */
export function dayLabel(day: string, today: string, locale: string, w: WhenWords): string {
  const d = daysBetween(today, day);
  if (d === 0) return w.today;
  if (d === 1) return w.tomorrow;
  if (d === -1) return w.yesterday;
  const sameYear = day.slice(0, 4) === today.slice(0, 4);
  return new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }), timeZone: 'UTC' }).format(noon(day));
}

/** The two lines of a date tile: "12" over "Dec". */
export function tileOf(day: string, locale: string): { day: string; month: string } {
  const [d, m] = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }).formatToParts(noon(day)).reduce<[string, string]>((acc, p) => (p.type === 'day' ? [p.value, acc[1]] : p.type === 'month' ? [acc[0], p.value.replace('.', '')] : acc), ['', '']);
  return { day: d, month: m };
}

/** "10:40 – 12:25": the delivery window, in the reader's own time zone. Only while the parcel is on the driver's round. */
export function slotLabel(p: Pick<Parcel, 'slot' | 'status'>, locale: string, timeZone?: string): string | null {
  if (!p.slot || p.status !== 'out_for_delivery') return null;
  const clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
  return `${clock.format(p.slot.from)} – ${clock.format(p.slot.to)}`;
}

export type AgoWords = { now: string; minutes(n: number): string; hours(n: number): string; days(n: number): string };
export function agoLabel(at: number, now: number, w: AgoWords): string {
  const min = Math.max(0, Math.round((now - at) / 60_000));
  if (min < 1) return w.now;
  if (min < 60) return w.minutes(min);
  if (min < 60 * 36) return w.hours(Math.round(min / 60));
  return w.days(Math.round(min / 1440));
}
