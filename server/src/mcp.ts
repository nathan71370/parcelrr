// Parcelrr's MCP server: an assistant reads the parcels, says what arrives today, and adds or tidies parcels.
//
// No session: each HTTP request gets a new server and transport (the "stateless" mode of the Streamable HTTP
// transport, JSON answers), which works behind a proxy with no affinity and no shared memory.
import { timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { CARRIERS, carrierName, normalizeNumber, OTHER } from './carriers/index.ts';
import type { Ctx } from './ctx.ts';
import { addParcel, allParcels, checkParcel, eventsOf, nameOf, oneParcel, parcelByNumber, patchParcel } from './parcels.ts';
import { isFinal, todayOf, type Parcel } from './types.ts';

/** An error to show to the assistant as it is. */
class ToolError extends Error {}
type Result = { content: { type: 'text'; text: string }[]; isError?: boolean };

async function run(fn: () => unknown): Promise<Result> {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await fn()) }] };
  } catch (e) {
    if (e instanceof ToolError) return { content: [{ type: 'text', text: e.message }], isError: true };
    throw e;
  }
}

const STATUS_HELP = 'status is one of: pending (nothing known yet), info_received (announced by the sender), in_transit, out_for_delivery, pickup (waiting at a pickup point, a locker or a counter), problem, delivered, returned.';
const CARRIER_KEYS = [...CARRIERS.map((c) => c.key), OTHER];
const which = z.string().describe('The parcel: its numeric id from list_parcels, or its tracking number');

