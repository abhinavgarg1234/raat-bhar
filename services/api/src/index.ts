import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { BatchWriteCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { GetTranscriptionJobCommand, StartTranscriptionJobCommand } from '@aws-sdk/client-transcribe';
import { SynthesizeSpeechCommand } from '@aws-sdk/client-polly';
import { PublishCommand } from '@aws-sdk/client-sns';
import {
  HOLD_CODE_ALPHABET, HOLD_CODE_LENGTH, HOLD_DURATION_MS, displayHoldCode, isHoldCode, isSection,
  normalizeHoldCode, type CreateHoldRequest, type CreateHoldResponse, type Hold, type InsufficientBedsError,
  type Language, type RankedShelter, type Section, type Shelter,
} from '../../../shared/contract';
import {
  ApiException, audioBucket, counterField, demoSecret, docClient, env, fittingAlternatives, getHoldRecord,
  getIdempotencyRecord, getShelterRecord, holdsTable, logError, logEvent, pollyClient, queryHoldsByStatus,
  rankShelters, scanShelters, sheltersTable, snsClient, snsTopicArn, staffPinHash, toHold, toShelter,
  transcribeClient, s3Client, type HoldRecord, type IdempotencyRecord, type ShelterRecord,
} from '../../shared/core';
import { interpretTranscript } from '../../shared/voice-parse';
import { allSeedRecords } from '../../shared/seed';

const DEFAULT_LAT = 28.6429;
const DEFAULT_LNG = 77.2197;
const DAY_MS = 24 * 60 * 60 * 1000;

interface ApiEvent {
  rawPath?: string;
  path?: string;
  httpMethod?: string;
  requestContext?: { http?: { method?: string; path?: string } };
  headers?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
}
interface ApiResult { statusCode: number; headers: Record<string, string>; body: string }
type JsonRecord = Record<string, unknown>;
type HoldOutcome =
  | { statusCode: 200 | 201; body: CreateHoldResponse }
  | { statusCode: 409; body: InsufficientBedsError };

// SAM drops CorsConfiguration on this HttpApi (the deployed API reports it as
// null), so the Lambda owns CORS and an explicit OPTIONS catch-all handles
// preflight. Only known origins are echoed back.
const ALLOWED_ORIGINS = new Set([
  'http://localhost:5173',
  process.env.FRONTEND_ORIGIN ?? '',
  'https://main.d3j3l6c8nj5rxl.amplifyapp.com',
].filter(Boolean));
let currentOrigin = '';
function corsHeaders(): Record<string, string> {
  if (!ALLOWED_ORIGINS.has(currentOrigin)) return {};
  return {
    'access-control-allow-origin': currentOrigin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-staff-pin, x-demo-secret',
    'access-control-max-age': '3600',
    vary: 'Origin',
  };
}
function json(statusCode: number, body: unknown): ApiResult {
  return { statusCode, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders() }, body: JSON.stringify(body) };
}
function errorBody(code: string, message: string, retryable = false): JsonRecord {
  return { error: { code, message, ...(retryable ? { retryable: true } : {}) } };
}
function badRequest(message: string): ApiException { return new ApiException(400, 'BAD_REQUEST', message); }
function notFound(message: string): ApiException { return new ApiException(404, 'NOT_FOUND', message); }
function unauthorized(message = 'Unauthorized'): ApiException { return new ApiException(401, 'UNAUTHORIZED', message); }
function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
function header(event: ApiEvent, name: string): string {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === wanted && value) return value.trim();
  }
  return '';
}
function parseBody(event: ApiEvent): JsonRecord {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  if (!raw.trim()) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw badRequest('Request body must be valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw badRequest('Request body must be a JSON object');
  return parsed as JsonRecord;
}
function requireString(body: JsonRecord, field: string, maxLength = 500): string {
  const value = body[field];
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) throw badRequest(`Field ${field} is required`);
  return value.trim();
}
function optionalString(body: JsonRecord, field: string): string | undefined {
  const value = body[field];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function requireBeds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 20) throw badRequest('beds must be an integer between 1 and 20');
  return value;
}
function requireSection(value: unknown): Section {
  if (!isSection(value)) throw badRequest('section must be general, women, family, or wheelchair');
  return value;
}
function requireLanguage(value: unknown): Language {
  if (value === undefined) return 'hi';
  if (value !== 'hi' && value !== 'en') throw badRequest('language must be hi or en');
  return value;
}
function sha256Hex(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex'); }
function safeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}
function requireDemoSecret(event: ApiEvent): void {
  if (!safeEqual(header(event, 'x-demo-secret'), demoSecret())) throw unauthorized('Valid x-demo-secret header required');
}
function requireStaffPin(event: ApiEvent, record?: ShelterRecord | null): void {
  const pin = header(event, 'x-staff-pin');
  const expectedHash = staffPinHash() || record?.staffPinHash?.trim().toLowerCase() || '';
  if (!pin || !expectedHash || !safeEqual(sha256Hex(pin), expectedHash)) throw unauthorized('Valid x-staff-pin header required');
}
function parseCoordinate(value: string | undefined, field: string, min: number, max: number): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw badRequest(`${field} is out of range`);
  return parsed;
}
function rankedFrom(records: ShelterRecord[], lat: number, lng: number, section: Section, beds: number): RankedShelter[] {
  return rankShelters(records, { lat, lng, section, beds });
}
async function alternativesFor(origin: ShelterRecord, section: Section, beds: number): Promise<RankedShelter[]> {
  const records = await scanShelters();
  return fittingAlternatives(rankedFrom(records, origin.lat, origin.lng, section, beds), origin.shelterId, 5);
}
function generateCode(): string {
  const bytes = randomBytes(HOLD_CODE_LENGTH);
  let code = '';
  for (let i = 0; i < HOLD_CODE_LENGTH; i += 1) code += HOLD_CODE_ALPHABET[(bytes[i] ?? 0) % HOLD_CODE_ALPHABET.length];
  return code;
}
async function publishHoldNotification(hold: Hold, shelter: Shelter): Promise<void> {
  const topicArn = snsTopicArn();
  if (!topicArn) { logEvent('SNS_SKIPPED', { code: hold.displayCode, shelterId: hold.shelterId, reason: 'SNS_TOPIC_ARN not configured' }); return; }
  try {
    const result = await snsClient.send(new PublishCommand({
      TopicArn: topicArn,
      Subject: `Raat Bhar hold ${hold.displayCode} at ${shelter.name}`,
      Message: [
        `New Raat Bhar hold ${hold.displayCode}`,
        `Shelter: ${shelter.name} (${hold.shelterId})`,
        `Section: ${hold.section}`,
        `Beds held: ${hold.beds}`,
        `Expires at: ${new Date(hold.expiresAtMs).toISOString()}`,
      ].join(String.fromCharCode(10)),
      MessageAttributes: {
        shelterId: { DataType: 'String', StringValue: hold.shelterId },
        section: { DataType: 'String', StringValue: hold.section },
      },
    }));
    logEvent('SNS_PUBLISHED', { code: hold.displayCode, shelterId: hold.shelterId, section: hold.section, messageId: result.MessageId ?? null });
  } catch (error) {
    logError('SNS_PUBLISH_FAILED', error, { code: hold.displayCode, shelterId: hold.shelterId, section: hold.section });
  }
}
async function replayOutcome(record: IdempotencyRecord, request: CreateHoldRequest): Promise<HoldOutcome> {
  if (record.shelterId !== request.shelterId || record.section !== request.section || record.beds !== request.beds) {
    throw new ApiException(409, 'CONFLICT', 'clientRequestId was already used for a different hold request');
  }
  const holdRecord = await getHoldRecord(record.code, true);
  const shelterRecord = await getShelterRecord(record.shelterId, true);
  if (!holdRecord || !shelterRecord) throw new ApiException(409, 'CONFLICT', 'Original hold is not visible yet; retry the same request', true);
  const shelter = toShelter(shelterRecord);
  logEvent('HOLD_REPLAYED', { code: displayHoldCode(record.code), shelterId: record.shelterId, section: record.section, beds: record.beds });
  return { statusCode: 200, body: { code: record.code, displayCode: displayHoldCode(record.code), expiresAtMs: holdRecord.expiresAtMs, shelter, directionsHi: shelter.directionsHi, directionsEn: shelter.directionsEn } };
}
function cancellationCodes(error: unknown): string[] {
  const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
  return Array.isArray(reasons) ? reasons.map((reason) => reason.Code ?? 'None') : [];
}
function errorName(error: unknown): string { return error instanceof Error ? error.name : 'UnknownError'; }

