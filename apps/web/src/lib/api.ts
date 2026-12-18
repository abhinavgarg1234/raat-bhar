import type {
  CancelHoldResponse,
  CreateHoldRequest,
  CreateHoldResponse,
  DemoResetResponse,
  DemoSimulateRaceResponse,
  GetHoldResponse,
  GetShelterResponse,
  InterpretTextResponse,
  Language,
  ListSheltersResponse,
  RankedShelter,
  Section,
  SpeakResponse,
  StaffCheckInResponse,
  StaffHoldsResponse,
  StaffShelterResponse,
  StartVoiceJobResponse,
  VoiceJobResponse,
  VoicePresignResponse,
} from '../../../../shared/contract';
import { ApiClientError, InsufficientBedsClientError, demoApi } from './demo';

export { ApiClientError, InsufficientBedsClientError };

const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '');

/** True when no API is configured: the clearly labelled in-browser demo. */
export const IS_DEMO_MODE = API_BASE.length === 0;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
  } catch {
    throw new ApiClientError(0, 'NETWORK', 'Network error — please check the connection and try again.');
  }
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!response.ok) {
    const body = data as {
      error?: { code?: string; message?: string };
      reason?: string;
      alternatives?: RankedShelter[];
    } | null;
    if (response.status === 409 && (body?.reason === 'INSUFFICIENT_BEDS' || body?.error?.code === 'INSUFFICIENT_BEDS')) {
      throw new InsufficientBedsClientError(body?.alternatives ?? []);
    }
    throw new ApiClientError(
      response.status,
      body?.error?.code ?? 'INTERNAL_ERROR',
      body?.error?.message ?? `Request failed (${response.status})`,
    );
  }
  return data as T;
}

function post<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    body: JSON.stringify(body),
    ...(headers ? { headers } : {}),
  });
}

export async function listShelters(lat: number, lng: number, section: Section, beds: number): Promise<ListSheltersResponse> {
  if (IS_DEMO_MODE) return demoApi.listShelters(lat, lng, section, beds);
  const params = new URLSearchParams({ lat: String(lat), lng: String(lng), section, beds: String(beds) });
  return request<ListSheltersResponse>(`/shelters?${params.toString()}`);
}

export async function getShelter(shelterId: string): Promise<GetShelterResponse> {
  if (IS_DEMO_MODE) return demoApi.getShelter(shelterId);
  return request<GetShelterResponse>(`/shelters/${encodeURIComponent(shelterId)}`);
}

export async function createHold(body: CreateHoldRequest): Promise<CreateHoldResponse> {
  if (IS_DEMO_MODE) return demoApi.createHold(body);
  return post<CreateHoldResponse>('/holds', body);
}

export async function getHold(code: string): Promise<GetHoldResponse> {
  if (IS_DEMO_MODE) return demoApi.getHold(code);
  return request<GetHoldResponse>(`/holds/${encodeURIComponent(code)}`);
}

export async function cancelHold(code: string): Promise<CancelHoldResponse> {
  if (IS_DEMO_MODE) return demoApi.cancelHold(code);
  return post<CancelHoldResponse>(`/holds/${encodeURIComponent(code)}/cancel`, {});
}

export async function interpretText(text: string): Promise<InterpretTextResponse> {
  if (IS_DEMO_MODE) return demoApi.interpretText(text);
  return post<InterpretTextResponse>('/voice/interpret-text', { text });
}

export async function voicePresign(contentType: string): Promise<VoicePresignResponse> {
  if (IS_DEMO_MODE) throw new ApiClientError(400, 'BAD_REQUEST', 'Voice upload needs the API; demo mode uses the sample sentence.');
  return post<VoicePresignResponse>('/voice/presign', { contentType });
}

export async function startVoiceJob(jobId: string, objectKey: string): Promise<StartVoiceJobResponse> {
  if (IS_DEMO_MODE) throw new ApiClientError(400, 'BAD_REQUEST', 'Voice jobs need the API.');
  return post<StartVoiceJobResponse>('/voice/jobs', { jobId, objectKey });
}

export async function getVoiceJob(jobId: string): Promise<VoiceJobResponse> {
  if (IS_DEMO_MODE) throw new ApiClientError(400, 'BAD_REQUEST', 'Voice jobs need the API.');
  return request<VoiceJobResponse>(`/voice/jobs/${encodeURIComponent(jobId)}`);
}

/** Returns Polly audio in API mode; null in demo mode (browser voice is used and labelled). */
export async function speak(text: string, language: Language): Promise<SpeakResponse | null> {
  if (IS_DEMO_MODE) return null;
  return post<SpeakResponse>('/speak', { text, language });
}

export async function staffAdjust(shelterId: string, pin: string, section: Section, delta: 1 | -1): Promise<StaffShelterResponse> {
  if (IS_DEMO_MODE) return demoApi.staffAdjust(shelterId, pin, section, delta);
  return post<StaffShelterResponse>(`/staff/shelters/${encodeURIComponent(shelterId)}/adjust`, { section, delta }, { 'x-staff-pin': pin });
}

export async function staffConfirmCounts(shelterId: string, pin: string): Promise<StaffShelterResponse> {
  if (IS_DEMO_MODE) return demoApi.staffConfirmCounts(shelterId, pin);
  return post<StaffShelterResponse>(`/staff/shelters/${encodeURIComponent(shelterId)}/confirm-counts`, {}, { 'x-staff-pin': pin });
}

export async function staffHolds(shelterId: string, pin: string): Promise<StaffHoldsResponse> {
  if (IS_DEMO_MODE) return demoApi.staffHolds(shelterId, pin);
  return request<StaffHoldsResponse>(`/staff/shelters/${encodeURIComponent(shelterId)}/holds`, {
    headers: { 'x-staff-pin': pin },
  });
}

export async function staffCheckIn(code: string, pin: string, shelterId: string): Promise<StaffCheckInResponse> {
  if (IS_DEMO_MODE) return demoApi.staffCheckIn(code, pin, shelterId);
  return post<StaffCheckInResponse>(`/staff/holds/${encodeURIComponent(code)}/check-in`, { shelterId }, { 'x-staff-pin': pin });
}

export async function demoReset(secret: string): Promise<DemoResetResponse> {
  if (IS_DEMO_MODE) return demoApi.demoReset(secret);
  return post<DemoResetResponse>('/demo/reset', {}, { 'x-demo-secret': secret });
}

export async function demoSimulateRace(secret: string): Promise<DemoSimulateRaceResponse> {
  if (IS_DEMO_MODE) return demoApi.demoSimulateRace(secret);
  return post<DemoSimulateRaceResponse>('/demo/simulate-race', {}, { 'x-demo-secret': secret });
}
