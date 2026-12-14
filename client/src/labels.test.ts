import { expect, test } from 'vitest';
import { agoLabel, dayLabel, groupParcels, tileOf } from './labels.ts';
import type { Parcel } from './types.ts';

const TODAY = '2026-12-10';
let id = 0;
const parcel = (p: Partial<Parcel>): Parcel => ({
  id: ++id, number: `N${id}`, carrier: 'other', title: null, merchant: null, url: null, status: 'in_transit', expectedDate: null, deliveredDate: null, slot: null, code: null,
  lastEvent: null, lastEventAt: null, pickupPoint: null, source: 'mail', archived: false, live: false, checkError: null, checkedAt: null, createdAt: id, updatedAt: id, ...p,
});

test('each parcel lands in one group', () => {
  const g = groupParcels([
    parcel({ title: 'later', expectedDate: '2026-12-14' }),
    parcel({ title: 'out', status: 'out_for_delivery' }),
    parcel({ title: 'due', expectedDate: TODAY }),
    parcel({ title: 'relay', status: 'pickup', expectedDate: TODAY }),
    parcel({ title: 'stuck', status: 'problem' }),
    parcel({ title: 'sooner', expectedDate: '2026-12-11' }),
    parcel({ title: 'done', status: 'delivered', deliveredDate: '2026-12-09' }),
    parcel({ title: 'old', status: 'delivered', archived: true }),
    parcel({ title: 'unknown' }),
  ], TODAY);
  const names = (list: Parcel[]) => list.map((p) => p.title);
  expect(names(g.today).sort()).toEqual(['due', 'out']);
  expect(names(g.pickup)).toEqual(['relay']);
  expect(names(g.onTheWay)).toEqual(['stuck', 'sooner', 'later', 'unknown']);
  expect(names(g.delivered)).toEqual(['done']);
  expect(names(g.archived)).toEqual(['old']);
});

test('dates are worded the way people say them', () => {
  const w = { today: 'today', tomorrow: 'tomorrow', yesterday: 'yesterday' };
  expect(dayLabel(TODAY, TODAY, 'en-GB', w)).toBe('today');
  expect(dayLabel('2026-12-11', TODAY, 'en-GB', w)).toBe('tomorrow');
  expect(dayLabel('2026-12-09', TODAY, 'en-GB', w)).toBe('yesterday');
  expect(dayLabel('2026-12-14', TODAY, 'en-GB', w)).toBe('Mon 14 Dec');
  expect(dayLabel('2027-01-03', TODAY, 'en-GB', w)).toBe('Sun, 3 Jan 2027');
  expect(tileOf('2026-12-14', 'en-GB')).toEqual({ day: '14', month: 'Dec' });
  expect(tileOf('2026-12-14', 'fr-FR')).toEqual({ day: '14', month: 'déc' });
  const ago = { now: 'now', minutes: (n: number) => `${n}m`, hours: (n: number) => `${n}h`, days: (n: number) => `${n}d` };
  expect([agoLabel(1000, 1000, ago), agoLabel(0, 5 * 60_000, ago), agoLabel(0, 3 * 3_600_000, ago), agoLabel(0, 72 * 3_600_000, ago)]).toEqual(['now', '5m', '3h', '3d']);
});