async function createHold(request: CreateHoldRequest): Promise<HoldOutcome> {
  const shelterRecord = await getShelterRecord(request.shelterId, true);
  if (!shelterRecord) throw notFound('Shelter not found');
  const existing = await getIdempotencyRecord(request.clientRequestId);
  if (existing) return replayOutcome(existing, request);
  const availField = counterField(request.section, 'Avail');
  const heldField = counterField(request.section, 'Held');
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const nowMs = Date.now();
    const expiresAtMs = nowMs + HOLD_DURATION_MS;
    const code = generateCode();
    const holdRecord: HoldRecord = {
      holdId: code, code, shelterId: request.shelterId, section: request.section, beds: request.beds,
      status: 'ACTIVE', createdAtMs: nowMs, expiresAtMs, expiresAtSec: Math.floor((expiresAtMs + DAY_MS) / 1000),
      language: request.language, clientRequestId: request.clientRequestId,
    };
    const idempotencyRecord: IdempotencyRecord = {
      holdId: `REQ#${request.clientRequestId}`, code, shelterId: request.shelterId, section: request.section,
      beds: request.beds, clientRequestId: request.clientRequestId, createdAtMs: nowMs,
      expiresAtSec: Math.floor((nowMs + DAY_MS) / 1000),
    };
    try {
      await docClient.send(new TransactWriteCommand({ TransactItems: [
        { Update: {
          TableName: sheltersTable(), Key: { shelterId: request.shelterId },
          UpdateExpression: 'ADD #avail :negativeBeds, #held :beds',
          ConditionExpression: 'attribute_exists(shelterId) AND #avail >= :beds',
          ExpressionAttributeNames: { '#avail': availField, '#held': heldField },
          ExpressionAttributeValues: { ':beds': request.beds, ':negativeBeds': -request.beds },
        } },
        { Put: { TableName: holdsTable(), Item: holdRecord, ConditionExpression: 'attribute_not_exists(holdId)' } },
        { Put: { TableName: holdsTable(), Item: idempotencyRecord, ConditionExpression: 'attribute_not_exists(holdId)' } },
      ] }));
    } catch (error) {
      const codes = cancellationCodes(error);
      const name = errorName(error);
      if (codes.includes('TransactionConflict') || name === 'TransactionConflictException' || name === 'TransactionInProgressException') {
        await sleep(Math.min(400, 40 * 2 ** attempt) + Math.floor(Math.random() * 30));
        continue;
      }
      if (name !== 'TransactionCanceledException') throw error;
      if (codes[2] === 'ConditionalCheckFailed') {
        const record = await getIdempotencyRecord(request.clientRequestId);
        if (record) return replayOutcome(record, request);
        throw new ApiException(409, 'CONFLICT', 'Hold request is being recorded; retry with the same clientRequestId', true);
      }
      if (codes[0] === 'ConditionalCheckFailed') {
        const alternatives = await alternativesFor(shelterRecord, request.section, request.beds);
        logEvent('HOLD_REFUSED', { shelterId: request.shelterId, section: request.section, beds: request.beds, reason: 'INSUFFICIENT_BEDS', alternativeShelterIds: alternatives.map((shelter) => shelter.shelterId) });
        return { statusCode: 409, body: { error: { code: 'INSUFFICIENT_BEDS', message: 'Not enough beds are available in this section', retryable: false }, reason: 'INSUFFICIENT_BEDS', alternatives } };
      }
      if (codes[1] === 'ConditionalCheckFailed') continue;
      await sleep(Math.min(400, 40 * 2 ** attempt));
      continue;
    }
    const updatedRecord = await getShelterRecord(request.shelterId, true);
    const fallbackRecord = { ...shelterRecord, [availField]: Number(shelterRecord[availField as keyof ShelterRecord]) - request.beds, [heldField]: Number(shelterRecord[heldField as keyof ShelterRecord]) + request.beds } as ShelterRecord;
    const shelter = toShelter(updatedRecord ?? fallbackRecord);
    const hold = toHold(holdRecord);
    logEvent('HOLD_CREATED', { code: hold.displayCode, shelterId: hold.shelterId, section: hold.section, beds: hold.beds, expiresAtMs: hold.expiresAtMs });
    await publishHoldNotification(hold, shelter);
    return { statusCode: 201, body: { code, displayCode: hold.displayCode, expiresAtMs, shelter, directionsHi: shelter.directionsHi, directionsEn: shelter.directionsEn } };
  }
  throw new ApiException(409, 'CONFLICT', 'Hold transaction kept conflicting; retry with the same clientRequestId', true);
}

