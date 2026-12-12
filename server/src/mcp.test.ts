import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rig, T0 } from './apptest.ts';
import { handleMail } from './mail.ts';

const TOKEN = 'secret-token';
async function mcp(r: ReturnType<typeof rig>, method: string, params: unknown, token: string | null = TOKEN) {
  const res = await r.app.request('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const tool = async (r: ReturnType<typeof rig>, name: string, args: unknown = {}) => {
  const { body } = await mcp(r, 'tools/call', { name, arguments: args });
  const text = body.result.content[0].text;
  return { error: !!body.result.isError, data: body.result.isError ? text : JSON.parse(text) };
};

test('the MCP server is off without a token and closed without the right one', async () => {
  assert.equal((await mcp(rig(), 'tools/list', {})).status, 503);
  const r = rig({ mcpToken: TOKEN });
  assert.equal((await mcp(r, 'tools/list', {}, null)).status, 401);
  assert.equal((await mcp(r, 'tools/list', {}, 'wrong-token!')).status, 401);
  const { body } = await mcp(r, 'tools/list', {});
  assert.deepEqual(body.result.tools.map((t: { name: string }) => t.name).sort(), ['add_parcel', 'get_parcel', 'list_parcels', 'parcels_today', 'refresh', 'remove_parcel', 'update_parcel']);
});

test('an assistant follows the parcels', async () => {
  const r = rig({ mcpToken: TOKEN });
  await handleMail(r.ctx, { from: { name: 'Fnac', address: 'no-reply@fnac.com' }, subject: 'Votre colis est en cours de livraison', text: 'Numéro de suivi : ZZ99887766554', html: '', date: T0 });
  const today = await tool(r, 'parcels_today');
  assert.deepEqual([today.data.today, today.data.arriving.length, today.data.arriving[0].name, today.data.arriving[0].status], ['2026-12-10', 1, 'Fnac', 'out_for_delivery']);

  const added = await tool(r, 'add_parcel', { tracking_number: '1Z999AA10123456784', name: 'Chaussures' });
  assert.deepEqual([added.data.carrier, added.data.name, added.data.liveTracking], ['UPS', 'Chaussures', false]);
  assert.equal((await tool(r, 'add_parcel', { name: 'rien' })).error, true);
  assert.equal((await tool(r, 'list_parcels')).data.parcels.length, 2);

  const one = await tool(r, 'get_parcel', { parcel: 'zz99887766554' });
  assert.equal(one.data.events.length, 1);
  const done = await tool(r, 'update_parcel', { parcel: String(added.data.id), delivered: true, name: 'Baskets' });
  assert.deepEqual([done.data.status, done.data.name], ['delivered', 'Baskets']);
  assert.equal((await tool(r, 'list_parcels')).data.parcels.length, 1);
  assert.equal((await tool(r, 'list_parcels', { scope: 'delivered' })).data.parcels.length, 1);
  assert.equal((await tool(r, 'remove_parcel', { parcel: '1Z999AA10123456784' })).data.removed.name, 'Baskets');
  assert.equal((await tool(r, 'get_parcel', { parcel: '1Z999AA10123456784' })).error, true);
  assert.equal((await tool(r, 'refresh')).data.parcels.length, 1);
});
