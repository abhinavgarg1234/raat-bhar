import seedData from '../../../../data/shelters.json';
import type {
  CreateHoldRequest,
  CreateHoldResponse,
  DemoRaceResult,
  DemoResetResponse,
  DemoSimulateRaceResponse,
  GetHoldResponse,
  Hold,
  InterpretTextResponse,
  LandmarkCandidate,
  ListSheltersResponse,
  RankedShelter,
  Section,
  Shelter,
  ShelterSeed,
  StaffCheckInResponse,
  StaffHoldsResponse,
  StaffShelterResponse,
  VoiceInterpretation,
} from '../../../../shared/contract';
import {
  HOLD_CODE_ALPHABET,
  HOLD_DURATION_MS,
  allSectionCounters,
  displayHoldCode,
  isConfirmed,
  normalizeHoldCode,
  sectionCounters,
} from '../../../../shared/contract';

/**
 * In-browser demo engine. Used only when VITE_API_BASE_URL is unset, and
 * always labelled in the UI as demo mode. It implements the same contract
 * from data/shelters.json so the Sunita story can be tested locally.
 * It is not AWS and makes no claim to be.
 */

const STORAGE_KEY = 'raat-bhar-demo-state-v1';
const seeds = seedData as unknown as ShelterSeed[];

export class InsufficientBedsClientError extends Error {
  readonly status = 409;
  readonly alternatives: RankedShelter[];
  constructor(alternatives: RankedShelter[]) {
    super('INSUFFICIENT_BEDS');
    this.name = 'InsufficientBedsClientError';
    this.alternatives = alternatives;
  }
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

interface DemoState {
  shelters: Shelter[];
  holds: Hold[];
  resetAtMs: number;
}

function seedState(nowMs: number): DemoState {
  return {
    resetAtMs: nowMs,
    holds: [],
    shelters: seeds.map((seed) => {
      const { lastStaffUpdateMinutesAgo, ...rest } = seed;
      return {
        ...rest,
        lastStaffUpdateAtMs: nowMs - lastStaffUpdateMinutesAgo * 60_000,
        sections: allSectionCounters(seed),
      };
    }),
  };
}

function syncSections(shelter: Shelter): Shelter {
  shelter.sections = allSectionCounters(shelter);
  return shelter;
}

function adjustFlat(shelter: Shelter, section: Section, availDelta: number, heldDelta: number, headroomDelta: number): void {
  switch (section) {
    case 'general':
      shelter.generalAvail += availDelta; shelter.generalHeld += heldDelta; shelter.generalHeadroom += headroomDelta; break;
    case 'women':
      shelter.womenAvail += availDelta; shelter.womenHeld += heldDelta; shelter.womenHeadroom += headroomDelta; break;
    case 'family':
      shelter.familyAvail += availDelta; shelter.familyHeld += heldDelta; shelter.familyHeadroom += headroomDelta; break;
    case 'wheelchair':
      shelter.wheelchairAvail += availDelta; shelter.wheelchairHeld += heldDelta; shelter.wheelchairHeadroom += headroomDelta; break;
  }
  syncSections(shelter);
}

function sweepExpired(state: DemoState, nowMs: number): boolean {
  let changed = false;
  for (const hold of state.holds) {
    if (hold.status === 'ACTIVE' && hold.expiresAtMs <= nowMs) {
      hold.status = 'EXPIRED';
      const shelter = state.shelters.find((s) => s.shelterId === hold.shelterId);
      if (shelter && sectionCounters(shelter, hold.section).held >= hold.beds) {
        adjustFlat(shelter, hold.section, hold.beds, -hold.beds, 0);
      }
      changed = true;
    }
  }
  return changed;
}

function loadState(): DemoState {
  const nowMs = Date.now();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as DemoState;
      if (Array.isArray(parsed.shelters) && Array.isArray(parsed.holds) && parsed.shelters.length > 0) {
        if (sweepExpired(parsed, nowMs)) saveState(parsed);
        return parsed;
      }
    }
  } catch {
    // Corrupt demo state falls through to a fresh seed.
  }
  const fresh = seedState(nowMs);
  saveState(fresh);
  return fresh;
}

function saveState(state: DemoState): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage may be unavailable; demo still works for this page load via callers' copies.
  }
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const earthKm = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * earthKm * Math.asin(Math.sqrt(a));
}

