import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { PollyClient } from "@aws-sdk/client-polly";
import { S3Client } from "@aws-sdk/client-s3";
import { SNSClient } from "@aws-sdk/client-sns";
import { TranscribeClient } from "@aws-sdk/client-transcribe";
import {
  allSectionCounters,
  isConfirmed,
  sectionCounters,
  type ApiErrorCode,
  type FlatSectionCounters,
  type Hold,
  type HoldStatus,
  type Language,
  type RankedShelter,
  type Section,
  type Shelter,
} from "../../shared/contract";

export const REGION = process.env.AWS_REGION ?? "ap-southeast-2";

export function env(name: string, fallback = ""): string {
  return process.env[name] ?? fallback;
}

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export const sheltersTable = (): string => requiredEnv("SHELTERS_TABLE");
export const holdsTable = (): string => requiredEnv("HOLDS_TABLE");
export const audioBucket = (): string => requiredEnv("AUDIO_BUCKET");
export const snsTopicArn = (): string => env("SNS_TOPIC_ARN");
export const demoSecret = (): string => env("DEMO_SECRET");
export const staffPinHash = (): string => env("STAFF_PIN_HASH").trim().toLowerCase();

export class ApiException extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: ApiErrorCode,
    message: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "ApiException";
  }
}

export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, timestamp: new Date().toISOString(), ...fields }));
}

export function logError(event: string, error: unknown, fields: Record<string, unknown> = {}): void {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "UnknownError";
  console.error(JSON.stringify({ event, timestamp: new Date().toISOString(), errorName: name, message, ...fields }));
}

const dynamoClient = new DynamoDBClient({ region: REGION });
export const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
export const s3Client = new S3Client({ region: REGION });
export const snsClient = new SNSClient({ region: REGION });
export const pollyClient = new PollyClient({ region: REGION });
export const transcribeClient = new TranscribeClient({ region: REGION });

export interface ShelterRecord extends FlatSectionCounters {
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
  staffPinHash?: string;
}

export interface HoldRecord {
  holdId: string;
  code: string;
  shelterId: string;
  section: Section;
  beds: number;
  status: HoldStatus;
  createdAtMs: number;
  expiresAtMs: number;
  expiresAtSec: number;
  language: Language;
  clientRequestId: string;
}

export interface IdempotencyRecord {
  holdId: string;
  code: string;
  shelterId: string;
  section: Section;
  beds: number;
  clientRequestId: string;
  createdAtMs: number;
  expiresAtSec: number;
}

export function toShelter(record: ShelterRecord): Shelter {
  return {
    shelterId: record.shelterId,
    name: record.name,
    nameHi: record.nameHi,
    area: record.area,
    address: record.address,
    lat: record.lat,
    lng: record.lng,
    aliases: record.aliases ?? [],
    directionsHi: record.directionsHi,
    directionsEn: record.directionsEn,
    volunteerEmail: record.volunteerEmail,
    lastStaffUpdateAtMs: record.lastStaffUpdateAtMs,
    generalCap: record.generalCap,
    generalAvail: record.generalAvail,
    generalHeld: record.generalHeld,
    generalHeadroom: record.generalHeadroom,
    womenCap: record.womenCap,
    womenAvail: record.womenAvail,
    womenHeld: record.womenHeld,
    womenHeadroom: record.womenHeadroom,
    familyCap: record.familyCap,
    familyAvail: record.familyAvail,
    familyHeld: record.familyHeld,
    familyHeadroom: record.familyHeadroom,
    wheelchairCap: record.wheelchairCap,
    wheelchairAvail: record.wheelchairAvail,
    wheelchairHeld: record.wheelchairHeld,
    wheelchairHeadroom: record.wheelchairHeadroom,
    sections: allSectionCounters(record),
  };
}

export function toHold(record: HoldRecord): Hold {
  return {
    code: record.code,
    displayCode: `RB-${record.code}`,
    shelterId: record.shelterId,
    section: record.section,
    beds: record.beds,
    status: record.status,
    createdAtMs: record.createdAtMs,
    expiresAtMs: record.expiresAtMs,
    language: record.language,
    clientRequestId: record.clientRequestId,
  };
}

