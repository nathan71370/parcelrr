import type { LlmWhen } from './decide.ts';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import type { DatabaseSync } from 'node:sqlite';
import { CARRIERS, type Trackers } from './carriers/index.ts';
import type { Ctx } from './ctx.ts';
import { dayIn, DEFAULT_TIME_ZONE } from './dates.ts';
import { getSetting, setSetting } from './db.ts';
import { createMailIntake, type Enricher, type MailReader } from './mail.ts';
import type { Follower } from './follow.ts';
import { handleMcpRequest, tokenMatches } from './mcp.ts';
import { MESSAGES, messagesFor } from './messages.ts';
import { sendAll, type Channel } from './notify.ts';
import { allParcels, notifyPrefs, registerParcels } from './parcels.ts';
import { archiveOld, checkAll } from './tracker.ts';
import { NOTIFY_KINDS, type Lang, type Setup, type State } from './types.ts';

export interface AppOptions {
  db: DatabaseSync;
  staticDir?: string;
  now?: () => number;
  /** time zone that decides what "today" is (IANA name); Europe/Paris by default */
  timeZone?: string;
  /** language of notifications; English by default */
  lang?: Lang;
  trackers?: Trackers;
  channels?: Channel[];
  /** builds the mail reader once the context exists; absent = no mailbox */
  mail?: (ctx: Ctx) => MailReader;
  /** what a mail goes through besides the rules, for the mails pushed to POST /api/mail */
  enrich?: Enricher;
  follow?: Follower;
  llm?: boolean;
  /** token of the MCP server and of POST /api/mail (`Authorization: Bearer …`); without it, both answer 503 */
  mcpToken?: string;
  /** delivered parcels are archived after this many days */
  keepDays?: number;
  /** where the home button of the header leads; no button without it */
  homeHref?: string;
  log?: (message: string) => void;
  /** phrases of MAIL_IGNORE_TEXT, already folded: a mail that holds one is left alone, and so are its follow-ups */
  ignoreText?: string[];
  /** LLM_WHEN: `needed` (default) asks the LLM only about mails the rules cannot settle, `always` about every shipping mail */
  llmWhen?: LlmWhen;
}

/**
 * True when the request comes from a page of another site. The browser says so itself (Sec-Fetch-Site),
 * which stays right behind a proxy; failing that, the origin is compared with the host asked for.
 */
function crossSite(c: Context): boolean {
  const site = c.req.header('sec-fetch-site');
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = c.req.header('origin');
  if (!origin) return false;
  try {
    const host = new URL(origin).host;
    return host !== c.req.header('host') && host !== c.req.header('x-forwarded-host');
  } catch {
    return true;
  }
}