async function transitionHold(codeInput: string, action: 'cancel' | 'check-in', expectedShelterId?: string): Promise<{ hold: Hold; shelter: Shelter }> {
  const code = normalizeHoldCode(codeInput);
  if (!isHoldCode(code)) throw badRequest('Invalid hold code');
  const holdRecord = await getHoldRecord(code, true);
  if (!holdRecord) throw notFound('Hold not found');
  if (expectedShelterId && holdRecord.shelterId !== expectedShelterId) throw notFound('Hold not found at this shelter');
  const shelterRecord = await getShelterRecord(holdRecord.shelterId, true);
  if (!shelterRecord) throw notFound('Shelter not found');
  const desiredStatus = action === 'cancel' ? 'CANCELLED' : 'CHECKED_IN';
  if (holdRecord.status === desiredStatus) return { hold: toHold(holdRecord), shelter: toShelter(shelterRecord) };
  if (holdRecord.status !== 'ACTIVE') throw new ApiException(409, 'HOLD_NOT_ACTIVE', `Hold is ${holdRecord.status.toLowerCase().replace('_', ' ')}`);
  const nowMs = Date.now();
  if (action === 'check-in' && holdRecord.expiresAtMs <= nowMs) throw new ApiException(409, 'HOLD_NOT_ACTIVE', 'Hold has expired');
  const heldField = counterField(holdRecord.section, 'Held');
  const destinationField = counterField(holdRecord.section, action === 'cancel' ? 'Avail' : 'Headroom');
  try {
    await docClient.send(new TransactWriteCommand({ TransactItems: [
      { Update: {
        TableName: holdsTable(), Key: { holdId: code },
        UpdateExpression: 'SET #status = :desiredStatus',
        ConditionExpression: action === 'check-in' ? '#status = :active AND expiresAtMs > :nowMs AND shelterId = :shelterId' : '#status = :active',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: action === 'check-in'
          ? { ':desiredStatus': desiredStatus, ':active': 'ACTIVE', ':nowMs': nowMs, ':shelterId': holdRecord.shelterId }
          : { ':desiredStatus': desiredStatus, ':active': 'ACTIVE' },
      } },
      { Update: {
        TableName: sheltersTable(), Key: { shelterId: holdRecord.shelterId },
        UpdateExpression: 'ADD #held :negativeBeds, #destination :beds',
        ConditionExpression: '#held >= :beds',
        ExpressionAttributeNames: { '#held': heldField, '#destination': destinationField },
        ExpressionAttributeValues: { ':beds': holdRecord.beds, ':negativeBeds': -holdRecord.beds },
      } },
    ] }));
  } catch (error) {
    if (errorName(error) === 'TransactionCanceledException') {
      const current = await getHoldRecord(code, true);
      if (current?.status === desiredStatus) {
        const currentShelter = await getShelterRecord(holdRecord.shelterId, true);
        return { hold: toHold(current), shelter: toShelter(currentShelter ?? shelterRecord) };
      }
      throw new ApiException(409, 'HOLD_NOT_ACTIVE', 'Hold is no longer active');
    }
    throw error;
  }
  const updatedShelter = await getShelterRecord(holdRecord.shelterId, true);
  const hold = toHold({ ...holdRecord, status: desiredStatus });
  logEvent(action === 'check-in' ? 'CHECK_IN' : 'HOLD_CANCELLED', { code: hold.displayCode, shelterId: hold.shelterId, section: hold.section, beds: hold.beds });
  return { hold, shelter: toShelter(updatedShelter ?? shelterRecord) };
}

