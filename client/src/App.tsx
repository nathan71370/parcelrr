import { useEffect, useState } from 'react';
import { createTheme } from '@azrodorza/inkrr';
import { HomeLink, LangToggle, ThemeToggle } from '@azrodorza/inkrr/react';
import { lang, langStore, t } from './i18n.ts';
import { dayLabel, groupParcels, slotLabel, tileOf } from './labels.ts';
import { AddSheet, ParcelSheet, SettingsSheet } from './Sheets.tsx';
import { appStore, carrierLabel, openAdd, openParcel, openSettings, uiStore, useApp, useUi } from './state.ts';
import { parcelName, type Parcel } from './types.ts';

const theme = createTheme('parcelrr');

const Icon = ({ children }: { children: React.ReactNode }) => (
  <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);

/** One parcel in a list: its day, its name, where it is. */
function Row({ p, today }: { p: Parcel; today: string }) {
  const setup = useApp((s) => s.setup);
  const carrier = carrierLabel(setup, p.carrier);
  const done = p.status === 'delivered' || p.status === 'returned';
  const day = done ? p.deliveredDate : p.expectedDate;
  const isToday = !done && p.status !== 'pickup' && (p.status === 'out_for_delivery' || p.expectedDate === today);
  const tile = day ? tileOf(day, t.locale) : null;
  const late = !done && !!p.expectedDate && p.expectedDate < today;
  const when = done ? (day ? t.deliveredOn(dayLabel(day, today, t.locale, t.when)) : t.status[p.status])
    : p.status === 'pickup' ? (p.pickupPoint ?? t.status.pickup)
      : slotLabel(p, t.locale) ?? (p.expectedDate ? (late ? t.late : t.expected)(dayLabel(p.expectedDate, today, t.locale, t.when)) : t.noDate);
  // The code comes first: it is what is needed on the doorstep or at the locker.
  const detail = !done && p.code ? `Code ${p.code} · ${when}` : when;
  return (
    <li>
      <button type="button" className="parcel" data-status={p.status} onClick={() => openParcel(p.id)}>
        {isToday ? <span className="sticker parcel-today">{t.sticker}</span>
          : p.status === 'pickup' ? <span className="tile tile-pin" aria-hidden="true"><Icon><path d="M10 17.5s5.5-4.6 5.5-9a5.5 5.5 0 0 0-11 0c0 4.4 5.5 9 5.5 9Z" /><circle cx="10" cy="8.5" r="2" /></Icon></span>
          : tile ? <span className="tile"><b>{tile.day}</b><small>{tile.month}</small></span>
            : <span className="tile tile-none" aria-hidden="true">?</span>}
        <span className="parcel-main">
          <b>{parcelName(p, carrier || t.unknownCarrier)}</b>
          <small>{[carrier && carrier !== parcelName(p, carrier) ? carrier : '', p.lastEvent].filter(Boolean).join(' · ') || p.number}</small>
        </span>
        <span className="parcel-end">
          <span className="state" data-status={p.status}>{t.status[p.status]}</span>
          <small>{detail}</small>
        </span>
      </button>
    </li>
  );
}

function Section({ title, parcels, today }: { title: string; parcels: Parcel[]; today: string }) {
  if (!parcels.length) return null;
  return (
    <section className="group">
      <h2>{title}<span className="count">{parcels.length}</span></h2>
      <ul className="parcels">{parcels.map((p) => <Row key={p.id} p={p} today={today} />)}</ul>
    </section>
  );
}

