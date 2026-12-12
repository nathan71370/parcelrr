import { lang, t } from './i18n.ts';
import type { NotifyPrefs, Parcel, ParcelEvent, State } from './types.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      // The server writes its error messages in the language of the interface.
      headers: { 'accept-language': lang, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, t.errors.offline);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.message ?? t.errors.http(res.status));
  return data as T;
}

export type ParcelInput = { number?: string; url?: string; carrier?: string; title?: string | null; expectedDate?: string | null };
export type ParcelPatch = { title?: string | null; carrier?: string; expectedDate?: string | null; archived?: boolean; delivered?: true };

export const api = {
  state: () => call<State>('GET', '/api/state'),
  refresh: () => call<State>('POST', '/api/refresh', {}),
  parcel: (id: number) => call<{ parcel: Parcel; events: ParcelEvent[] }>('GET', `/api/parcels/${id}`),
  addParcel: (p: ParcelInput) => call<Parcel>('POST', '/api/parcels', p),
  patchParcel: (id: number, p: ParcelPatch) => call<Parcel>('PATCH', `/api/parcels/${id}`, p),
  deleteParcel: (id: number) => call<{ ok: true }>('DELETE', `/api/parcels/${id}`),
  setNotify: (notify: Partial<NotifyPrefs>) => call<{ notify: NotifyPrefs }>('PATCH', '/api/settings', { notify }),
  testNotify: () => call<{ ok: true }>('POST', '/api/notify/test', {}),
};
export type Api = typeof api;