export function rankShelters(
  shelters: Shelter[],
  lat: number,
  lng: number,
  section: Section,
  beds: number,
  nowMs: number,
): RankedShelter[] {
  const ranked = shelters.map((shelter): RankedShelter => {
    const counters = sectionCounters(shelter, section);
    const distanceKm = haversineKm(lat, lng, shelter.lat, shelter.lng);
    return {
      ...shelter,
      sections: allSectionCounters(shelter),
      section,
      beds,
      distanceKm,
      walkingMinutes: Math.max(1, Math.round((distanceKm / 4.5) * 60)),
      confirmed: isConfirmed(shelter.lastStaffUpdateAtMs, nowMs),
      minutesSinceUpdate: Math.max(0, (nowMs - shelter.lastStaffUpdateAtMs) / 60_000),
      fitsParty: counters.cap > 0 && counters.avail >= beds,
      offered: counters.cap > 0,
    };
  });
  const category = (s: RankedShelter): number => {
    if (s.fitsParty && s.confirmed) return 0;
    if (s.fitsParty && !s.confirmed) return 1;
    if (s.offered) return 2;
    return 3;
  };
  ranked.sort((a, b) => category(a) - category(b) || a.distanceKm - b.distanceKm);
  return ranked;
}

function findShelter(state: DemoState, shelterId: string): Shelter {
  const shelter = state.shelters.find((s) => s.shelterId === shelterId);
  if (!shelter) throw new ApiClientError(404, 'NOT_FOUND', `Shelter not found: ${shelterId}`);
  return shelter;
}

function generateCode(state: DemoState): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let code = '';
    const bytes = new Uint8Array(5);
    window.crypto.getRandomValues(bytes);
    for (const byte of bytes) code += HOLD_CODE_ALPHABET.charAt(byte % HOLD_CODE_ALPHABET.length);
    if (!state.holds.some((h) => h.code === code)) return code;
  }
  throw new ApiClientError(500, 'INTERNAL_ERROR', 'Could not generate a hold code');
}

function alternativesFor(state: DemoState, origin: Shelter, section: Section, beds: number): RankedShelter[] {
  return rankShelters(state.shelters, origin.lat, origin.lng, section, beds, Date.now()).filter(
    (s) => s.fitsParty && s.shelterId !== origin.shelterId,
  );
}