export function createMcpServer(ctx: Ctx, refresh?: () => Promise<unknown>): McpServer {
  const server = new McpServer({ name: 'parcelrr', version: '1.0.0' });

  /** A parcel as the assistant reads it. */
  const out = (p: Parcel) => ({
    id: p.id, name: nameOf(p), carrier: carrierName(p.carrier) || 'unknown', trackingNumber: p.number, status: p.status,
    expectedDate: p.expectedDate, deliveredDate: p.deliveredDate, lastEvent: p.lastEvent, lastEventAt: p.lastEventAt ? new Date(p.lastEventAt).toISOString() : null,
    pickupPoint: p.pickupPoint, deliveryCode: isFinal(p.status) ? null : p.code,
    // The time window the driver announces, on the day of delivery.
    deliveryWindow: p.slot && p.status === 'out_for_delivery' ? { from: new Date(p.slot.from).toISOString(), to: new Date(p.slot.to).toISOString() } : null, trackingUrl: p.url, archived: p.archived,
    // Without a carrier API for this parcel, its news only comes from the mails received about it.
    liveTracking: p.live,
  });
  const find = (ref: string): Parcel => {
    const number = normalizeNumber(ref);
    const p = (/^\d{1,7}$/.test(ref.trim()) ? oneParcel(ctx, Number(ref.trim())) : undefined) ?? (number ? parcelByNumber(ctx, number) : undefined);
    if (!p) throw new ToolError(`No parcel matches "${ref}". Call list_parcels to see the parcels.`);
    return p;
  };

  server.registerTool('parcels_today', {
    title: 'Parcels arriving today',
    description: `What matters today: "arriving" lists the parcels expected today (out for delivery, or announced for today), "pickup" the parcels waiting to be collected, "problems" the parcels with a delivery problem. Empty lists mean nothing is expected. ${STATUS_HELP}`,
    annotations: { readOnlyHint: true },
  }, () => run(() => {
    const t = todayOf(allParcels(ctx), ctx.today());
    return { today: t.today, arriving: t.arriving.map(out), pickup: t.pickup.map(out), problems: t.problems.map(out) };
  }));

  server.registerTool('list_parcels', {
    title: 'List parcels',
    description: `The parcels being tracked. By default only those still on their way; scope "delivered" lists the parcels delivered or returned (most recent first), scope "all" lists everything, archived ones included. expectedDate and deliveredDate are YYYY-MM-DD. ${STATUS_HELP}`,
    inputSchema: { scope: z.enum(['active', 'delivered', 'all']).optional().describe('"active" by default') },
    annotations: { readOnlyHint: true },
  }, ({ scope }) => run(() => {
    const all = allParcels(ctx);
    const parcels = scope === 'all' ? all : scope === 'delivered' ? all.filter((p) => isFinal(p.status)) : all.filter((p) => !p.archived && !isFinal(p.status));
    return { today: ctx.today(), parcels: parcels.map(out) };
  }));

  server.registerTool('get_parcel', {
    title: 'Get a parcel',
    description: 'One parcel with its full history, most recent event first. An event comes from the carrier ("carrier"), from a mail received about the parcel ("mail") or from the owner ("user").',
    inputSchema: { parcel: which },
    annotations: { readOnlyHint: true },
  }, ({ parcel }) => run(() => {
    const p = find(parcel);
    return { ...out(p), events: eventsOf(ctx, p.id).map((e) => ({ at: new Date(e.at).toISOString(), status: e.status, text: e.text, source: e.source })) };
  }));

  server.registerTool('add_parcel', {
    title: 'Track a parcel',
    description: 'Starts tracking a parcel from its tracking number (or its tracking link). The carrier is guessed from the number or the link when it is not given. Parcels found in the owner\'s mail are added automatically: only use this for a parcel that is not in the list. Returns the parcel, with its first status when the carrier answers.',
    inputSchema: {
      tracking_number: z.string().optional().describe('The tracking number, as written by the carrier'),
      tracking_url: z.string().optional().describe('The tracking page (https://…), when known; enough on its own for a known carrier'),
      carrier: z.enum(CARRIER_KEYS as [string, ...string[]]).optional().describe('The carrier, when known'),
      name: z.string().optional().describe('What is in the parcel or who sends it, in a few words (80 characters at most)'),
      expected_date: z.string().optional().describe('Announced delivery day, YYYY-MM-DD'),
    },
  }, ({ tracking_number, tracking_url, carrier, name, expected_date }) => run(async () => {
    const r = await addParcel(ctx, { number: tracking_number, url: tracking_url, carrier, title: name, expectedDate: expected_date }, 'assistant');
    if (typeof r === 'string') throw new ToolError(r);
    return out(r);
  }));

  server.registerTool('update_parcel', {
    title: 'Update a parcel',
    description: 'Renames a parcel, corrects its carrier or its announced delivery day, marks it as delivered (when the owner says it arrived), or archives it (hides it from the list; archived false brings it back). Only the fields given change.',
    inputSchema: {
      parcel: which,
      name: z.string().optional().describe('New name; an empty string goes back to the name read in the mail'),
      carrier: z.enum(CARRIER_KEYS as [string, ...string[]]).optional(),
      expected_date: z.string().optional().describe('YYYY-MM-DD; an empty string clears it'),
      delivered: z.boolean().optional().describe('true marks the parcel as delivered today'),
      archived: z.boolean().optional(),
    },
  }, ({ parcel, name, carrier, expected_date, delivered, archived }) => run(async () => {
    const p = find(parcel);
    const r = await patchParcel(ctx, p, {
      ...(name !== undefined ? { title: name } : {}), ...(carrier !== undefined ? { carrier } : {}), ...(expected_date !== undefined ? { expectedDate: expected_date || null } : {}),
      ...(delivered ? { delivered: true } : {}), ...(archived !== undefined ? { archived } : {}),
    });
    if (typeof r === 'string') throw new ToolError(r);
    return out(r);
  }));

  server.registerTool('remove_parcel', {
    title: 'Remove a parcel',
    description: 'Deletes a parcel and its history for good. To simply hide a parcel that has arrived, archive it with update_parcel instead. If a later mail mentions the same tracking number, the parcel comes back.',
    inputSchema: { parcel: which },
    annotations: { destructiveHint: true },
  }, ({ parcel }) => run(() => {
    const p = find(parcel);
    ctx.db.prepare('DELETE FROM parcels WHERE id = ?').run(p.id);
    return { removed: out(p) };
  }));

  server.registerTool('refresh', {
    title: 'Check for news now',
    description: 'Reads the new mails and asks the carriers about the parcels on their way, right now instead of waiting for the next automatic round (every few minutes). With `parcel`, only asks the carrier about that one. Returns the parcels still on their way.',
    inputSchema: { parcel: which.optional() },
  }, ({ parcel }) => run(async () => {
    if (parcel !== undefined) return out(await checkParcel(ctx, find(parcel)));
    await refresh?.();
    return { today: ctx.today(), parcels: allParcels(ctx).filter((p) => !p.archived && !isFinal(p.status)).map(out) };
  }));

  return server;
}

export function tokenMatches(header: string | null, expected: string): boolean {
  const match = header?.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const given = Buffer.from(match[1].trim());
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** HTTP entry point: checks the token, then hands the request to the MCP transport. Without a token set, MCP is off. */
export async function handleMcpRequest(req: Request, ctx: Ctx, token: string | undefined, refresh?: () => Promise<unknown>): Promise<Response> {
  const expected = token?.trim();
  if (!expected) return Response.json({ error: 'MCP is off: set MCP_TOKEN.' }, { status: 503 });
  if (!tokenMatches(req.headers.get('authorization'), expected)) {
    return Response.json({ error: 'Missing or invalid MCP token.' }, { status: 401, headers: { 'www-authenticate': 'Bearer realm="parcelrr"' } });
  }
  const server = createMcpServer(ctx, refresh);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    return await transport.handleRequest(req);
  } finally {
    // Answers are already built (JSON, no stream): free everything right away.
    void server.close().catch(() => {});
  }
}