async function listShelters(event: ApiEvent): Promise<ApiResult> {
  const query = event.queryStringParameters ?? {};
  const lat = parseCoordinate(query.lat, 'lat', -90, 90);
  const lng = parseCoordinate(query.lng, 'lng', -180, 180);
  if ((lat === undefined) !== (lng === undefined)) throw badRequest('lat and lng must be supplied together');
  const section = query.section === undefined ? 'general' : requireSection(query.section);
  const beds = query.beds === undefined ? 1 : requireBeds(Number(query.beds));
  const records = await scanShelters();
  return json(200, { shelters: rankedFrom(records, lat ?? DEFAULT_LAT, lng ?? DEFAULT_LNG, section, beds), generatedAtMs: Date.now() });
}
async function getShelter(shelterId: string): Promise<ApiResult> {
  const record = await getShelterRecord(shelterId);
  if (!record) throw notFound('Shelter not found');
  return json(200, { shelter: toShelter(record) });
}
async function postHold(event: ApiEvent): Promise<ApiResult> {
  const body = parseBody(event);
  const clientRequestId = requireString(body, 'clientRequestId', 128);
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(clientRequestId)) throw badRequest('clientRequestId must be 8 to 128 letters, digits, hyphens, or underscores');
  const outcome = await createHold({
    shelterId: requireString(body, 'shelterId', 100), section: requireSection(body.section),
    beds: requireBeds(body.beds), clientRequestId, language: requireLanguage(body.language),
  });
  return json(outcome.statusCode, outcome.body);
}
async function getHold(codeInput: string): Promise<ApiResult> {
  const code = normalizeHoldCode(codeInput);
  if (!isHoldCode(code)) throw badRequest('Invalid hold code');
  const holdRecord = await getHoldRecord(code);
  if (!holdRecord) throw notFound('Hold not found');
  const shelterRecord = await getShelterRecord(holdRecord.shelterId);
  if (!shelterRecord) throw notFound('Shelter not found');
  const shelter = toShelter(shelterRecord);
  return json(200, { hold: toHold(holdRecord), shelter, directionsHi: shelter.directionsHi, directionsEn: shelter.directionsEn });
}