export const demoApi = {
  listShelters(lat: number, lng: number, section: Section, beds: number): ListSheltersResponse {
    const state = loadState();
    const nowMs = Date.now();
    return { shelters: rankShelters(state.shelters, lat, lng, section, beds, nowMs), generatedAtMs: nowMs };
  },

  getShelter(shelterId: string): { shelter: Shelter } {
    const state = loadState();
    return { shelter: syncSections(findShelter(state, shelterId)) };
  },

  createHold(request: CreateHoldRequest): CreateHoldResponse {
    const state = loadState();
    const existing = state.holds.find((h) => h.clientRequestId === request.clientRequestId && h.status === 'ACTIVE');
    if (existing) {
      const shelter = findShelter(state, existing.shelterId);
      return {
        code: existing.code,
        displayCode: existing.displayCode,
        expiresAtMs: existing.expiresAtMs,
        shelter: syncSections(shelter),
        directionsHi: shelter.directionsHi,
        directionsEn: shelter.directionsEn,
      };
    }
    const shelter = findShelter(state, request.shelterId);
    const counters = sectionCounters(shelter, request.section);
    // Atomic in the browser demo: check and decrement happen in one
    // synchronous step against the latest stored state, mirroring the
    // DynamoDB transaction's condition on avail >= beds.
    if (counters.cap === 0 || counters.avail < request.beds) {
      throw new InsufficientBedsClientError(alternativesFor(state, shelter, request.section, request.beds));
    }
    adjustFlat(shelter, request.section, -request.beds, request.beds, 0);
    const nowMs = Date.now();
    const code = generateCode(state);
    const hold: Hold = {
      code,
      displayCode: displayHoldCode(code),
      shelterId: shelter.shelterId,
      section: request.section,
      beds: request.beds,
      status: 'ACTIVE',
      createdAtMs: nowMs,
      expiresAtMs: nowMs + HOLD_DURATION_MS,
      language: request.language,
      clientRequestId: request.clientRequestId,
    };
    state.holds.push(hold);
    saveState(state);
    return {
      code,
      displayCode: hold.displayCode,
      expiresAtMs: hold.expiresAtMs,
      shelter: syncSections(shelter),
      directionsHi: shelter.directionsHi,
      directionsEn: shelter.directionsEn,
    };
  },

  getHold(codeInput: string): GetHoldResponse {
    const state = loadState();
    const code = normalizeHoldCode(codeInput);
    const hold = state.holds.find((h) => h.code === code);
    if (!hold) throw new ApiClientError(404, 'NOT_FOUND', 'Hold not found');
    const shelter = findShelter(state, hold.shelterId);
    return { hold, shelter: syncSections(shelter), directionsHi: shelter.directionsHi, directionsEn: shelter.directionsEn };
  },

  cancelHold(codeInput: string): { hold: Hold } {
    const state = loadState();
    const code = normalizeHoldCode(codeInput);
    const hold = state.holds.find((h) => h.code === code);
    if (!hold) throw new ApiClientError(404, 'NOT_FOUND', 'Hold not found');
    if (hold.status !== 'ACTIVE') throw new ApiClientError(409, 'HOLD_NOT_ACTIVE', 'Hold is not active');
    hold.status = 'CANCELLED';
    const shelter = findShelter(state, hold.shelterId);
    if (sectionCounters(shelter, hold.section).held >= hold.beds) {
      adjustFlat(shelter, hold.section, hold.beds, -hold.beds, 0);
    }
    saveState(state);
    return { hold };
  },

  staffAdjust(shelterId: string, pin: string, section: Section, delta: 1 | -1): StaffShelterResponse {
    requireDemoPin(pin);
    const state = loadState();
    const shelter = findShelter(state, shelterId);
    const counters = sectionCounters(shelter, section);
    if (delta === -1) {
      if (counters.avail < 1) throw new ApiClientError(409, 'CONFLICT', 'No available bed to mark taken');
      adjustFlat(shelter, section, -1, 0, 1);
    } else {
      if (counters.headroom < 1) throw new ApiClientError(409, 'CONFLICT', 'No occupied bed to free');
      adjustFlat(shelter, section, 1, 0, -1);
    }
    shelter.lastStaffUpdateAtMs = Date.now();
    saveState(state);
    return { shelter: syncSections(shelter) };
  },

  staffConfirmCounts(shelterId: string, pin: string): StaffShelterResponse {
    requireDemoPin(pin);
    const state = loadState();
    const shelter = findShelter(state, shelterId);
    shelter.lastStaffUpdateAtMs = Date.now();
    saveState(state);
    return { shelter: syncSections(shelter) };
  },

  staffHolds(shelterId: string, pin: string): StaffHoldsResponse {
    requireDemoPin(pin);
    const state = loadState();
    findShelter(state, shelterId);
    return {
      holds: state.holds
        .filter((h) => h.shelterId === shelterId && h.status === 'ACTIVE')
        .sort((a, b) => a.expiresAtMs - b.expiresAtMs),
    };
  },

  staffCheckIn(codeInput: string, pin: string, shelterId: string): StaffCheckInResponse {
    requireDemoPin(pin);
    const state = loadState();
    const code = normalizeHoldCode(codeInput);
    const hold = state.holds.find((h) => h.code === code);
    if (!hold) throw new ApiClientError(404, 'NOT_FOUND', 'Hold not found');
    if (hold.shelterId !== shelterId) throw new ApiClientError(400, 'BAD_REQUEST', 'Hold belongs to another shelter');
    if (hold.status !== 'ACTIVE') throw new ApiClientError(409, 'HOLD_NOT_ACTIVE', 'Hold is not active');
    const shelter = findShelter(state, shelterId);
    if (sectionCounters(shelter, hold.section).held < hold.beds) {
      throw new ApiClientError(409, 'CONFLICT', 'Held beds are inconsistent');
    }
    adjustFlat(shelter, hold.section, 0, -hold.beds, hold.beds);
    hold.status = 'CHECKED_IN';
    saveState(state);
    return { hold, shelter: syncSections(shelter) };
  },

  demoReset(secret: string): DemoResetResponse {
    requireDemoSecret(secret);
    const nowMs = Date.now();
    const state = seedState(nowMs);
    saveState(state);
    return { ok: true, shelterCount: state.shelters.length, resetAtMs: nowMs };
  },

  demoSimulateRace(secret: string): DemoSimulateRaceResponse {
    requireDemoSecret(secret);
    const results: DemoRaceResult[] = [];
    for (let i = 0; i < 2; i += 1) {
      try {
        const created = demoApi.createHold({
          shelterId: 'ajmeri-gate',
          section: 'family',
          beds: 3,
          clientRequestId: window.crypto.randomUUID(),
          language: 'hi',
        });
        results.push({ statusCode: 201, code: created.code, displayCode: created.displayCode });
      } catch (error) {
        if (error instanceof InsufficientBedsClientError) {
          results.push({ statusCode: 409, reason: 'INSUFFICIENT_BEDS', alternatives: error.alternatives });
        } else {
          throw error;
        }
      }
    }
    return { results };
  },

  interpretText(text: string): InterpretTextResponse {
    const state = loadState();
    const interpretation = interpret(text, state.shelters);
    const origin = interpretation.landmark ?? SPECIAL_LANDMARKS[0]!;
    return {
      interpretation,
      shelters: rankShelters(state.shelters, origin.lat, origin.lng, interpretation.section, interpretation.beds, Date.now()),
    };
  },
};