export function createApp(opts: AppOptions) {
  const { db, staticDir, now = () => Date.now() } = opts;
  const timeZone = opts.timeZone ?? DEFAULT_TIME_ZONE;
  const ctx: Ctx = {
    db, now, timeZone, today: () => dayIn(now(), timeZone), lang: opts.lang ?? 'en',
    trackers: opts.trackers ?? {}, channels: opts.channels ?? [], log: opts.log ?? (() => {}), ignoreText: opts.ignoreText ?? [], llmWhen: opts.llmWhen ?? 'needed',
  };
  const mail = opts.mail?.(ctx);
  const intake = createMailIntake(ctx, opts.enrich, opts.follow);
  const keepDays = opts.keepDays ?? 14;

  /** One full round: new mails, then the carriers, then tidying. One at a time. */
  let round: Promise<void> | null = null;
  const refresh = (): Promise<void> => {
    round ??= (async () => {
      await mail?.scan();
      await checkAll(ctx);
      archiveOld(ctx, keepDays);
    })().catch((e) => ctx.log(`refresh failed: ${e instanceof Error ? e.message : e}`)).finally(() => { round = null; });
    return round;
  };

  /** Mail is "on" when Parcelrr reads a mailbox itself, or when another program has been pushing mails lately. */
  const mailSetup = (): Setup['mail'] => {
    const read = mail ? mail.account.split(', ') : [];
    const names = [...read, ...intake.mailboxes().filter((m) => !read.some((r) => r.toLowerCase() === m.toLowerCase()))];
    const last = Math.max(mail ? Number(getSetting(db, 'mail:lastscan')) || 0 : 0, names.length > read.length ? intake.lastAt() ?? 0 : 0);
    return { configured: names.length > 0, account: names.join(', ') || null, lastScanAt: last || null, lastError: mail ? getSetting(db, 'mail:lasterror') || null : null };
  };
  const setup = (): Setup => ({
    mail: mailSetup(),
    carriers: CARRIERS.map((c) => ({ key: c.key, name: c.name, live: !!c.tracker && !!ctx.trackers[c.tracker], liveCapable: !!c.tracker })),
    channels: ctx.channels.map((c) => c.key),
    llm: !!opts.llm,
    mcp: !!opts.mcpToken,
  });
  const readState = (): State => ({ parcels: allParcels(ctx), today: ctx.today(), setup: setup(), notify: notifyPrefs(ctx), homeHref: opts.homeHref });

  const app = new Hono();
  app.get('/api/health', (c) => c.json({ ok: true }));

  // No login: the network is the only protection. At least refuse that another web page
  // writes here from the user's browser.
  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && crossSite(c)) return c.json({ error: 'cross_site', message: messagesFor(c).crossSite }, 403);
    await next();
  });

  app.get('/api/state', (c) => c.json(readState()));
  app.post('/api/refresh', async (c) => {
    await refresh();
    return c.json(readState());
  });
  app.patch('/api/settings', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { notify?: Record<string, unknown> };
    const prefs = notifyPrefs(ctx);
    for (const k of NOTIFY_KINDS) if (typeof b.notify?.[k] === 'boolean') prefs[k] = b.notify[k] as boolean;
    setSetting(db, 'notify', JSON.stringify(prefs));
    return c.json({ notify: notifyPrefs(ctx) });
  });
  app.post('/api/notify/test', async (c) => {
    const m = messagesFor(c);
    if (!ctx.channels.length) return c.json({ error: 'no_channel', message: m.notifyOff }, 400);
    const n = MESSAGES[ctx.lang].notify;
    const failed = await sendAll(ctx.channels, { kind: 'test', title: n.testTitle, message: n.testBody, url: null });
    if (failed.length) return c.json({ error: 'failed', message: m.notifyFailed(failed.map((f) => `${f.channel} (${f.error})`).join(', ')) }, 502);
    return c.json({ ok: true, channels: ctx.channels.map((ch) => ch.key) });
  });
  // A mail pushed by a program that already reads the mailbox: the raw message (RFC 822) as the body, and the
  // mailbox it comes from in `?mailbox=`. Protected by the MCP token; the same mail sent twice counts once.
  app.post('/api/mail', async (c) => {
    const expected = opts.mcpToken?.trim();
    if (!expected) return c.json({ error: 'off', message: 'Mail push is off: set MCP_TOKEN.' }, 503);
    if (!tokenMatches(c.req.header('authorization') ?? null, expected)) return c.json({ error: 'unauthorized', message: 'Missing or invalid token.' }, 401, { 'www-authenticate': 'Bearer realm="parcelrr"' });
    const source = Buffer.from(await c.req.arrayBuffer());
    if (!source.length) return c.json({ error: 'empty', message: 'The body must be the raw mail.' }, 400);
    try {
      return c.json(await intake.receive(source, c.req.query('mailbox')));
    } catch (e) {
      ctx.log(`mail: a pushed mail could not be handled: ${e instanceof Error ? e.message : e}`);
      return c.json({ error: 'failed', message: 'The mail could not be handled; send it again later.' }, 500);
    }
  });
  registerParcels(app, ctx);
  app.all('/api/*', (c) => c.json({ error: 'not_found', message: messagesFor(c).notFound }, 404));

  // The MCP server: the same data, for an assistant. Protected by its token, unlike the rest.
  app.all('/mcp', (c) => handleMcpRequest(c.req.raw, ctx, opts.mcpToken, refresh));

  if (staticDir) {
    /** Serves files of `staticDir` with the cache policy picked for them. */
    const files = (o: { path?: string }, pick: (path: string) => string | null): MiddlewareHandler => {
      const serve = serveStatic({ root: staticDir, ...o });
      return async (c, next) => {
        const res = await serve(c, next);
        const out = res ?? c.res;
        const policy = out.ok ? pick(o.path ?? c.req.path) : null;
        if (policy) out.headers.set('Cache-Control', policy);
        return res;
      };
    };
    const isPage = (path: string) => path === '/' || path.endsWith('.html') || !/\.[a-z0-9]+$/i.test(path);
    for (const path of ['/manifest.webmanifest', '/sw.js']) app.use(path, files({}, () => 'no-cache'));
    app.use('/assets/*', files({}, () => 'public, max-age=31536000, immutable'));
    app.use('/*', files({}, (path) => (isPage(path) ? 'no-cache' : null)));
    app.get('/*', files({ path: 'index.html' }, () => 'no-cache'));
  }
  return { app, ctx, refresh, mail };
}