const AUDIO_EXTENSIONS: Record<string, string> = {
  'audio/webm': 'webm', 'audio/mp4': 'mp4', 'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac',
};
async function voicePresign(event: ApiEvent): Promise<ApiResult> {
  const body = parseBody(event);
  const contentType = requireString(body, 'contentType', 100).split(';')[0]?.trim().toLowerCase() ?? '';
  const extension = AUDIO_EXTENSIONS[contentType];
  if (!extension) throw badRequest('Unsupported audio content type');
  const jobId = randomUUID();
  const objectKey = `voice/${jobId}/input.${extension}`;
  const uploadUrl = await getSignedUrl(s3Client, new PutObjectCommand({ Bucket: audioBucket(), Key: objectKey, ContentType: contentType }), { expiresIn: 300 });
  return json(200, { jobId, objectKey, uploadUrl });
}
function requireJobId(value: string): string {
  if (!/^[0-9a-fA-F-]{36}$/.test(value)) throw badRequest('Invalid voice job id');
  return value;
}
async function startVoiceJob(event: ApiEvent): Promise<ApiResult> {
  const body = parseBody(event);
  const jobId = requireJobId(requireString(body, 'jobId', 36));
  const objectKey = requireString(body, 'objectKey', 300);
  const prefix = `voice/${jobId}/input.`;
  const extension = objectKey.startsWith(prefix) ? objectKey.slice(prefix.length) : '';
  if (!['webm', 'mp4', 'm4a', 'mp3', 'wav', 'ogg', 'flac'].includes(extension)) throw badRequest('Invalid voice object key');
  try {
    await transcribeClient.send(new StartTranscriptionJobCommand({
      TranscriptionJobName: `raat-bhar-${jobId}`, LanguageCode: 'hi-IN',
      MediaFormat: extension as 'webm', Media: { MediaFileUri: `s3://${audioBucket()}/${objectKey}` },
      OutputBucketName: audioBucket(), OutputKey: `transcripts/${jobId}.json`,
    }));
  } catch (error) {
    if (errorName(error) !== 'ConflictException') throw error;
  }
  logEvent('VOICE_JOB_STARTED', { jobId });
  return json(202, { jobId, status: 'PROCESSING' });
}
async function interpretationResponse(transcript: string): Promise<JsonRecord> {
  const records = await scanShelters();
  const interpretation = interpretTranscript(transcript, records);
  const lat = interpretation.landmark?.lat ?? DEFAULT_LAT;
  const lng = interpretation.landmark?.lng ?? DEFAULT_LNG;
  return { interpretation, shelters: rankedFrom(records, lat, lng, interpretation.section, interpretation.beds) };
}
async function getVoiceJob(jobIdInput: string): Promise<ApiResult> {
  const jobId = requireJobId(jobIdInput);
  let job;
  try {
    const result = await transcribeClient.send(new GetTranscriptionJobCommand({ TranscriptionJobName: `raat-bhar-${jobId}` }));
    job = result.TranscriptionJob;
  } catch (error) {
    if (errorName(error) === 'BadRequestException' || errorName(error) === 'NotFoundException') throw notFound('Voice job not found');
    throw error;
  }
  if (!job || job.TranscriptionJobStatus === 'QUEUED' || job.TranscriptionJobStatus === 'IN_PROGRESS') return json(200, { jobId, status: 'PROCESSING' });
  if (job.TranscriptionJobStatus === 'FAILED') return json(200, { jobId, status: 'FAILED', message: job.FailureReason ?? 'Transcription failed' });
  let transcript = '';
  try {
    const object = await s3Client.send(new GetObjectCommand({ Bucket: audioBucket(), Key: `transcripts/${jobId}.json` }));
    const text = await object.Body?.transformToString();
    const parsed = JSON.parse(text ?? '{}') as { results?: { transcripts?: Array<{ transcript?: string }> } };
    transcript = parsed.results?.transcripts?.[0]?.transcript ?? '';
  } catch (error) {
    logError('VOICE_TRANSCRIPT_NOT_READY', error, { jobId });
    return json(200, { jobId, status: 'PROCESSING' });
  }
  const response = await interpretationResponse(transcript);
  const interpretation = response.interpretation as { section: Section; beds: number; landmark: { shelterId: string } | null; confidence: number };
  logEvent('VOICE_COMPLETED', { jobId, section: interpretation.section, beds: interpretation.beds, landmarkShelterId: interpretation.landmark?.shelterId ?? null, confidence: interpretation.confidence });
  return json(200, { jobId, status: 'COMPLETED', ...response });
}
async function interpretText(event: ApiEvent): Promise<ApiResult> {
  const body = parseBody(event);
  const text = requireString(body, 'text', 1000);
  return json(200, await interpretationResponse(text));
}
async function speak(event: ApiEvent): Promise<ApiResult> {
  const body = parseBody(event);
  const language = requireLanguage(body.language);
  const text = requireString(body, 'text', 400).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  if (!text) throw badRequest('text is required');
  const attempts = language === 'hi'
    ? [{ voiceId: env('POLLY_VOICE_ID', 'Kajal'), languageCode: 'hi-IN', engine: env('POLLY_VOICE_ID', 'Kajal') === 'Aditi' ? 'standard' : 'neural' }, { voiceId: 'Aditi', languageCode: 'hi-IN', engine: 'standard' }]
    : [{ voiceId: 'Joanna', languageCode: 'en-US', engine: 'neural' }];
  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      const result = await pollyClient.send(new SynthesizeSpeechCommand({
        Text: text, TextType: 'text', OutputFormat: 'mp3', VoiceId: attempt.voiceId as 'Kajal',
        LanguageCode: attempt.languageCode as 'hi-IN', Engine: attempt.engine as 'neural',
      }));
      if (!result.AudioStream) throw new Error('Polly returned no audio');
      const bytes = await result.AudioStream.transformToByteArray();
      return json(200, { audioBase64: Buffer.from(bytes).toString('base64'), contentType: 'audio/mpeg' });
    } catch (error) { lastError = error; logError('SPEAK_ATTEMPT_FAILED', error, { voiceId: attempt.voiceId, language }); }
  }
  throw lastError instanceof Error ? lastError : new Error('Speech synthesis failed');
}

