import { useEffect, useRef, useState } from 'react';
import type {
  DemoRaceResult,
  LandmarkCandidate,
  RankedShelter,
  Section,
  Shelter,
  VoiceInterpretation,
} from '../../../../shared/contract';
import { sectionCounters } from '../../../../shared/contract';
import {
  BedsStepper,
  FreshnessBadge,
  SECTION_META,
  SectionChips,
  formatClock,
  formatCountdown,
  formatDistance,
  shelterAvail,
} from '../components';
import {
  IS_DEMO_MODE,
  InsufficientBedsClientError,
  cancelHold,
  createHold,
  demoReset,
  demoSimulateRace,
  getHold,
  getVoiceJob,
  interpretText,
  listShelters,
  speak,
  startVoiceJob,
  voicePresign,
} from '../lib/api';

type Phase = 'home' | 'recording' | 'processing' | 'confirm' | 'result' | 'refused' | 'confirmed';

interface ConfirmState {
  interpretation: VoiceInterpretation;
  landmark: LandmarkCandidate | null;
  section: Section;
  beds: number;
}

interface ConfirmedState {
  code: string;
  displayCode: string;
  expiresAtMs: number;
  shelter: Shelter;
  section: Section;
  beds: number;
  directionsHi: string;
  directionsEn: string;
  distanceKm: number | null;
  walkingMinutes: number | null;
}

interface RefusedState {
  attemptedNameHi: string;
  attemptedName: string;
  alternatives: RankedShelter[];
  section: Section;
  beds: number;
}

const ACTIVE_HOLD_KEY = 'raat-bhar-active-hold-v1';
const DEMO_PHRASE = 'मैं नई दिल्ली स्टेशन पर हूँ, मेरे साथ दो बच्चे हैं, परिवार के लिए बिस्तर चाहिए';
const LANDMARK_CHIPS = [
  'नई दिल्ली स्टेशन', 'पहाड़गंज', 'चाँदनी चौक', 'कश्मीरी गेट', 'सराय काले खाँ',
  'एम्स', 'आनंद विहार', 'करोल बाग़', 'लाजपत नगर', 'रोहिणी',
];
const PROCESSING_STEPS = [
  { hi: 'सुन रहे हैं / लिख रहे हैं', en: 'Listening / transcribing' },
  { hi: 'जगह खोज रहे हैं', en: 'Finding the place' },
  { hi: 'बिस्तर खोज रहे हैं', en: 'Finding beds' },
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return 'कुछ गड़बड़ हुई। फिर कोशिश करें। / Something went wrong. Please try again.';
}

