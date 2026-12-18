import type { RankedShelter, Section } from '../../../shared/contract';
import { SECTIONS, sectionCounters } from '../../../shared/contract';

export const SECTION_META: Record<Section, { hi: string; en: string; icon: string }> = {
  general: { hi: 'सामान्य', en: 'General', icon: '◉' },
  women: { hi: 'महिला', en: 'Women only', icon: '♀' },
  family: { hi: 'परिवार', en: 'Family', icon: '⌂' },
  wheelchair: { hi: 'व्हीलचेयर', en: 'Wheelchair', icon: '♿' },
};

export function SectionChips(props: {
  value: Section;
  onChange: (section: Section) => void;
  labelHi?: string;
}) {
  return (
    <fieldset className="chip-fieldset">
      <legend>
        {props.labelHi ?? 'किस तरह का बिस्तर चाहिए?'}{' '}
        <span className="en">What kind of bed?</span>
      </legend>
      <div className="chip-row" role="radiogroup" aria-label="Section">
        {SECTIONS.map((section) => {
          const meta = SECTION_META[section];
          const selected = props.value === section;
          return (
            <button
              key={section}
              type="button"
              role="radio"
              aria-checked={selected}
              className={selected ? 'chip chip-selected' : 'chip'}
              onClick={() => props.onChange(section)}
            >
              <span aria-hidden="true">{meta.icon}</span> {meta.hi}
              <span className="chip-en">{meta.en}</span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

export function BedsStepper(props: { value: number; onChange: (beds: number) => void }) {
  return (
    <div className="beds-stepper">
      <div>
        <div className="stepper-label">कितने बिस्तर?</div>
        <div className="en">How many beds?</div>
      </div>
      <div className="stepper-controls">
        <button
          type="button"
          aria-label="एक बिस्तर कम / One bed less"
          disabled={props.value <= 1}
          onClick={() => props.onChange(Math.max(1, props.value - 1))}
        >
          −
        </button>
        <output aria-live="polite">{props.value}</output>
        <button
          type="button"
          aria-label="एक बिस्तर ज़्यादा / One bed more"
          disabled={props.value >= 10}
          onClick={() => props.onChange(Math.min(10, props.value + 1))}
        >
          +
        </button>
      </div>
    </div>
  );
}

export function FreshnessBadge(props: { confirmed: boolean; minutesSinceUpdate: number }) {
  if (props.confirmed) {
    return (
      <span className="badge badge-confirmed">
        ✓ पक्की जानकारी • Confirmed {Math.max(0, Math.round(props.minutesSinceUpdate))} min ago
      </span>
    );
  }
  return (
    <span className="badge badge-unconfirmed">
      ⚠ अपक्की जानकारी • Unconfirmed — {Math.round(props.minutesSinceUpdate)} min old
    </span>
  );
}

export function formatDistance(distanceKm: number): string {
  return distanceKm < 1
    ? `लगभग ${Math.round(distanceKm * 1000)} मीटर`
    : `लगभग ${distanceKm.toFixed(1)} किमी`;
}

export function shelterAvail(shelter: RankedShelter): number {
  return sectionCounters(shelter, shelter.section).avail;
}

export function formatCountdown(expiresAtMs: number, nowMs: number): string {
  const remaining = Math.max(0, expiresAtMs - nowMs);
  const totalSeconds = Math.floor(remaining / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString('hi-IN', { hour: 'numeric', minute: '2-digit' });
}
