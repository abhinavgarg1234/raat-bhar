import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Hold, Section, Shelter } from '../../../../shared/contract';
import { SECTIONS, sectionCounters } from '../../../../shared/contract';
import { FreshnessBadge, SECTION_META, formatClock, formatCountdown } from '../components';
import {
  IS_DEMO_MODE,
  getShelter,
  staffAdjust,
  staffCheckIn,
  staffConfirmCounts,
  staffHolds,
} from '../lib/api';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

export default function Staff(props: { shelterId: string }) {
  const [shelter, setShelter] = useState<Shelter | null>(null);
  const [pin, setPin] = useState('');
  const [unlocked, setUnlocked] = useState(false);
  const [holds, setHolds] = useState<Hold[]>([]);
  const [checkInCode, setCheckInCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [nowMs, setNowMs] = useState(Date.now());
  const [flash, setFlash] = useState(false);
  const knownHoldCodesRef = useRef<Set<string>>(new Set());
  const firstHoldsLoadRef = useRef(true);

  async function loadShelter() {
    const result = await getShelter(props.shelterId);
    setShelter(result.shelter);
    return result.shelter;
  }

  async function loadHolds(activePin: string) {
    const result = await staffHolds(props.shelterId, activePin);
    const codes = new Set(result.holds.map((hold) => hold.code));
    if (!firstHoldsLoadRef.current) {
      const hasNew = result.holds.some((hold) => !knownHoldCodesRef.current.has(hold.code));
      if (hasNew) {
        setFlash(true);
        window.setTimeout(() => setFlash(false), 1600);
        setNotice('नया बिस्तर रखा गया है। / A new bed hold has arrived.');
      }
    }
    firstHoldsLoadRef.current = false;
    knownHoldCodesRef.current = codes;
    setHolds(result.holds);
  }

  useEffect(() => {
    loadShelter().catch((err: unknown) => setError(errorMessage(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.shelterId]);

  useEffect(() => {
    if (!unlocked) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
      loadShelter().catch(() => undefined);
      loadHolds(pin).catch(() => undefined);
    }, 3000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlocked, pin, props.shelterId]);

  async function unlock(event: FormEvent) {
    event.preventDefault();
    if (!pin.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await loadHolds(pin);
      await loadShelter();
      setUnlocked(true);
      setNotice('');
    } catch (err) {
      setError(`PIN सही नहीं है या बसेरा नहीं मिला। / ${errorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function adjust(section: Section, delta: 1 | -1) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await staffAdjust(props.shelterId, pin, section, delta);
      setShelter(result.shelter);
      setNowMs(Date.now());
    } catch (err) {
      setError(errorMessage(err));
      loadShelter().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function confirmCounts() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await staffConfirmCounts(props.shelterId, pin);
      setShelter(result.shelter);
      setNowMs(Date.now());
      setNotice('गिनती पक्की कर दी गई। / Counts confirmed as still correct.');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function checkIn(code: string) {
    const trimmed = code.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await staffCheckIn(trimmed, pin, props.shelterId);
      setShelter(result.shelter);
      setCheckInCode('');
      setNotice(`✓ ${result.hold.displayCode} — ${result.hold.beds} बिस्तर, आ गए। / Checked in.`);
      await loadHolds(pin);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const minutesSinceUpdate = shelter ? Math.max(0, (nowMs - shelter.lastStaffUpdateAtMs) / 60_000) : 0;
  const confirmed = minutesSinceUpdate <= 90;

  return (
    <main className={flash ? 'page staff-page flash' : 'page staff-page'}>
      <header className="app-header">
        <div className="brand">
          <span className="brand-moon" aria-hidden="true">☾</span>
          <div>
            <h1>रात भर <span className="brand-en">Raat Bhar — Staff</span></h1>
            <p>कर्मचारी गिनती • Staff counter board</p>
          </div>
        </div>
        {IS_DEMO_MODE && (
          <p className="demo-banner">डेमो मोड — ब्राउज़र का डेटा, AWS नहीं • Demo mode — in-browser data, not AWS</p>
        )}
      </header>

      {shelter ? (
        <section className="staff-heading">
          <h2>{shelter.nameHi}</h2>
          <p className="en shelter-en-name">{shelter.name}</p>
          <p className="address">{shelter.address}</p>
          <FreshnessBadge confirmed={confirmed} minutesSinceUpdate={minutesSinceUpdate} />
        </section>
      ) : (
        !error && <p aria-live="polite">बसेरा खोज रहे हैं… / Loading shelter…</p>
      )}

      {notice && <p className="notice" role="status">{notice}</p>}
      {error && <p className="error-box" role="alert">{error}</p>}

      {!unlocked ? (
        <form className="pin-form" onSubmit={(event) => void unlock(event)}>
          <label htmlFor="staff-pin">
            कर्मचारी PIN डालिए <span className="en">Enter staff PIN{IS_DEMO_MODE ? ' (demo mode: enter anything)' : ''}</span>
          </label>
          <input
            id="staff-pin"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            value={pin}
            onChange={(event) => setPin(event.target.value)}
            placeholder="PIN"
          />
          <button type="submit" className="giant-button" disabled={busy || !pin.trim()}>
            खोलिए • Open counter board
          </button>
        </form>
      ) : shelter && (
        <>
          <section aria-label="Section counters" className="counter-list">
            {SECTIONS.map((section) => {
              const counters = sectionCounters(shelter, section);
              const meta = SECTION_META[section];
              const notOffered = counters.cap === 0;
              return (
                <article key={section} className={notOffered ? 'counter-row counter-not-offered' : 'counter-row'}>
                  <div className="counter-info">
                    <h3>{meta.icon} {meta.hi} <span className="en">{meta.en}</span></h3>
                    {notOffered ? (
                      <p className="not-offered">यहाँ नहीं है • Not offered here</p>
                    ) : (
                      <>
                        <p className="counter-numbers">
                          <span className="avail-number">{counters.avail}</span> खाली
                          <span className="en"> available</span>
                          <span className="held-number"> • {counters.held} रखे हुए</span>
                          <span className="en"> held</span>
                        </p>
                        <p className="counter-detail">
                          कुल {counters.cap} • भरे हुए {counters.headroom}
                          <span className="en"> total {counters.cap} • occupied {counters.headroom}</span>
                        </p>
                      </>
                    )}
                  </div>
                  {!notOffered && (
                    <div className="counter-buttons">
                      <button
                        type="button"
                        className="counter-button minus-button"
                        aria-label={`${meta.hi}: एक बिस्तर भरा / ${meta.en}: one bed taken`}
                        disabled={busy || counters.avail < 1}
                        onClick={() => void adjust(section, -1)}
                      >
                        −<span>भरा<br />Taken</span>
                      </button>
                      <button
                        type="button"
                        className="counter-button plus-button"
                        aria-label={`${meta.hi}: एक बिस्तर खाली / ${meta.en}: one bed freed`}
                        disabled={busy || counters.headroom < 1}
                        onClick={() => void adjust(section, 1)}
                      >
                        +<span>खाली<br />Freed</span>
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </section>

          <button type="button" className="giant-button confirm-counts-button" disabled={busy} onClick={() => void confirmCounts()}>
            ✓ गिनती अभी भी सही है
            <span className="en">Counts still correct</span>
          </button>

          <section aria-label="Active holds" className="holds-section">
            <h3>रखे हुए बिस्तर • Active holds ({holds.length})</h3>
            {holds.length === 0 ? (
              <p className="hint">अभी कोई बिस्तर रखा नहीं है। / No beds are held right now.</p>
            ) : (
              <ul className="holds-list">
                {holds.map((hold) => (
                  <li key={hold.code}>
                    <div>
                      <strong className="hold-code">{hold.displayCode}</strong>
                      <span> {SECTION_META[hold.section].hi} • {hold.beds} बिस्तर</span>
                      <div className="en">
                        {SECTION_META[hold.section].en} • {hold.beds} beds • until {formatClock(hold.expiresAtMs)} ({formatCountdown(hold.expiresAtMs, nowMs)} left)
                      </div>
                    </div>
                    <button type="button" className="secondary-button checkin-button" disabled={busy} onClick={() => void checkIn(hold.code)}>
                      आ गए ✓<br /><span className="en">Check in</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <form
            className="checkin-form"
            onSubmit={(event) => { event.preventDefault(); void checkIn(checkInCode); }}
          >
            <label htmlFor="checkin-code">कोड से जाँचिए <span className="en">Check in by code</span></label>
            <div className="type-row">
              <input
                id="checkin-code"
                value={checkInCode}
                onChange={(event) => setCheckInCode(event.target.value.toUpperCase())}
                placeholder="RB-XXXXX"
                autoComplete="off"
                autoCapitalize="characters"
              />
              <button type="submit" className="primary-button" disabled={busy || !checkInCode.trim()}>
                जाँचिए<br /><span className="en">Check in</span>
              </button>
            </div>
          </form>
        </>
      )}

      <footer className="app-footer">
        <p><a href="/">← बिस्तर खोजिए • Seeker page</a></p>
        <p>डेमो बसेरे • Seeded demo shelters. PIN is demo gating, not production authentication.</p>
      </footer>
    </main>
  );
}
