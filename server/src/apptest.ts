import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { createApp, type AppOptions } from './app.ts';
import type { Ctx } from './ctx.ts';
import { openDb } from './db.ts';
import type { Channel, Notification } from './notify.ts';

export const T0 = Date.parse('2026-12-10T09:00:00Z');
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export type Res = { status: number; body: any; headers: Headers };
export type Rig = {
  app: Hono;
  db: DatabaseSync;
  ctx: Ctx;
  /** every notification sent, in order */
  sent: Notification[];
  refresh(): Promise<void>;
  advance(ms: number): void;
  get(path: string): Promise<Res>;
  post(path: string, body?: unknown, headers?: Record<string, string>): Promise<Res>;
  patch(path: string, body?: unknown): Promise<Res>;
  del(path: string): Promise<Res>;
};

/** Mounts the app on an in-memory database, with a clock driven by the test and a channel that records. */
export function rig(overrides: Partial<AppOptions> = {}): Rig {
  const db = openDb(':memory:');
  let clock = T0;
  const sent: Notification[] = [];
  const channel: Channel = { key: 'test', send: async (n) => { sent.push(n); } };
  const { app, ctx, refresh } = createApp({ db, now: () => clock, lang: 'fr', channels: [channel], ...overrides });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const base = { 'accept-language': 'fr', ...headers };
    const res = await app.request(path, {
      method,
      headers: body === undefined ? base : { 'content-type': 'application/json', ...base },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: parsed, headers: res.headers };
  };
  return {
    app, db, ctx, sent, refresh,
    advance(ms) { clock += ms; },
    get: (p) => call('GET', p),
    post: (p, b, h) => call('POST', p, b ?? {}, h),
    patch: (p, b) => call('PATCH', p, b ?? {}),
    del: (p) => call('DELETE', p),
  };
}
