/**
 * Raat Bhar shared contract.
 *
 * This file is the frozen interface between the web app, Lambda services,
 * seed/reset scripts, and the race test. Field names here are authoritative:
 * shelterId, section, beds, clientRequestId, code, and expiresAtMs.
 */

export const HOLD_DURATION_MINUTES = 45 as const;
export const HOLD_DURATION_MS = HOLD_DURATION_MINUTES * 60 * 1000;
export const STALENESS_THRESHOLD_MINUTES = 90 as const;
export const STALENESS_THRESHOLD_MS = STALENESS_THRESHOLD_MINUTES * 60 * 1000;
export const HOLD_CODE_LENGTH = 5 as const;
export const HOLD_CODE_PREFIX = "RB-" as const;
/** Unambiguous alphabet: excludes 0, O, 1, I, and Z. */
export const HOLD_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXY23456789" as const;
export const HOLD_CODE_PATTERN = /^RB-[ABCDEFGHJKLMNPQRSTUVWXY23456789]{5}$/;

export const SECTIONS = ["general", "women", "family", "wheelchair"] as const;
export type Section = (typeof SECTIONS)[number];

export type Language = "hi" | "en";
export type HoldStatus = "ACTIVE" | "CHECKED_IN" | "EXPIRED" | "CANCELLED";

export interface SectionCounters {
  cap: number;
  avail: number;
  held: number;
  /** Occupied beds. Invariant: avail + held + headroom === cap. */
  headroom: number;
}

export type SectionCounterMap = Record<Section, SectionCounters>;

/** Flat DynamoDB/seed counter attributes for all four sections. */
export interface FlatSectionCounters {
  generalCap: number;
  generalAvail: number;
  generalHeld: number;
  generalHeadroom: number;
  womenCap: number;
  womenAvail: number;
  womenHeld: number;
  womenHeadroom: number;
  familyCap: number;
  familyAvail: number;
  familyHeld: number;
  familyHeadroom: number;
  wheelchairCap: number;
  wheelchairAvail: number;
  wheelchairHeld: number;
  wheelchairHeadroom: number;
}

export interface ShelterSeed extends FlatSectionCounters {
  shelterId: string;
  name: string;
  nameHi: string;
  area: string;
  address: string;
  lat: number;
  lng: number;
  aliases: string[];
  directionsHi: string;
  directionsEn: string;
  volunteerEmail: string;
  lastStaffUpdateMinutesAgo: number;
}

export interface Shelter extends FlatSectionCounters {
  shelterId: string;
  name: string;
  nameHi: string;
  area: string;
  address: string;
  lat: number;
  lng: number;
  aliases: string[];
  directionsHi: string;
  directionsEn: string;
  volunteerEmail: string;
  lastStaffUpdateAtMs: number;
  sections: SectionCounterMap;
}

export interface RankedShelter extends Shelter {
  section: Section;
  beds: number;
  /** Haversine distance over seeded coordinates; always labelled approximate in UI. */
  distanceKm: number;
  walkingMinutes: number;
  /** True when staff counts are no older than 90 minutes. */
  confirmed: boolean;
  minutesSinceUpdate: number;
  fitsParty: boolean;
  offered: boolean;
}

export interface Hold {
  /** Five-character code without the RB- display prefix. */
  code: string;
  displayCode: string;
  shelterId: string;
  section: Section;
  beds: number;
  status: HoldStatus;
  createdAtMs: number;
  expiresAtMs: number;
  language: Language;
  clientRequestId: string;
}

export type ApiErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "INSUFFICIENT_BEDS"
  | "HOLD_NOT_ACTIVE"
  | "CONFLICT"
  | "INTERNAL_ERROR";

export interface ApiError {
  error: {
    code: ApiErrorCode;
    message: string;
    retryable?: boolean;
  };
}

export interface InsufficientBedsError extends ApiError {
  error: {
    code: "INSUFFICIENT_BEDS";
    message: string;
    retryable?: false;
  };
  reason: "INSUFFICIENT_BEDS";
  alternatives: RankedShelter[];
}

export interface ListSheltersQuery {
  lat?: number;
  lng?: number;
  section?: Section;
  beds?: number;
}

export interface ListSheltersResponse {
  shelters: RankedShelter[];
  generatedAtMs: number;
}

export interface GetShelterResponse {
  shelter: Shelter;
}

export interface CreateHoldRequest {
  shelterId: string;
  section: Section;
  beds: number;
  clientRequestId: string;
  language: Language;
}