export function App() {
  const loaded = useApp((s) => s.loaded);
  const today = useApp((s) => s.today);
  const parcels = useApp((s) => s.parcels);
  const setup = useApp((s) => s.setup);
  const homeHref = useApp((s) => s.homeHref);
  const refreshing = useApp((s) => s.refreshing);
  const error = useApp((s) => s.error);
  const parcel = useUi((s) => s.parcel);
  const adding = useUi((s) => s.adding);
  const settings = useUi((s) => s.settings);
  const [archived, setArchived] = useState(false);

  useEffect(() => {
    void appStore.getState().load();
    // The installed app stays open for days: on return and every minute, read the parcels again,
    // unless a form is open (data does not change under an input in progress).
    const reload = () => {
      const ui = uiStore.getState();
      if (document.visibilityState === 'visible' && !ui.adding && ui.parcel === null) void appStore.getState().load();
    };
    document.addEventListener('visibilitychange', reload);
    const timer = setInterval(reload, 60_000);
    return () => { document.removeEventListener('visibilitychange', reload); clearInterval(timer); };
  }, []);
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => appStore.getState().clearError(), 6000);
    return () => clearTimeout(timer);
  }, [error]);

  if (!loaded) return <div className="empty full" aria-busy="true"><p className="muted">{t.loading}</p></div>;
  if (!today) return <div className="empty full"><p>{t.down}</p><button type="button" className="btn" onClick={() => location.reload()}>{t.retry}</button></div>;

  const g = groupParcels(parcels, today);
  const active = g.today.length + g.pickup.length + g.onTheWay.length;
  const headline = !parcels.length ? t.headline.empty : g.today.length ? t.headline.arriving(g.today.length) : g.pickup.length ? t.headline.pickup(g.pickup.length) : t.headline.none;
  const open = parcel !== null ? parcels.find((p) => p.id === parcel) : undefined;

  return (
    <div className="app">
      <header className="bar">
        <span className="wordmark">Parcelrr</span>
        <div className="top-tools">
          {homeHref && <HomeLink href={homeHref} lang={lang} />}
          <button type="button" className="btn btn-sm bar-add" onClick={openAdd}><Icon><path d="M10 4v12M4 10h12" /></Icon><span>{t.addShort}</span></button>
          <button type="button" className="round" data-busy={refreshing || undefined} onClick={() => void appStore.getState().refresh()} aria-label={t.refresh} title={t.refresh} disabled={refreshing}>
            <Icon><path d="M16.5 10a6.5 6.5 0 1 1-2-4.7M16.5 3.5v3.3h-3.3" /></Icon>
          </button>
          <button type="button" className="round" onClick={openSettings} aria-label={t.settings} title={t.settings}>
            <Icon><path d="M3.5 6h7M14.5 6h2M3.5 14h2M9.5 14h7" /><circle cx="12.5" cy="6" r="2" /><circle cx="7.5" cy="14" r="2" /></Icon>
          </button>
          <LangToggle lang={langStore} /><ThemeToggle theme={theme} lang={lang} />
        </div>
      </header>
      <main className="scroll">
        <div className="page">
          <h1 className="headline">{headline}</h1>
          {!active && !g.delivered.length && (
            <div className="blank">
              <b>{t.empty.title}</b>
              <p>{setup?.mail.configured ? t.empty.mailOn(setup.mail.account ?? '') : t.empty.mailOff}</p>
              <button type="button" className="btn" onClick={openAdd}>{t.add}</button>
            </div>
          )}
          <Section title={t.sections.today} parcels={g.today} today={today} />
          <Section title={t.sections.pickup} parcels={g.pickup} today={today} />
          <Section title={t.sections.onTheWay} parcels={g.onTheWay} today={today} />
          <Section title={t.sections.delivered} parcels={g.delivered} today={today} />
          {g.archived.length > 0 && (
            <>
              <button type="button" className="link archived-toggle" onClick={() => setArchived(!archived)}>{archived ? t.hideArchived : t.showArchived(g.archived.length)}</button>
              {archived && <Section title={t.sections.archived} parcels={g.archived} today={today} />}
            </>
          )}
        </div>
      </main>
      {open && <ParcelSheet key={open.id} p={open} />}
      {adding && <AddSheet />}
      {settings && <SettingsSheet />}
      {error && <div className="toast" role="alert">{error}</div>}
    </div>
  );
}
