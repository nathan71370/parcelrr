// The background work: asking the carriers about the parcels on their way, and tidying old ones away.
import type { Ctx } from './ctx.ts';
import { allParcels, checkParcel } from './parcels.ts';
import { isFinal } from './types.ts';

const DAY = 86_400_000;
/** A parcel nobody hears about any more is no longer asked about. */
export const STALE_DAYS = 45;

/** Asks the carriers about every parcel still on its way. Returns how many were asked. */
export async function checkAll(ctx: Ctx, pauseMs = 300): Promise<number> {
  const due = allParcels(ctx).filter((p) => p.live && !p.archived && !isFinal(p.status) && ctx.now() - p.updatedAt < STALE_DAYS * DAY);
  for (const [i, p] of due.entries()) {
    if (i && pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
    const after = await checkParcel(ctx, p);
    // A refused key or a spent quota will not get better within this round.
    if (after.checkError === 'invalid_key' || after.checkError === 'quota') break;
  }
  return due.length;
}

/** Archives parcels delivered (or returned) more than `keepDays` ago. */
export function archiveOld(ctx: Ctx, keepDays: number): number {
  const r = ctx.db.prepare("UPDATE parcels SET archived = 1 WHERE archived = 0 AND status IN ('delivered', 'returned') AND updated_at < ?").run(ctx.now() - keepDays * DAY);
  return Number(r.changes);
}