function requireDemoPin(pin: string): void {
  if (!pin.trim()) throw new ApiClientError(401, 'UNAUTHORIZED', 'PIN required');
}

function requireDemoSecret(secret: string): void {
  if (!secret.trim()) throw new ApiClientError(401, 'UNAUTHORIZED', 'Demo secret required');
}

interface SpecialLandmark extends LandmarkCandidate {}

const SPECIAL_LANDMARKS: SpecialLandmark[] = [
  { shelterId: 'new-delhi-station', name: 'New Delhi Station', nameHi: 'नई दिल्ली स्टेशन', area: 'New Delhi Station', lat: 28.6429, lng: 77.2195, matchedAlias: 'नई दिल्ली स्टेशन', confidence: 0.98 },
  { shelterId: 'paharganj', name: 'Paharganj', nameHi: 'पहाड़गंज', area: 'Paharganj', lat: 28.645, lng: 77.214, matchedAlias: 'पहाड़गंज', confidence: 0.9 },
  { shelterId: 'chandni-chowk-area', name: 'Chandni Chowk', nameHi: 'चाँदनी चौक', area: 'Chandni Chowk', lat: 28.6562, lng: 77.2305, matchedAlias: 'चाँदनी चौक', confidence: 0.95 },
  { shelterId: 'kashmere-gate-area', name: 'Kashmere Gate', nameHi: 'कश्मीरी गेट', area: 'Kashmere Gate', lat: 28.6675, lng: 77.2285, matchedAlias: 'कश्मीरी गेट', confidence: 0.95 },
  { shelterId: 'sarai-kale-khan-area', name: 'Sarai Kale Khan', nameHi: 'सराय काले खाँ', area: 'Sarai Kale Khan', lat: 28.5885, lng: 77.257, matchedAlias: 'सराय काले खाँ', confidence: 0.95 },
  { shelterId: 'aiims-area', name: 'AIIMS', nameHi: 'एम्स', area: 'AIIMS', lat: 28.5672, lng: 77.21, matchedAlias: 'एम्स', confidence: 0.95 },
  { shelterId: 'anand-vihar-area', name: 'Anand Vihar', nameHi: 'आनंद विहार', area: 'Anand Vihar', lat: 28.6469, lng: 77.3159, matchedAlias: 'आनंद विहार', confidence: 0.95 },
  { shelterId: 'karol-bagh-area', name: 'Karol Bagh', nameHi: 'करोल बाग़', area: 'Karol Bagh', lat: 28.6514, lng: 77.1907, matchedAlias: 'करोल बाग़', confidence: 0.95 },
  { shelterId: 'rohini-area', name: 'Rohini', nameHi: 'रोहिणी', area: 'Rohini', lat: 28.7056, lng: 77.1174, matchedAlias: 'रोहिणी', confidence: 0.9 },
];

const SPECIAL_ALIASES: Record<string, string[]> = {
  'new-delhi-station': ['नई दिल्ली स्टेशन', 'नई दिल्ली', 'new delhi station', 'new delhi railway station', 'ndls', 'station'],
  paharganj: ['पहाड़गंज', 'paharganj', 'pahadganj'],
  'chandni-chowk-area': ['चाँदनी चौक', 'चांदनी चौक', 'chandni chowk', 'chandni chauk'],
  'kashmere-gate-area': ['कश्मीरी गेट', 'kashmere gate', 'kashmiri gate'],
  'sarai-kale-khan-area': ['सराय काले खाँ', 'सराय काले खान', 'sarai kale khan'],
  'aiims-area': ['एम्स', 'aiims', 'aims delhi'],
  'anand-vihar-area': ['आनंद विहार', 'anand vihar', 'anand bihar'],
  'karol-bagh-area': ['करोल बाग़', 'करोल बाग', 'karol bagh', 'karol bag'],
  'rohini-area': ['रोहिणी', 'rohini'],
};

