/**
 * Race test: two genuinely concurrent POST /holds requests compete for the
 * last 3 family beds at ajmeri-gate. Exactly one must win (201) and the
 * other must be refused (409 INSUFFICIENT_BEDS) with alternatives.
 *
 * Environment:
 *   API_BASE_URL   required. Base URL of the deployed HTTP API
 *                  (RAAT_BHAR_API_BASE_URL or VITE_API_BASE_URL also accepted)
 *   DEMO_SECRET    optional but recommended. When set, the demo is reset via
 *                  POST /demo/reset first so ajmeri-gate starts with exactly
 *                  3 family beds available. Without it the test still runs,
 *                  but leftover state can make the result meaningless.
 *
 * Usage: npm run race-test   (exit code is non-zero on any failure)
 */
import { randomUUID } from 'node:crypto';
import {
  HOLD_CODE_PATTERN,
  HOLD_DURATION_MS,
  type CreateHoldRequest,
  type CreateHoldResponse,
  type DemoResetResponse,
  type GetShelterResponse,
  type InsufficientBedsError,
} from '../shared/contract';

const TARGET_SHELTER_ID = 'ajmeri-gate';
const BEDS = 3;
const EXPIRY_TOLERANCE_MS = 120_000;

interface HttpResult {
  status: number;
  body: unknown;
  rawText: string;
}

interface Check {
  label: string;
  ok: boolean;
  detail: string;
}

function apiBaseUrl(): string | undefined {
  const raw = process.env.API_BASE_URL ?? process.env.RAAT_BHAR_API_BASE_URL ?? process.env.VITE_API_BASE_URL;
  return raw ? raw.replace(/\/+$/, '') : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function requestJson(baseUrl: string, method: string, pathName: string, body?: unknown, headers: Record<string, string> = {}): Promise<HttpResult> {
  const init: RequestInit = {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    signal: AbortSignal.timeout(30_000),
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`${baseUrl}${pathName}`, init);
  const rawText = await response.text();
  let parsed: unknown = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, rawText };
}