async function staffShelter(event: ApiEvent, shelterId: string): Promise<ShelterRecord> {
  const record = await getShelterRecord(shelterId, true);
  if (!record) throw notFound('Shelter not found');
  requireStaffPin(event, record);
  return record;
}
async function staffAdjust(event: ApiEvent, shelterId: string): Promise<ApiResult> {
  await staffShelter(event, shelterId);
  const body = parseBody(event);
  const section = requireSection(body.section);
  if (body.delta !== 1 && body.delta !== -1) throw badRequest('delta must be 1 or -1');
  const delta = body.delta as 1 | -1;
  const availField = counterField(section, 'Avail');
  const headroomField = counterField(section, 'Headroom');
  try {
    const result = await docClient.send(new UpdateCommand({
      TableName: sheltersTable(), Key: { shelterId },
      UpdateExpression: 'SET lastStaffUpdateAtMs = :nowMs ADD #avail :availDelta, #headroom :headroomDelta',
      ConditionExpression: delta === -1 ? '#avail >= :one' : '#headroom >= :one',
      ExpressionAttributeNames: { '#avail': availField, '#headroom': headroomField },
      ExpressionAttributeValues: { ':availDelta': delta, ':headroomDelta': -delta, ':one': 1, ':nowMs': Date.now() },
      ReturnValues: 'ALL_NEW',
    }));
    logEvent('STAFF_ADJUST', { shelterId, section, delta });
    return json(200, { shelter: toShelter(result.Attributes as ShelterRecord) });
  } catch (error) {
    if (errorName(error) === 'ConditionalCheckFailedException') throw new ApiException(409, 'CONFLICT', delta === -1 ? 'No available bed to mark occupied' : 'No occupied bed to mark available');
    throw error;
  }
}
async function staffConfirmCounts(event: ApiEvent, shelterId: string): Promise<ApiResult> {
  await staffShelter(event, shelterId);
  const result = await docClient.send(new UpdateCommand({
    TableName: sheltersTable(), Key: { shelterId },
    UpdateExpression: 'SET lastStaffUpdateAtMs = :nowMs', ConditionExpression: 'attribute_exists(shelterId)',
    ExpressionAttributeValues: { ':nowMs': Date.now() }, ReturnValues: 'ALL_NEW',
  }));
  logEvent('STAFF_CONFIRM_COUNTS', { shelterId });
  return json(200, { shelter: toShelter(result.Attributes as ShelterRecord) });
}
async function staffHolds(event: ApiEvent, shelterId: string): Promise<ApiResult> {
  await staffShelter(event, shelterId);
  const nowMs = Date.now();
  const holds = (await queryHoldsByStatus('ACTIVE'))
    .filter((hold) => hold.shelterId === shelterId && hold.expiresAtMs > nowMs)
    .sort((a, b) => a.expiresAtMs - b.expiresAtMs)
    .map(toHold);
  return json(200, { holds });
}
async function staffCheckIn(event: ApiEvent, codeInput: string): Promise<ApiResult> {
  const body = parseBody(event);
  const shelterId = requireString(body, 'shelterId', 100);
  await staffShelter(event, shelterId);
  const result = await transitionHold(codeInput, 'check-in', shelterId);
  return json(200, result);
}

