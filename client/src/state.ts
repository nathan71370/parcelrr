import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { api, type ParcelInput, type ParcelPatch } from './api.ts';
import { t } from './i18n.ts';
import { DEFAULT_NOTIFY, type NotifyKind, type NotifyPrefs, type Parcel, type Setup } from './types.ts';

export type AppState = {
  parcels: Parcel[];
  today: string;
  setup: Setup | null;
  /** where the home button of the header leads; no button without it */
  homeHref?: string;
  notify: NotifyPrefs;
  loaded: boolean;
  /** a round of news (mails + carriers) is running */
  refreshing: boolean;
  /** message to show, already worded */
  error: string | null;
  load(): Promise<void>;
  refresh(): Promise<void>;
  /** Creates or changes. Throws the server's error: the form shows it next to the input. */
  add(input: ParcelInput): Promise<Parcel>;
  patch(id: number, patch: ParcelPatch): Promise<Parcel>;
  remove(id: number): Promise<void>;
  setNotify(kind: NotifyKind, on: boolean): Promise<void>;
  clearError(): void;
};

export const appStore = createStore<AppState>((set, get) => {
  const put = (p: Parcel) => set({ parcels: get().parcels.some((x) => x.id === p.id) ? get().parcels.map((x) => (x.id === p.id ? p : x)) : [p, ...get().parcels] });
  return {
    parcels: [], today: '', setup: null, notify: DEFAULT_NOTIFY, loaded: false, refreshing: false, error: null,
    async load() {
      try {
        set({ ...(await api.state()), loaded: true });
      } catch {
        set({ loaded: true, error: get().today ? null : t.errors.load });
      }
    },
    async refresh() {
      if (get().refreshing) return;
      set({ refreshing: true });
      try {
        set({ ...(await api.refresh()) });
      } catch (e) {
        set({ error: e instanceof Error && e.message ? e.message : t.errors.refresh });
      } finally {
        set({ refreshing: false });
      }
    },
    async add(input) {
      const p = await api.addParcel(input);
      put(p);
      return p;
    },
    async patch(id, patch) {
      const p = await api.patchParcel(id, patch);
      put(p);
      return p;
    },
    async remove(id) {
      const before = get().parcels;
      set({ parcels: before.filter((p) => p.id !== id) });
      try {
        await api.deleteParcel(id);
      } catch {
        set({ parcels: before, error: t.errors.remove });
      }
    },
    async setNotify(kind, on) {
      const before = get().notify;
      set({ notify: { ...before, [kind]: on } });
      try {
        set({ notify: (await api.setNotify({ [kind]: on })).notify });
      } catch {
        set({ notify: before, error: t.errors.settings });
      }
    },
    clearError: () => set({ error: null }),
  };
});
export const useApp = <T,>(pick: (s: AppState) => T): T => useStore(appStore, pick);

type Ui = {
  /** parcel whose sheet is open */
  parcel: number | null;
  adding: boolean;
  settings: boolean;
};
export const uiStore = createStore<Ui>(() => ({ parcel: null, adding: false, settings: false }));
export const useUi = <T,>(pick: (s: Ui) => T): T => useStore(uiStore, pick);
export const openParcel = (id: number) => uiStore.setState({ parcel: id, adding: false, settings: false });
export const openAdd = () => uiStore.setState({ parcel: null, adding: true, settings: false });
export const openSettings = () => uiStore.setState({ parcel: null, adding: false, settings: true });
export const closeAll = () => uiStore.setState({ parcel: null, adding: false, settings: false });

/** The carrier's name, as the server knows it. */
export const carrierLabel = (setup: Setup | null, key: string): string => setup?.carriers.find((c) => c.key === key)?.name ?? '';