async function main(): Promise<void> {
  const checks: Check[] = [];
  const addCheck = (label: string, ok: boolean, detail: string): void => {
    checks.push({ label, ok, detail });
  };
  const baseUrl = apiBaseUrl();
  if (!baseUrl) {
    console.error('RACE TEST FAILED: API_BASE_URL is not set. Set it to the deployed HTTP API base URL and re-run: npm run race-test');
    process.exitCode = 1;
    return;
  }
  const demoSecret = process.env.DEMO_SECRET ?? process.env.RAAT_BHAR_DEMO_SECRET;
  let resetDone = false;
  if (demoSecret) {
    const reset = await requestJson(baseUrl, 'POST', '/demo/reset', {}, { 'x-demo-secret': demoSecret });
    const resetBody = isRecord(reset.body) ? (reset.body as Partial<DemoResetResponse>) : {};
    resetDone = reset.status === 200 && resetBody.ok === true;
    addCheck('demo reset before race', resetDone, `HTTP ${reset.status} ${reset.rawText.slice(0, 200)}`);
    if (!resetDone) {
      report(checks);
      process.exitCode = 1;
      return;
    }
  } else {
    console.warn('DEMO_SECRET is not set; skipping demo reset. The race assumes ajmeri-gate currently has exactly 3 family beds available.');
  }
  const runId = randomUUID();
  const makeRequest = (index: number): CreateHoldRequest => ({
    shelterId: TARGET_SHELTER_ID,
    section: 'family',
    beds: BEDS,
    clientRequestId: `race-test-${runId}-${index}`,
    language: 'hi',
  });
  const startedAtMs = Date.now();
  // Both fetches are started before either is awaited, so the requests are
  // genuinely concurrent rather than sequential.
  const pending = [0, 1].map((index) => requestJson(baseUrl, 'POST', '/holds', makeRequest(index)));
  const results = await Promise.all(pending);
  const winners = results.filter((r) => r.status === 201);
  const losers = results.filter((r) => r.status === 409);
  addCheck('exactly one 201 and one 409', winners.length === 1 && losers.length === 1, `statuses were ${results.map((r) => r.status).join(' and ')}`);
  const winner = winners[0];
  if (winner && isRecord(winner.body)) {
    const body = winner.body as Partial<CreateHoldResponse>;
    addCheck('winner displayCode matches RB-XXXXX', typeof body.displayCode === 'string' && HOLD_CODE_PATTERN.test(body.displayCode), `displayCode=${String(body.displayCode)}`);
    const expectedExpiry = startedAtMs + HOLD_DURATION_MS;
    addCheck('winner expiresAtMs is about 45 minutes out', typeof body.expiresAtMs === 'number' && Math.abs(body.expiresAtMs - expectedExpiry) <= EXPIRY_TOLERANCE_MS, `expiresAtMs=${String(body.expiresAtMs)} expected near ${expectedExpiry}`);
    addCheck('winner shelter is ajmeri-gate', body.shelter?.shelterId === TARGET_SHELTER_ID, `shelterId=${String(body.shelter?.shelterId)}`);
  } else {
    addCheck('winner body present', false, winner ? winner.rawText.slice(0, 200) : 'no 201 response');
  }
  const loser = losers[0];
  if (loser && isRecord(loser.body)) {
    const body = loser.body as Partial<InsufficientBedsError>;
    const reason = body.reason ?? body.error?.code;
    addCheck('loser reason is INSUFFICIENT_BEDS', reason === 'INSUFFICIENT_BEDS', `reason=${String(reason)}`);
    const alternatives = Array.isArray(body.alternatives) ? body.alternatives : [];
    addCheck('loser received alternatives', alternatives.length >= 1, `alternatives=${alternatives.map((a) => a.shelterId).join(', ') || 'none'}`);
    addCheck('alternatives include sadar-bazaar', alternatives.some((a) => a.shelterId === 'sadar-bazaar'), `alternatives=${alternatives.map((a) => a.shelterId).join(', ') || 'none'}`);
    addCheck('every alternative fits the party', alternatives.every((a) => a.fitsParty !== false), 'alternatives must all fit 3 family beds');
  } else {
    addCheck('loser body present', false, loser ? loser.rawText.slice(0, 200) : 'no 409 response');
  }
  if (resetDone) {
    const shelterResult = await requestJson(baseUrl, 'GET', `/shelters/${TARGET_SHELTER_ID}`);
    const shelterBody = isRecord(shelterResult.body) ? (shelterResult.body as Partial<GetShelterResponse>) : {};
    const shelter = shelterBody.shelter;
    addCheck('ajmeri-gate family beds moved avail 3 to 0 and held 0 to 3', shelter?.familyAvail === 0 && shelter?.familyHeld === 3, `familyAvail=${String(shelter?.familyAvail)} familyHeld=${String(shelter?.familyHeld)}`);
    addCheck('ajmeri-gate family invariant holds', shelter !== undefined && shelter.familyAvail + shelter.familyHeld + shelter.familyHeadroom === shelter.familyCap, 'avail + held + headroom must equal cap');
  }
  report(checks);
  if (checks.some((c) => !c.ok)) process.exitCode = 1;
}

function report(checks: Check[]): void {
  for (const check of checks) {
    console.log(`${check.ok ? 'PASS' : 'FAIL'}  ${check.label} — ${check.detail}`);
  }
  if (checks.every((c) => c.ok)) {
    console.log('RACE TEST PASSED: exactly one concurrent hold won the last 3 family beds at ajmeri-gate, and the other was refused with alternatives.');
  } else {
    console.error('RACE TEST FAILED: see FAIL lines above.');
  }
}

main().catch((error: unknown) => {
  console.error(`RACE TEST FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