export default function Seeker() {
  const [phase, setPhase] = useState<Phase>('home');
  const [section, setSection] = useState<Section>('general');
  const [beds, setBeds] = useState(1);
  const [typed, setTyped] = useState('');
  const [transcript, setTranscript] = useState('');
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [shelters, setShelters] = useState<RankedShelter[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [refused, setRefused] = useState<RefusedState | null>(null);
  const [confirmed, setConfirmed] = useState<ConfirmedState | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [processingStep, setProcessingStep] = useState(0);
  const [recordSecondsLeft, setRecordSecondsLeft] = useState(8);
  const [nowMs, setNowMs] = useState(Date.now());
  const [speaking, setSpeaking] = useState(false);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const attemptIdRef = useRef<string | null>(null);

  const showDemoPanel = new URLSearchParams(window.location.search).get('demo') === '1';

  // Restore an active hold after reopening the page.
  useEffect(() => {
    let cancelled = false;
    async function restore() {
      try {
        const raw = window.localStorage.getItem(ACTIVE_HOLD_KEY);
        if (!raw) return;
        const stored = JSON.parse(raw) as ConfirmedState;
        if (!stored.code || stored.expiresAtMs <= Date.now()) {
          window.localStorage.removeItem(ACTIVE_HOLD_KEY);
          return;
        }
        try {
          const fresh = await getHold(stored.code);
          if (cancelled) return;
          if (fresh.hold.status === 'ACTIVE' && fresh.hold.expiresAtMs > Date.now()) {
            setConfirmed({
              ...stored,
              expiresAtMs: fresh.hold.expiresAtMs,
              shelter: fresh.shelter,
              directionsHi: fresh.directionsHi,
              directionsEn: fresh.directionsEn,
            });
            setPhase('confirmed');
          } else {
            window.localStorage.removeItem(ACTIVE_HOLD_KEY);
          }
        } catch {
          // Keep the cached confirmation visible until expiry even if the
          // network check fails; the code is what staff need.
          if (!cancelled) {
            setConfirmed(stored);
            setPhase('confirmed');
          }
        }
      } catch {
        window.localStorage.removeItem(ACTIVE_HOLD_KEY);
      }
    }
    void restore();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (phase !== 'confirmed') return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [phase]);

  useEffect(() => () => stopStream(), []);

  function stopStream() {
    if (recordTimerRef.current !== null) window.clearInterval(recordTimerRef.current);
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }

  function goHome(message = '') {
    setPhase('home');
    setConfirm(null);
    setRefused(null);
    setTranscript('');
    setError('');
    setNotice(message);
    attemptIdRef.current = null;
  }

  function applyInterpretation(interpretation: VoiceInterpretation, mergeUserChoice: boolean) {
    const mergedSection =
      mergeUserChoice && interpretation.section === 'general' ? section : interpretation.section;
    const mergedBeds = mergeUserChoice && interpretation.beds <= 1 ? beds : interpretation.beds;
    setTranscript(interpretation.transcript);
    setConfirm({
      interpretation,
      landmark: interpretation.landmark,
      section: mergedSection,
      beds: mergedBeds,
    });
    setSection(mergedSection);
    setBeds(mergedBeds);
    setPhase('confirm');
  }

  async function submitText(text: string) {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    setProcessingStep(1);
    setPhase('processing');
    try {
      const result = await interpretText(trimmed);
      setProcessingStep(2);
      applyInterpretation(result.interpretation, true);
    } catch (err) {
      setPhase('home');
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function startRecording() {
    setError('');
    setNotice('');
    if (IS_DEMO_MODE) {
      // Demo mode has no Transcribe. Use Sunita's sample sentence, clearly
      // labelled, so the full story can be tested locally.
      setSection('family');
      setBeds(3);
      setBusy(true);
      setProcessingStep(0);
      setPhase('processing');
      try {
        await sleep(600);
        setProcessingStep(1);
        const result = await interpretText(DEMO_PHRASE);
        setProcessingStep(2);
        setNotice('डेमो मोड: नमूना वाक्य इस्तेमाल हुआ, आवाज़ नहीं लिखी गई। / Demo mode: sample sentence used, no transcription.');
        applyInterpretation(result.interpretation, false);
      } catch (err) {
        setPhase('home');
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('इस फ़ोन पर माइक नहीं चल रहा। नीचे जगह चुनें या लिखें। / Microphone is not available here. Tap a place or type below.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']
        .find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorderRef.current = recorder;
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        stopStream();
        void uploadAndTranscribe(blob);
      };
      recorder.start();
      setRecordSecondsLeft(8);
      setPhase('recording');
      const startedAt = Date.now();
      recordTimerRef.current = window.setInterval(() => {
        const left = Math.max(0, 8 - Math.floor((Date.now() - startedAt) / 1000));
        setRecordSecondsLeft(left);
        if (left <= 0) stopRecording();
      }, 250);
    } catch {
      stopStream();
      setError('माइक की अनुमति नहीं मिली। नीचे जगह चुनें या लिखें। / Microphone permission was not given. Tap a place or type below.');
    }
  }

  function stopRecording() {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
  }

  async function uploadAndTranscribe(blob: Blob) {
    setBusy(true);
    setProcessingStep(0);
    setPhase('processing');
    try {
      const contentType = blob.type || 'audio/webm';
      const presigned = await voicePresign(contentType);
      const upload = await fetch(presigned.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': contentType },
        body: blob,
      });
      if (!upload.ok) throw new Error('आवाज़ भेजी नहीं जा सकी। फिर कोशिश करें। / The recording could not be uploaded. Please try again.');
      await startVoiceJob(presigned.jobId, presigned.objectKey);
      const deadline = Date.now() + 90_000;
      for (;;) {
        await sleep(800);
        const job = await getVoiceJob(presigned.jobId);
        if (job.status === 'COMPLETED') {
          setProcessingStep(2);
          applyInterpretation(job.interpretation, true);
          break;
        }
        if (job.status === 'FAILED') {
          throw new Error(job.message || 'आवाज़ समझ नहीं आई। फिर बोलें या लिखें। / We could not understand the recording. Please speak again or type.');
        }
        setProcessingStep(1);
        if (Date.now() > deadline) {
          throw new Error('बहुत देर हो गई। फिर बोलें या नीचे लिखें। / That took too long. Please speak again or type below.');
        }
      }
    } catch (err) {
      setPhase('home');
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function confirmAndSearch() {
    if (!confirm?.landmark || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await listShelters(confirm.landmark.lat, confirm.landmark.lng, confirm.section, confirm.beds);
      setShelters(result.shelters);
      setSelectedIndex(0);
      attemptIdRef.current = null;
      setPhase('result');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function spokenConfirmation(state: ConfirmedState): string {
    const spokenCode = state.displayCode.replace('-', ' ').split('').join(' ');
    return `${state.shelter.nameHi} में ${state.beds} बिस्तर आपके लिए रखे गए हैं। आपका कोड ${spokenCode} है। कृपया 45 मिनट के अंदर पहुँचें। ${state.directionsHi}`;
  }

  async function playConfirmation(state: ConfirmedState) {
    const text = spokenConfirmation(state);
    setSpeaking(true);
    try {
      const audio = await speak(text, 'hi');
      if (audio) {
        const player = new Audio(`data:${audio.contentType};base64,${audio.audioBase64}`);
        await player.play();
      } else if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'hi-IN';
        utterance.rate = 0.92;
        window.speechSynthesis.speak(utterance);
      }
    } catch {
      // Autoplay may be blocked; the replay button remains available and
      // every spoken element is also shown as text.
    } finally {
      setSpeaking(false);
    }
  }

  async function holdShelter(target: RankedShelter, holdSection: Section, holdBeds: number) {
    if (busy) return;
    setBusy(true);
    setError('');
    if (!attemptIdRef.current) attemptIdRef.current = window.crypto.randomUUID();
    try {
      const result = await createHold({
        shelterId: target.shelterId,
        section: holdSection,
        beds: holdBeds,
        clientRequestId: attemptIdRef.current,
        language: 'hi',
      });
      const state: ConfirmedState = {
        code: result.code,
        displayCode: result.displayCode,
        expiresAtMs: result.expiresAtMs,
        shelter: result.shelter,
        section: holdSection,
        beds: holdBeds,
        directionsHi: result.directionsHi,
        directionsEn: result.directionsEn,
        distanceKm: target.distanceKm,
        walkingMinutes: target.walkingMinutes,
      };
      attemptIdRef.current = null;
      setConfirmed(state);
      setRefused(null);
      setNowMs(Date.now());
      setPhase('confirmed');
      try { window.localStorage.setItem(ACTIVE_HOLD_KEY, JSON.stringify(state)); } catch { /* ignore */ }
      void playConfirmation(state);
    } catch (err) {
      attemptIdRef.current = null;
      if (err instanceof InsufficientBedsClientError) {
        setRefused({
          attemptedNameHi: target.nameHi,
          attemptedName: target.name,
          alternatives: err.alternatives,
          section: holdSection,
          beds: holdBeds,
        });
        setPhase('refused');
        if ('speechSynthesis' in window) {
          const utterance = new SpeechSynthesisUtterance('माफ़ कीजिए, वहाँ के बिस्तर अभी भर गए। दूसरा बसेरा दिखा रहे हैं।');
          utterance.lang = 'hi-IN';
          window.speechSynthesis.speak(utterance);
        }
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  }

  async function releaseBed() {
    if (!confirmed || busy) return;
    setBusy(true);
    try {
      await cancelHold(confirmed.code);
      window.localStorage.removeItem(ACTIVE_HOLD_KEY);
      setConfirmed(null);
      goHome('बिस्तर छोड़ दिया गया। / Bed released.');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const fitting = shelters
    .filter((s) => s.fitsParty && shelterAvail(s) >= (confirm?.beds ?? beds))
    .slice(0, 3);
  const recommended = fitting.length > 0 ? fitting[selectedIndex % fitting.length] : undefined;
  const nearestFull = shelters
    .filter((s) => s.offered && !s.fitsParty)
    .sort((a, b) => a.distanceKm - b.distanceKm)[0];
  const nearestUnconfirmed = shelters
    .filter((s) => s.fitsParty && !s.confirmed && s.shelterId !== recommended?.shelterId)
    .sort((a, b) => a.distanceKm - b.distanceKm)[0];
  const expired = confirmed !== null && confirmed.expiresAtMs <= nowMs;

  return (
    <main className="page seeker-page">
      <header className="app-header">
        <div className="brand">
          <span className="brand-moon" aria-hidden="true">☾</span>
          <div>
            <h1>रात भर <span className="brand-en">Raat Bhar</span></h1>
            <p>भरे हुए बसेरे तक मत चलिए • Do not walk to a full shelter</p>
          </div>
        </div>
        {IS_DEMO_MODE && (
          <p className="demo-banner">डेमो मोड — ब्राउज़र का डेटा, AWS नहीं • Demo mode — in-browser data, not AWS</p>
        )}
      </header>

      {notice && <p className="notice" role="status">{notice}</p>}
      {error && <p className="error-box" role="alert">{error}</p>}

      {phase === 'home' && (
        <section aria-label="Find a bed">
          <h2 className="hero-prompt">आप कहाँ हैं? बोलिए</h2>
          <p className="hero-sub">Where are you? Speak</p>
          <button type="button" className="mic-button" onClick={() => void startRecording()} disabled={busy} aria-label="बोलिए / Speak">
            <span className="mic-icon" aria-hidden="true">🎙</span>
            <span>बोलिए</span>
            <span className="mic-en">Speak</span>
          </button>
          {IS_DEMO_MODE && (
            <p className="hint">डेमो में माइक से सुनीता का नमूना वाक्य चलेगा। / In demo mode the mic uses Sunita's sample sentence.</p>
          )}
          <SectionChips value={section} onChange={setSection} />
          <BedsStepper value={beds} onChange={setBeds} />
          <h3 className="section-title">या जगह चुनिए <span className="en">Or tap a place</span></h3>
          <div className="landmark-row">
            {LANDMARK_CHIPS.map((chip) => (
              <button key={chip} type="button" className="landmark-chip" disabled={busy} onClick={() => void submitText(chip)}>
                📍 {chip}
              </button>
            ))}
          </div>
          <form
            className="type-form"
            onSubmit={(event) => { event.preventDefault(); void submitText(typed); }}
          >
            <label htmlFor="typed-place">या लिखिए <span className="en">Or type — Hindi or Hinglish</span></label>
            <div className="type-row">
              <input
                id="typed-place"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                placeholder="जैसे: नई दिल्ली स्टेशन, दो बच्चे"
                autoComplete="off"
              />
              <button type="submit" className="primary-button" disabled={busy || !typed.trim()}>
                खोजिए<br /><span className="en">Search</span>
              </button>
            </div>
          </form>
        </section>
      )}

      {phase === 'recording' && (
        <section className="center-screen" aria-live="polite">
          <div className="recording-pulse" aria-hidden="true">🎙</div>
          <h2>सुन रहे हैं… {recordSecondsLeft}</h2>
          <p className="en">Listening… speak now</p>
          <button type="button" className="giant-button danger-button" onClick={stopRecording}>
            रुकिए • Stop
          </button>
        </section>
      )}

      {phase === 'processing' && (
        <section className="center-screen" aria-live="polite">
          <h2>एक मिनट…</h2>
          <p className="en">One moment…</p>
          <ol className="processing-steps">
            {PROCESSING_STEPS.map((step, index) => (
              <li key={step.en} className={index < processingStep ? 'step-done' : index === processingStep ? 'step-active' : 'step-waiting'}>
                <span aria-hidden="true">{index < processingStep ? '✓' : index === processingStep ? '…' : '○'}</span>
                {step.hi} <span className="en">{step.en}</span>
              </li>
            ))}
          </ol>
          {transcript && <p className="transcript">“{transcript}”</p>}
        </section>
      )}

      {phase === 'confirm' && confirm && (
        <section aria-label="Confirm understanding">
          <h2 className="screen-title">क्या हमने सही समझा?</h2>
          <p className="screen-sub">Did we understand correctly?</p>
          {transcript && <p className="transcript">आपने कहा / You said: “{transcript}”</p>}
          <div className="confirm-card">
            <p className="confirm-line">
              📍 {confirm.landmark ? confirm.landmark.nameHi : 'जगह पक्की नहीं है'}
              {confirm.landmark && <span className="en"> {confirm.landmark.name}</span>}
            </p>
            <p className="confirm-line">
              {SECTION_META[confirm.section].icon} {SECTION_META[confirm.section].hi} • {confirm.beds} बिस्तर
              <span className="en"> {SECTION_META[confirm.section].en} • {confirm.beds} bed{confirm.beds === 1 ? '' : 's'}</span>
            </p>
          </div>
          {(!confirm.landmark || confirm.interpretation.confidence < 0.78) && confirm.interpretation.candidateLandmarks.length > 0 && (
            <div>
              <h3 className="section-title">आप कहाँ हैं? चुनिए <span className="en">Which place?</span></h3>
              <div className="landmark-row">
                {confirm.interpretation.candidateLandmarks.map((candidate) => (
                  <button
                    key={`${candidate.shelterId}-${candidate.nameHi}`}
                    type="button"
                    className={confirm.landmark?.nameHi === candidate.nameHi ? 'landmark-chip chip-selected' : 'landmark-chip'}
                    onClick={() => setConfirm({ ...confirm, landmark: candidate })}
                  >
                    📍 {candidate.nameHi} <span className="chip-en">{candidate.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <SectionChips
            value={confirm.section}
            onChange={(next) => { setConfirm({ ...confirm, section: next }); setSection(next); }}
          />
          <BedsStepper
            value={confirm.beds}
            onChange={(next) => { setConfirm({ ...confirm, beds: next }); setBeds(next); }}
          />
          <button type="button" className="giant-button" disabled={!confirm.landmark || busy} onClick={() => void confirmAndSearch()}>
            हाँ, सही है ✓<br /><span className="en">Yes, that's right</span>
          </button>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => goHome()}>
            फिर से बोलिए • Say again
          </button>
        </section>
      )}

      {phase === 'result' && confirm && (
        <section aria-label="Shelter results">
          <h2 className="screen-title">
            {confirm.landmark?.nameHi} के पास {SECTION_META[confirm.section].hi} बिस्तर
          </h2>
          <p className="screen-sub">
            {SECTION_META[confirm.section].en} beds near {confirm.landmark?.name} • {confirm.beds} bed{confirm.beds === 1 ? '' : 's'} • दूरी लगभग है / distances approximate
          </p>
          {recommended ? (
            <article className="recommended-card">
              <p className="recommended-label">★ सबसे अच्छा • Recommended</p>
              <h3>{recommended.nameHi}</h3>
              <p className="en shelter-en-name">{recommended.name}</p>
              <p className="shelter-facts">
                📍 {formatDistance(recommended.distanceKm)} • पैदल लगभग {recommended.walkingMinutes} मिनट
                <span className="en"> approx. {recommended.distanceKm.toFixed(1)} km • about {recommended.walkingMinutes} min walk</span>
              </p>
              <p className="beds-free">
                🛏 {shelterAvail(recommended)} बिस्तर खाली <span className="en">{shelterAvail(recommended)} beds free</span>
              </p>
              <FreshnessBadge confirmed={recommended.confirmed} minutesSinceUpdate={recommended.minutesSinceUpdate} />
              {!recommended.confirmed && (
                <p className="hint">जानकारी पुरानी है, फिर भी बिस्तर रखा जा सकता है। / The count is old, but you can still hold a bed.</p>
              )}
              <button
                type="button"
                className="giant-button hold-button"
                disabled={busy}
                onClick={() => void holdShelter(recommended, confirm.section, confirm.beds)}
              >
                {busy ? 'रख रहे हैं…' : `${confirm.beds} बिस्तर रखिए`}
                <span className="en">Hold {confirm.beds} bed{confirm.beds === 1 ? '' : 's'} for 45 minutes</span>
              </button>
              {fitting.length > 1 && (
                <div className="see-another">
                  <button type="button" className="secondary-button" disabled={busy} onClick={() => setSelectedIndex((i) => i + 1)}>
                    दूसरा बसेरा देखिए • See another ({(selectedIndex % fitting.length) + 1}/{Math.min(3, fitting.length)})
                  </button>
                  <div className="landmark-row">
                    {fitting.slice(0, 3).map((shelter, index) => (
                      <button
                        key={shelter.shelterId}
                        type="button"
                        className={shelter.shelterId === recommended.shelterId ? 'landmark-chip chip-selected' : 'landmark-chip'}
                        onClick={() => setSelectedIndex(index)}
                      >
                        {shelter.nameHi} • {shelter.distanceKm.toFixed(1)} km
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </article>
          ) : (
            <div className="empty-card">
              <h3>पास में {confirm.beds} {SECTION_META[confirm.section].hi} बिस्तर एक साथ खाली नहीं हैं</h3>
              <p className="en">No nearby shelter has {confirm.beds} {SECTION_META[confirm.section].en} beds free together. Try fewer beds or another place.</p>
            </div>
          )}

          {nearestFull && (
            <article className="explain-card explain-full">
              <h3>✕ सबसे पास का भरा बसेरा • Nearest full shelter</h3>
              <p><strong>{nearestFull.nameHi}</strong> <span className="en">{nearestFull.name}</span></p>
              <p>
                {formatDistance(nearestFull.distanceKm)} • {SECTION_META[confirm.section].hi} बिस्तर खाली: {sectionCounters(nearestFull, confirm.section).avail}
                <span className="en"> — not enough for {confirm.beds}, so we do not send you there.</span>
              </p>
              <FreshnessBadge confirmed={nearestFull.confirmed} minutesSinceUpdate={nearestFull.minutesSinceUpdate} />
            </article>
          )}

          {nearestUnconfirmed && (
            <article className="explain-card explain-unconfirmed">
              <h3>⚠ पास है, पर जानकारी पुरानी है • Closer, but unconfirmed</h3>
              <p><strong>{nearestUnconfirmed.nameHi}</strong> <span className="en">{nearestUnconfirmed.name}</span></p>
              <p>
                {formatDistance(nearestUnconfirmed.distanceKm)} • 🛏 {shelterAvail(nearestUnconfirmed)} बिस्तर बताए गए थे
                <span className="en"> — ranked after confirmed shelters because its count is old. It can still be held.</span>
              </p>
              <FreshnessBadge confirmed={false} minutesSinceUpdate={nearestUnconfirmed.minutesSinceUpdate} />
              <button
                type="button"
                className="secondary-button unconfirmed-hold"
                disabled={busy}
                onClick={() => void holdShelter(nearestUnconfirmed, confirm.section, confirm.beds)}
              >
                फिर भी यहाँ रखिए • Hold here anyway
              </button>
            </article>
          )}

          <button type="button" className="secondary-button" disabled={busy} onClick={() => goHome()}>
            ← शुरू से • Start again
          </button>
        </section>
      )}

      {phase === 'refused' && refused && (
        <section aria-label="Beds just filled">
          <div className="refused-card">
            <h2>माफ़ कीजिए — बिस्तर अभी भर गए</h2>
            <p className="en">Sorry — those beds just filled. We have not promised them to you.</p>
            <p>{refused.attemptedNameHi} <span className="en">{refused.attemptedName}</span> में अब {refused.beds} {SECTION_META[refused.section].hi} बिस्तर खाली नहीं हैं।</p>
          </div>
          {refused.alternatives[0] ? (
            <article className="recommended-card">
              <p className="recommended-label">दूसरा विकल्प • Alternative</p>
              <h3>{refused.alternatives[0].nameHi}</h3>
              <p className="en shelter-en-name">{refused.alternatives[0].name}</p>
              <p className="shelter-facts">
                📍 {formatDistance(refused.alternatives[0].distanceKm)} • पैदल लगभग {refused.alternatives[0].walkingMinutes} मिनट
              </p>
              <p className="beds-free">🛏 {shelterAvail(refused.alternatives[0])} बिस्तर खाली</p>
              <FreshnessBadge confirmed={refused.alternatives[0].confirmed} minutesSinceUpdate={refused.alternatives[0].minutesSinceUpdate} />
              <p className="hint">यह बिस्तर अभी रखा नहीं गया है। रखने के लिए नीचे दबाइए। / Nothing is held yet. Tap below to hold this shelter.</p>
              <button
                type="button"
                className="giant-button hold-button"
                disabled={busy}
                onClick={() => void holdShelter(refused.alternatives[0]!, refused.section, refused.beds)}
              >
                हाँ, यहाँ {refused.beds} बिस्तर रखिए
                <span className="en">Yes, hold {refused.beds} beds here</span>
              </button>
              {refused.alternatives.length > 1 && (
                <div className="landmark-row">
                  {refused.alternatives.slice(1, 4).map((alternative) => (
                    <button
                      key={alternative.shelterId}
                      type="button"
                      className="landmark-chip"
                      disabled={busy}
                      onClick={() => setRefused({ ...refused, alternatives: [alternative, ...refused.alternatives.filter((a) => a.shelterId !== alternative.shelterId)] })}
                    >
                      {alternative.nameHi} • {alternative.distanceKm.toFixed(1)} km{alternative.confirmed ? '' : ' ⚠'}
                    </button>
                  ))}
                </div>
              )}
            </article>
          ) : (
            <div className="empty-card">
              <h3>अभी कोई दूसरा बसेरा नहीं मिला</h3>
              <p className="en">No alternative shelter fits right now. Please start again or ask staff nearby.</p>
            </div>
          )}
          <button type="button" className="secondary-button" disabled={busy} onClick={() => goHome()}>
            ← शुरू से • Start again
          </button>
        </section>
      )}

      {phase === 'confirmed' && confirmed && (
        <section aria-label="Bed held" className="confirmed-screen">
          {expired ? (
            <>
              <h2 className="screen-title">समय ख़त्म हो गया</h2>
              <p className="screen-sub">This hold has expired. Please search again.</p>
              <button
                type="button"
                className="giant-button"
                onClick={() => { window.localStorage.removeItem(ACTIVE_HOLD_KEY); setConfirmed(null); goHome(); }}
              >
                फिर खोजिए • Search again
              </button>
            </>
          ) : (
            <>
              <p className="held-label">✓ बिस्तर रखे गए • Beds held</p>
              <h2>{confirmed.shelter.nameHi}</h2>
              <p className="en shelter-en-name">{confirmed.shelter.name}</p>
              <p className="held-facts">
                {SECTION_META[confirmed.section].icon} {SECTION_META[confirmed.section].hi} • {confirmed.beds} बिस्तर
                {confirmed.distanceKm !== null && <> • {formatDistance(confirmed.distanceKm)}</>}
                {confirmed.walkingMinutes !== null && <> • पैदल लगभग {confirmed.walkingMinutes} मिनट</>}
              </p>
              <p className="code-label">कर्मचारी को यह कोड बताइए • Show this code to staff</p>
              <p className="giant-code" aria-label={`Code ${confirmed.displayCode}`}>{confirmed.displayCode}</p>
              <p className="countdown" aria-live="polite">
                ⏳ {formatCountdown(confirmed.expiresAtMs, nowMs)} बाकी
                <span className="en"> left — reach by {formatClock(confirmed.expiresAtMs)}</span>
              </p>
              <div className="directions-card">
                <h3>🧭 रास्ता • Directions</h3>
                <p>{confirmed.directionsHi}</p>
                <p className="en">{confirmed.directionsEn}</p>
                <p className="address">{confirmed.shelter.address}</p>
              </div>
              <button type="button" className="giant-button" disabled={speaking} onClick={() => void playConfirmation(confirmed)}>
                🔊 फिर सुनिए <span className="en">Hear it again{IS_DEMO_MODE ? ' (demo browser voice)' : ''}</span>
              </button>
              <button type="button" className="secondary-button danger-outline" disabled={busy} onClick={() => void releaseBed()}>
                बिस्तर छोड़िए • Release bed
              </button>
            </>
          )}
        </section>
      )}

      {showDemoPanel && phase !== 'confirmed' && (
        <DemoPanel onReset={() => { window.localStorage.removeItem(ACTIVE_HOLD_KEY); setConfirmed(null); goHome('डेमो डेटा फिर से तैयार है। / Demo data reset.'); }} />
      )}

      <footer className="app-footer">
        <p>डेमो बसेरे • Seeded demo shelters — not real partnerships. दूरी लगभग है। / Distances are approximate.</p>
        <p><a href="/staff/paharganj-mandir">कर्मचारी पेज • Staff page</a></p>
      </footer>
    </main>
  );
}

function DemoPanel(props: { onReset: () => void }) {
  const [secret, setSecret] = useState('');
  const [unlocked, setUnlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [raceResults, setRaceResults] = useState<DemoRaceResult[]>([]);

  async function run(action: 'reset' | 'race') {
    setBusy(true);
    setMessage('');
    try {
      if (action === 'reset') {
        const result = await demoReset(secret);
        setRaceResults([]);
        setMessage(`Reset done — ${result.shelterCount} shelters.`);
        props.onReset();
      } else {
        const result = await demoSimulateRace(secret);
        setRaceResults(result.results);
        setMessage('Race finished. Reset before running it again for a clean result.');
      }
    } catch (err) {
      setMessage(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="demo-panel" aria-label="Demo panel">
      <h2>Demo panel</h2>
      {!unlocked ? (
        <form
          onSubmit={(event) => { event.preventDefault(); if (secret.trim()) setUnlocked(true); }}
          className="demo-secret-form"
        >
          <label htmlFor="demo-secret">Demo secret{IS_DEMO_MODE ? ' (demo mode: enter anything)' : ''}</label>
          <input
            id="demo-secret"
            type="password"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            autoComplete="off"
          />
          <button type="submit" className="secondary-button" disabled={!secret.trim()}>Unlock demo panel</button>
        </form>
      ) : (
        <>
          <div className="demo-actions">
            <button type="button" className="secondary-button" disabled={busy} onClick={() => void run('reset')}>
              Reset demo data
            </button>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => void run('race')}>
              Simulate race
            </button>
          </div>
          <p className="hint">Simulate race sends two competing requests for Ajmeri Gate's 3 family beds. Exactly one should win.</p>
          {raceResults.length > 0 && (
            <ul className="race-results">
              {raceResults.map((result, index) => (
                <li key={index}>
                  Request {index + 1}: {result.statusCode}
                  {result.displayCode && <> — held, code {result.displayCode}</>}
                  {result.reason && <> — refused ({result.reason})</>}
                  {result.alternatives?.[0] && <> — offered {result.alternatives[0].name}</>}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