const NUMBER_WORDS: Record<string, number> = {
  'एक': 1, 'दो': 2, 'तीन': 3, 'चार': 4, 'पाँच': 5, 'पांच': 5, 'छह': 6, 'छः': 6,
  'सात': 7, 'आठ': 8, 'नौ': 9, 'दस': 10,
  ek: 1, do: 2, teen: 3, char: 4, paanch: 5, panch: 5, chhah: 6, saat: 7, aath: 8, nau: 9, das: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[०-९]/g, (d) => String('०१२३४५६७८९'.indexOf(d)))
    .replace(/[.,!?;:'"()|।]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSectionAndBeds(normalized: string): { section: Section; beds: number } {
  let section: Section = 'general';
  if (/व्हीलचेयर|विकलांग|wheelchair|disabled/.test(normalized)) section = 'wheelchair';
  else if (/परिवार|बच्चे|बच्चा|बच्ची|बच्चों|family|bachche|bacche|children|kids/.test(normalized)) section = 'family';
  else if (/महिला|औरत|लड़की|women|woman|mahila|ladies/.test(normalized)) section = 'women';

  const tokens = normalized.split(' ').filter(Boolean);
  let explicitBeds: number | null = null;
  let childrenCount: number | null = null;
  let firstNumber: number | null = null;
  tokens.forEach((token, index) => {
    const value = NUMBER_WORDS[token] ?? (/^\d+$/.test(token) ? Number.parseInt(token, 10) : null);
    if (value === null || value < 1 || value > 20) return;
    if (firstNumber === null) firstNumber = value;
    const next = tokens[index + 1] ?? '';
    if (/बिस्तर|bed|beds/.test(next)) explicitBeds = value;
    if (/बच्चे|बच्चा|बच्ची|बच्चों|children|kids|bachche/.test(next)) childrenCount = value;
  });

  let beds = 1;
  if (explicitBeds !== null) beds = explicitBeds;
  else if (childrenCount !== null) beds = childrenCount + 1; // children plus the adult speaking
  else if (firstNumber !== null) beds = firstNumber;
  else if (section === 'family' && /बच्च/.test(normalized)) beds = 3;
  return { section, beds: Math.min(10, Math.max(1, beds)) };
}

function interpret(text: string, shelters: Shelter[]): VoiceInterpretation {
  const normalized = normalizeText(text);
  const { section, beds } = parseSectionAndBeds(normalized);

  interface Match { candidate: LandmarkCandidate; aliasLength: number; special: boolean }
  const matches: Match[] = [];
  for (const landmark of SPECIAL_LANDMARKS) {
    for (const alias of SPECIAL_ALIASES[landmark.shelterId] ?? []) {
      if (normalized.includes(normalizeText(alias))) {
        matches.push({
          candidate: { ...landmark, matchedAlias: alias, confidence: Math.min(0.98, 0.6 + alias.length / 40) },
          aliasLength: alias.length,
          special: true,
        });
      }
    }
  }
  for (const shelter of shelters) {
    for (const alias of shelter.aliases) {
      if (normalized.includes(normalizeText(alias))) {
        matches.push({
          candidate: {
            shelterId: shelter.shelterId,
            name: shelter.name,
            nameHi: shelter.nameHi,
            area: shelter.area,
            lat: shelter.lat,
            lng: shelter.lng,
            matchedAlias: alias,
            confidence: Math.min(0.97, 0.55 + alias.length / 40),
          },
          aliasLength: alias.length,
          special: false,
        });
      }
    }
  }
  matches.sort((a, b) => b.aliasLength - a.aliasLength || Number(b.special) - Number(a.special));
  const best = matches[0]?.candidate ?? null;

  const candidateLandmarks: LandmarkCandidate[] = [];
  const seen = new Set<string>();
  const pushCandidate = (candidate: LandmarkCandidate) => {
    const key = `${candidate.nameHi}|${candidate.lat}|${candidate.lng}`;
    if (!seen.has(key) && candidateLandmarks.length < 3) {
      seen.add(key);
      candidateLandmarks.push(candidate);
    }
  };
  if (best) pushCandidate(best);
  if (!best || best.confidence < 0.78) {
    for (const match of matches.slice(1)) pushCandidate(match.candidate);
    for (const landmark of SPECIAL_LANDMARKS) pushCandidate({ ...landmark, confidence: 0.35 });
  }

  return {
    transcript: text,
    landmark: best,
    candidateLandmarks,
    section,
    beds,
    confidence: best ? best.confidence : 0.3,
    needsConfirmation: true,
  };
}