async function batchWrite(tableName: string, requests: unknown[]): Promise<void> {
  for (let offset = 0; offset < requests.length; offset += 25) {
    let pending = requests.slice(offset, offset + 25);
    for (let attempt = 0; attempt < 6 && pending.length > 0; attempt += 1) {
      const result = await docClient.send(new BatchWriteCommand({ RequestItems: { [tableName]: pending } as never }));
      pending = (result.UnprocessedItems?.[tableName] ?? []) as unknown[];
      if (pending.length > 0) await sleep(100 * 2 ** attempt);
    }
    if (pending.length > 0) throw new Error(`Batch write to ${tableName} left ${pending.length} unprocessed items`);
  }
}
async function scanHoldIds(): Promise<string[]> {
  const ids: string[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(new ScanCommand({ TableName: holdsTable(), ProjectionExpression: 'holdId', ExclusiveStartKey: startKey }));
    for (const item of page.Items ?? []) if (typeof item.holdId === 'string') ids.push(item.holdId);
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return ids;
}
async function demoReset(event: ApiEvent): Promise<ApiResult> {
  requireDemoSecret(event);
  const resetAtMs = Date.now();
  const holdIds = await scanHoldIds();
  await batchWrite(holdsTable(), holdIds.map((holdId) => ({ DeleteRequest: { Key: { holdId } } })));
  const seedRecords = allSeedRecords(resetAtMs);
  const seedIds = new Set(seedRecords.map((record) => record.shelterId));
  const existing = await scanShelters();
  const extraIds = existing.map((record) => record.shelterId).filter((shelterId) => !seedIds.has(shelterId));
  await batchWrite(sheltersTable(), extraIds.map((shelterId) => ({ DeleteRequest: { Key: { shelterId } } })));
  await batchWrite(sheltersTable(), seedRecords.map((record) => ({ PutRequest: { Item: record } })));
  logEvent('DEMO_RESET', { shelterCount: seedRecords.length, deletedHoldRecords: holdIds.length, resetAtMs });
  return json(200, { ok: true, shelterCount: seedRecords.length, resetAtMs });
}
async function demoSimulateRace(event: ApiEvent): Promise<ApiResult> {
  requireDemoSecret(event);
  const body = parseBody(event);
  const shelterId = optionalString(body, 'shelterId') ?? 'ajmeri-gate';
  const section = body.section === undefined ? 'family' : requireSection(body.section);
  const beds = body.beds === undefined ? 3 : requireBeds(body.beds);
  const attemptsValue = body.attempts === undefined ? 2 : body.attempts;
  if (typeof attemptsValue !== 'number' || !Number.isInteger(attemptsValue) || attemptsValue < 2 || attemptsValue > 5) throw badRequest('attempts must be an integer between 2 and 5');
  const requests = Array.from({ length: attemptsValue }, () => createHold({ shelterId, section, beds, clientRequestId: randomUUID(), language: 'hi' }));
  const settled = await Promise.allSettled(requests);
  const results = settled.map((result) => {
    if (result.status === 'rejected') {
      const reason = result.reason;
      return { statusCode: reason instanceof ApiException ? reason.statusCode : 500 };
    }
    if (result.value.statusCode === 409) return { statusCode: 409, reason: 'INSUFFICIENT_BEDS' as const, alternatives: result.value.body.alternatives };
    return { statusCode: result.value.statusCode, code: result.value.body.code, displayCode: result.value.body.displayCode };
  });
  logEvent('DEMO_SIMULATE_RACE', { shelterId, section, beds, statusCodes: results.map((result) => result.statusCode) });
  return json(200, { results });
}

async function route(event: ApiEvent): Promise<ApiResult> {
  const method = (event.requestContext?.http?.method ?? event.httpMethod ?? 'GET').toUpperCase();
  const path = event.rawPath ?? event.requestContext?.http?.path ?? event.path ?? '/';
  const segments = path.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));
  if (method === 'OPTIONS') return { statusCode: 204, headers: { 'cache-control': 'no-store', ...corsHeaders() }, body: '' };
  if (method === 'GET' && segments.length === 1 && segments[0] === 'shelters') return listShelters(event);
  if (method === 'GET' && segments.length === 2 && segments[0] === 'shelters') return getShelter(segments[1] ?? '');
  if (method === 'POST' && segments.length === 1 && segments[0] === 'holds') return postHold(event);
  if (method === 'GET' && segments.length === 2 && segments[0] === 'holds') return getHold(segments[1] ?? '');
  if (method === 'POST' && segments.length === 3 && segments[0] === 'holds' && segments[2] === 'cancel') {
    const result = await transitionHold(segments[1] ?? '', 'cancel');
    return json(200, { hold: result.hold });
  }
  if (method === 'POST' && segments.join('/') === 'voice/presign') return voicePresign(event);
  if (method === 'POST' && segments.join('/') === 'voice/jobs') return startVoiceJob(event);
  if (method === 'GET' && segments.length === 3 && segments[0] === 'voice' && segments[1] === 'jobs') return getVoiceJob(segments[2] ?? '');
  if (method === 'POST' && segments.join('/') === 'voice/interpret-text') return interpretText(event);
  if (method === 'POST' && segments.join('/') === 'speak') return speak(event);
  if (method === 'POST' && segments.length === 4 && segments[0] === 'staff' && segments[1] === 'shelters' && segments[3] === 'adjust') return staffAdjust(event, segments[2] ?? '');
  if (method === 'POST' && segments.length === 4 && segments[0] === 'staff' && segments[1] === 'shelters' && segments[3] === 'confirm-counts') return staffConfirmCounts(event, segments[2] ?? '');
  if (method === 'GET' && segments.length === 4 && segments[0] === 'staff' && segments[1] === 'shelters' && segments[3] === 'holds') return staffHolds(event, segments[2] ?? '');
  if (method === 'POST' && segments.length === 4 && segments[0] === 'staff' && segments[1] === 'holds' && segments[3] === 'check-in') return staffCheckIn(event, segments[2] ?? '');
  if (method === 'POST' && segments.join('/') === 'demo/reset') return demoReset(event);
  if (method === 'POST' && segments.join('/') === 'demo/simulate-race') return demoSimulateRace(event);
  throw notFound('Route not found');
}

export async function handler(event: ApiEvent): Promise<ApiResult> {
  currentOrigin = header(event, 'origin');
  try {
    return await route(event);
  } catch (error) {
    if (error instanceof ApiException) return json(error.statusCode, errorBody(error.code, error.message, error.retryable));
    logError('API_INTERNAL_ERROR', error);
    return json(500, errorBody('INTERNAL_ERROR', 'Something went wrong. Please try again.', true));
  }
}