export interface CreateHoldResponse {
  code: string;
  displayCode: string;
  expiresAtMs: number;
  shelter: Shelter;
  directionsHi: string;
  directionsEn: string;
}

export interface GetHoldResponse {
  hold: Hold;
  shelter: Shelter;
  directionsHi: string;
  directionsEn: string;
}

export interface CancelHoldResponse {
  hold: Hold;
}

export interface VoicePresignRequest {
  contentType: string;
}

export interface VoicePresignResponse {
  jobId: string;
  objectKey: string;
  uploadUrl: string;
}

export interface StartVoiceJobRequest {
  jobId: string;
  objectKey: string;
}

export interface StartVoiceJobResponse {
  jobId: string;
  status: "PROCESSING";
}

export interface LandmarkCandidate {
  shelterId: string;
  name: string;
  nameHi: string;
  area: string;
  lat: number;
  lng: number;
  matchedAlias: string;
  confidence: number;
}

export interface VoiceInterpretation {
  transcript: string;
  landmark: LandmarkCandidate | null;
  candidateLandmarks: LandmarkCandidate[];
  section: Section;
  beds: number;
  confidence: number;
  needsConfirmation: true;
}

export type VoiceJobResponse =
  | { jobId: string; status: "PROCESSING" }
  | {
      jobId: string;
      status: "COMPLETED";
      interpretation: VoiceInterpretation;
      shelters: RankedShelter[];
    }
  | { jobId: string; status: "FAILED"; message: string };

export interface InterpretTextRequest {
  text: string;
}

export interface InterpretTextResponse {
  interpretation: VoiceInterpretation;
  shelters: RankedShelter[];
}

export interface SpeakRequest {
  text: string;
  language: Language;
}

export interface SpeakResponse {
  audioBase64: string;
  contentType: "audio/mpeg";
}

export interface StaffAdjustRequest {
  section: Section;
  delta: 1 | -1;
}

export interface StaffShelterResponse {
  shelter: Shelter;
}

export interface StaffHoldsResponse {
  holds: Hold[];
}

export interface StaffCheckInRequest {
  shelterId: string;
}

export interface StaffCheckInResponse {
  hold: Hold;
  shelter: Shelter;
}

export interface DemoResetResponse {
  ok: true;
  shelterCount: number;
  resetAtMs: number;
}

export interface DemoRaceResult {
  statusCode: number;
  code?: string;
  displayCode?: string;
  reason?: "INSUFFICIENT_BEDS";
  alternatives?: RankedShelter[];
}

export interface DemoSimulateRaceResponse {
  results: DemoRaceResult[];
}

export function isSection(value: unknown): value is Section {
  return typeof value === "string" && (SECTIONS as readonly string[]).includes(value);
}

export function displayHoldCode(code: string): string {
  return code.startsWith(HOLD_CODE_PREFIX) ? code : `${HOLD_CODE_PREFIX}${code}`;
}

export function normalizeHoldCode(input: string): string {
  const compact = input.trim().toUpperCase().replace(/\s+/g, "");
  return compact.startsWith(HOLD_CODE_PREFIX) ? compact.slice(HOLD_CODE_PREFIX.length) : compact;
}

export function isHoldCode(input: string): boolean {
  return HOLD_CODE_PATTERN.test(displayHoldCode(normalizeHoldCode(input)));
}

export function sectionCounters(shelter: FlatSectionCounters, section: Section): SectionCounters {
  switch (section) {
    case "general":
      return { cap: shelter.generalCap, avail: shelter.generalAvail, held: shelter.generalHeld, headroom: shelter.generalHeadroom };
    case "women":
      return { cap: shelter.womenCap, avail: shelter.womenAvail, held: shelter.womenHeld, headroom: shelter.womenHeadroom };
    case "family":
      return { cap: shelter.familyCap, avail: shelter.familyAvail, held: shelter.familyHeld, headroom: shelter.familyHeadroom };
    case "wheelchair":
      return { cap: shelter.wheelchairCap, avail: shelter.wheelchairAvail, held: shelter.wheelchairHeld, headroom: shelter.wheelchairHeadroom };
  }
}

export function allSectionCounters(shelter: FlatSectionCounters): SectionCounterMap {
  return {
    general: sectionCounters(shelter, "general"),
    women: sectionCounters(shelter, "women"),
    family: sectionCounters(shelter, "family"),
    wheelchair: sectionCounters(shelter, "wheelchair"),
  };
}

export function isConfirmed(lastStaffUpdateAtMs: number, nowMs: number): boolean {
  return nowMs - lastStaffUpdateAtMs <= STALENESS_THRESHOLD_MS;
}