export async function scanShelters(): Promise<ShelterRecord[]> {
  const items: ShelterRecord[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new ScanCommand({ TableName: sheltersTable(), ExclusiveStartKey: startKey }),
    );
    items.push(...((page.Items ?? []) as ShelterRecord[]));
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return items;
}

export async function getShelterRecord(
  shelterId: string,
  consistentRead = false,
): Promise<ShelterRecord | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: sheltersTable(),
      Key: { shelterId },
      ConsistentRead: consistentRead,
    }),
  );
  return (result.Item as ShelterRecord | undefined) ?? null;
}

export async function getHoldRecord(code: string, consistentRead = false): Promise<HoldRecord | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: holdsTable(),
      Key: { holdId: code },
      ConsistentRead: consistentRead,
    }),
  );
  const item = result.Item as HoldRecord | undefined;
  return item && typeof item.status === "string" ? item : null;
}

export async function getIdempotencyRecord(
  clientRequestId: string,
): Promise<IdempotencyRecord | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: holdsTable(),
      Key: { holdId: `REQ#${clientRequestId}` },
      ConsistentRead: true,
    }),
  );
  return (result.Item as IdempotencyRecord | undefined) ?? null;
}

export async function queryHoldsByStatus(
  status: HoldStatus,
  expiresAtOrBeforeMs?: number,
): Promise<HoldRecord[]> {
  const items: HoldRecord[] = [];
  let startKey: Record<string, unknown> | undefined;
  const keyCondition =
    expiresAtOrBeforeMs === undefined
      ? "#status = :status"
      : "#status = :status AND expiresAtMs <= :expiresAtMs";
  do {
    const page = await docClient.send(
      new QueryCommand({
        TableName: holdsTable(),
        IndexName: "StatusExpiryIndex",
        KeyConditionExpression: keyCondition,
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":status": status,
          ...(expiresAtOrBeforeMs === undefined ? {} : { ":expiresAtMs": expiresAtOrBeforeMs }),
        },
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((page.Items ?? []) as HoldRecord[]));
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return items;
}

export type CounterKind = "Cap" | "Avail" | "Held" | "Headroom";

export function counterField(section: Section, kind: CounterKind): string {
  return `${section}${kind}`;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const earthRadiusKm = 6371;
  const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * earthRadiusKm * Math.asin(Math.min(1, Math.sqrt(a)));
}

export interface RankOptions {
  lat: number;
  lng: number;
  section: Section;
  beds: number;
  nowMs?: number;
}

export function rankShelters(records: ShelterRecord[], options: RankOptions): RankedShelter[] {
  const nowMs = options.nowMs ?? Date.now();
  const ranked = records.map((record): RankedShelter => {
    const shelter = toShelter(record);
    const counters = sectionCounters(record, options.section);
    const rawDistanceKm = haversineKm(options.lat, options.lng, record.lat, record.lng);
    const confirmed = isConfirmed(record.lastStaffUpdateAtMs, nowMs);
    const offered = counters.cap > 0;
    return {
      ...shelter,
      section: options.section,
      beds: options.beds,
      distanceKm: Math.round(rawDistanceKm * 100) / 100,
      walkingMinutes: rawDistanceKm < 0.05 ? 0 : Math.max(1, Math.round((rawDistanceKm / 4.5) * 60)),
      confirmed,
      minutesSinceUpdate: Math.max(0, Math.floor((nowMs - record.lastStaffUpdateAtMs) / 60000)),
      fitsParty: offered && counters.avail >= options.beds,
      offered,
    };
  });
  const group = (shelter: RankedShelter): number => {
    if (shelter.fitsParty) return shelter.confirmed ? 0 : 1;
    return shelter.confirmed ? 2 : 3;
  };
  return ranked.sort(
    (a, b) =>
      group(a) - group(b) ||
      a.distanceKm - b.distanceKm ||
      a.shelterId.localeCompare(b.shelterId),
  );
}

export function fittingAlternatives(
  ranked: RankedShelter[],
  excludeShelterId: string,
  limit = 5,
): RankedShelter[] {
  return ranked.filter((shelter) => shelter.fitsParty && shelter.shelterId !== excludeShelterId).slice(0, limit);
}
