import { useEffect, useState } from 'react';
import { DateField } from '@azrodorza/inkrr/react';
import { api } from './api.ts';
import { Sheet } from './components/Sheet.tsx';
import { lang, t } from './i18n.ts';
import { agoLabel, dayLabel, slotLabel } from './labels.ts';
import { appStore, carrierLabel, closeAll, openParcel, useApp } from './state.ts';
import { NOTIFY_KINDS, parcelName, type Parcel, type ParcelEvent } from './types.ts';

const message = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
const time = (at: number) => new Intl.DateTimeFormat(t.locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(at);

function CarrierSelect({ value, onChange, auto }: { value: string; onChange(v: string): void; auto?: boolean }) {
  const carriers = useApp((s) => s.setup?.carriers ?? []);
  return (
    <span className="select">
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {auto && <option value="">{t.addForm.auto}</option>}
        {carriers.map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
        <option value="other">{t.addForm.other}</option>
      </select>
    </span>
  );
}

export function ParcelSheet({ p }: { p: Parcel }) {
  const setup = useApp((s) => s.setup);
  const today = useApp((s) => s.today);
  const [events, setEvents] = useState<ParcelEvent[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(p.title ?? '');
  const [carrier, setCarrier] = useState(p.carrier);
  const [expected, setExpected] = useState(p.expectedDate ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState(false);

  // The history is read when the sheet opens, and again when the parcel changes behind it.
  useEffect(() => {
    let alive = true;
    api.parcel(p.id).then((r) => { if (alive) setEvents(r.events); }).catch(() => { if (alive) setEvents([]); });
    return () => { alive = false; };
  }, [p.id, p.updatedAt, p.checkedAt]);

  const name = parcelName(p, carrierLabel(setup, p.carrier) || t.unknownCarrier);
  const carrierName = carrierLabel(setup, p.carrier) || t.unknownCarrier;
  const done = p.status === 'delivered' || p.status === 'returned';
  const slot = slotLabel(p, t.locale);
  const act = async (patch: Parameters<typeof api.patchParcel>[1], after?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await appStore.getState().patch(p.id, patch);
      after?.();
    } catch (e) {
      setError(message(e, t.errors.save));
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(p.number ?? '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* no clipboard: the number stays selectable */ }
  };
  const problem = p.live && p.checkError ? (p.checkError === 'not_found' ? t.parcel.notFound : p.checkError === 'invalid_key' ? t.parcel.invalidKey : p.checkError === 'quota' ? t.parcel.quota : t.parcel.unavailable) : null;

  return (
    <Sheet title={name} onClose={closeAll}>
      <div className="sheet-body">
        <div className="sheet-state">
          <span className="state state-lg" data-status={p.status}>{t.status[p.status]}</span>
          <span className="muted">
            {done && p.deliveredDate ? t.deliveredOn(dayLabel(p.deliveredDate, today, t.locale, t.when))
              : !done && p.expectedDate ? (p.expectedDate < today ? t.late : t.expected)(dayLabel(p.expectedDate, today, t.locale, t.when)) : ''}
          </span>
        </div>
        <p className="ref">
          <span>{carrierName}</span>
          {p.number && <button type="button" className="number" onClick={() => void copy()} title={t.parcel.copy}>{p.number}<small>{copied ? t.parcel.copied : ''}</small></button>}
        </p>
        {slot && <p className="note"><b>{t.parcel.slot}</b> · {slot}</p>}
        {!done && p.code && <p className="note code"><b>{t.parcel.code}</b> · <span>{p.code}</span></p>}
        {p.status === 'pickup' && p.pickupPoint && <p className="note"><b>{t.parcel.pickupAt}</b> · {p.pickupPoint}</p>}
        {p.url && <a className="btn" href={p.url} target="_blank" rel="noreferrer noopener">{t.parcel.track}</a>}
        {!p.live && !done && <p className="muted small">{t.parcel.mailOnly}</p>}
        {problem && !done && <p className="muted small">{problem}</p>}

        <h3>{t.parcel.history}</h3>
        {events === null ? <p className="muted small" aria-busy="true">…</p> : events.length === 0 ? <p className="muted small">{t.parcel.noHistory}</p> : (
          <ol className="timeline">
            {events.map((e) => (
              <li key={e.id} data-source={e.source}>
                <span>{e.text}</span>
                <small>{time(e.at)} · {t.parcel.source[e.source]}</small>
              </li>
            ))}
          </ol>
        )}
        {p.live && p.checkedAt && <p className="muted small">{t.parcel.checked(agoLabel(p.checkedAt, Date.now(), t.ago))}</p>}

        {editing ? (
          <form className="form" onSubmit={(e) => { e.preventDefault(); void act({ title: title.trim() || null, carrier, expectedDate: expected || null }, () => setEditing(false)); }}>
            <label><span>{t.parcel.name}</span><input className="field" value={title} maxLength={80} placeholder={t.parcel.namePlaceholder} onChange={(e) => setTitle(e.target.value)} autoFocus /></label>
            <div className="form-row">
              <label><span>{t.parcel.carrier}</span><CarrierSelect value={carrier} onChange={setCarrier} /></label>
              <label><span>{t.parcel.expectedDate}</span><DateField value={expected} onChange={setExpected} lang={lang} /></label>
            </div>
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="form-actions"><button type="submit" className="btn" disabled={busy}>{t.parcel.save}</button></div>
          </form>
        ) : (
          <>
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="sheet-actions">
              {!done && <button type="button" className="btn btn-quiet btn-sm" disabled={busy} onClick={() => void act({ delivered: true })}>{t.parcel.markDelivered}</button>}
              <button type="button" className="btn btn-quiet btn-sm" onClick={() => setEditing(true)}>{t.parcel.edit}</button>
              <button type="button" className="btn btn-quiet btn-sm" disabled={busy} onClick={() => void act({ archived: !p.archived }, closeAll)}>{p.archived ? t.parcel.unarchive : t.parcel.archive}</button>
              <button type="button" className="link danger" onClick={() => { if (confirm) { closeAll(); void appStore.getState().remove(p.id); } else setConfirm(true); }}>{confirm ? t.parcel.confirmRemove : t.parcel.remove}</button>
            </div>
          </>
        )}
      </div>
    </Sheet>
  );
}

export function AddSheet() {
  const [ref, setRef] = useState('');
  const [title, setTitle] = useState('');
  const [carrier, setCarrier] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(null);
    const value = ref.trim();
    try {
      const p = await appStore.getState().add({ ...(/^https?:\/\//i.test(value) ? { url: value } : { number: value }), ...(carrier ? { carrier } : {}), title: title.trim() || null });
      openParcel(p.id);
    } catch (e) {
      setError(message(e, t.errors.save));
      setBusy(false);
    }
  };
  return (
    <Sheet title={t.addForm.title} onClose={closeAll}>
      <form className="form sheet-body" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label><span>{t.addForm.ref}</span><input className="field" value={ref} placeholder={t.addForm.refPlaceholder} onChange={(e) => setRef(e.target.value)} autoFocus autoCapitalize="characters" autoComplete="off" spellCheck={false} /></label>
        <label><span>{t.addForm.name}</span><input className="field" value={title} maxLength={80} placeholder={t.parcel.namePlaceholder} onChange={(e) => setTitle(e.target.value)} /></label>
        <label><span>{t.addForm.carrier}</span><CarrierSelect value={carrier} onChange={setCarrier} auto /></label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="form-actions"><button type="submit" className="btn" disabled={busy || !ref.trim()}>{t.addForm.submit}</button></div>
        <p className="muted small">{t.addForm.hint}</p>
      </form>
    </Sheet>
  );
}

const CHANNEL_NAMES: Record<string, string> = { gotify: 'Gotify', ntfy: 'ntfy', apprise: 'Apprise', webhook: 'Webhook' };

export function SettingsSheet() {
  const setup = useApp((s) => s.setup);
  const notify = useApp((s) => s.notify);
  const [test, setTest] = useState<'idle' | 'busy' | 'sent' | string>('idle');
  if (!setup) return null;
  const sendTest = async () => {
    setTest('busy');
    try {
      await api.testNotify();
      setTest('sent');
    } catch (e) {
      setTest(message(e, t.errors.http(0)));
    }
  };
  const live = setup.carriers.filter((c) => c.liveCapable);
  return (
    <Sheet title={t.settings} onClose={closeAll}>
      <div className="sheet-body">
        <section className="setting">
          <h3>{t.setup.mail}<span className="onoff" data-on={setup.mail.configured}>{setup.mail.configured ? t.setup.on : t.setup.off}</span></h3>
          {setup.mail.configured ? (
            <>
              <p>{t.setup.mailOn(setup.mail.account ?? '')}</p>
              <p className="muted small">{setup.mail.lastScanAt ? t.setup.mailLast(agoLabel(setup.mail.lastScanAt, Date.now(), t.ago)) : t.setup.mailNever}</p>
              {setup.mail.lastError && <p className="form-error">{t.setup.mailError(setup.mail.lastError)}</p>}
              <p className="muted small">{t.setup.ai(setup.llm)}</p>
            </>
          ) : <p className="muted small">{t.setup.mailOff}</p>}
        </section>
        <section className="setting">
          <h3>{t.setup.live}</h3>
          <ul className="live">
            {live.map((c) => <li key={c.key}><b>{c.name}</b><span className="onoff" data-on={c.live}>{c.live ? t.setup.liveOn : t.setup.liveOff}</span></li>)}
          </ul>
          <p className="muted small">{t.setup.liveHint}</p>
        </section>
        <section className="setting">
          <h3>{t.setup.notify}<span className="onoff" data-on={setup.channels.length > 0}>{setup.channels.length ? t.setup.on : t.setup.off}</span></h3>
          {setup.channels.length ? <p>{t.setup.channels(setup.channels.map((c) => CHANNEL_NAMES[c] ?? c).join(', '))}</p> : <p className="muted small">{t.setup.noChannel}</p>}
          <div className="switches">
            {NOTIFY_KINDS.map((k) => (
              <label key={k} className="switch"><input type="checkbox" checked={notify[k]} onChange={(e) => void appStore.getState().setNotify(k, e.target.checked)} /><b>{t.setup.kinds[k]}</b></label>
            ))}
          </div>
          {setup.channels.length > 0 && (
            <div className="sheet-actions">
              <button type="button" className="btn btn-quiet btn-sm" disabled={test === 'busy'} onClick={() => void sendTest()}>{t.setup.test}</button>
              {test === 'sent' ? <span className="muted small">{t.setup.testSent}</span> : test !== 'idle' && test !== 'busy' ? <span className="danger small">{test}</span> : null}
            </div>
          )}
        </section>
        <section className="setting">
          <h3>{t.setup.assistant}<span className="onoff" data-on={setup.mcp}>{setup.mcp ? t.setup.on : t.setup.off}</span></h3>
          <p className="muted small">{setup.mcp ? t.setup.mcpOn : t.setup.mcpOff}</p>
        </section>
      </div>
    </Sheet>
  );
}
