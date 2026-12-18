/**
 * Seed the Shelters table from data/shelters.json.
 *
 * Environment:
 *   AWS_REGION / AWS_DEFAULT_REGION  DynamoDB region (default ap-southeast-2)
 *   SHELTERS_TABLE                   table name (default Shelters)
 *   DYNAMODB_ENDPOINT                optional endpoint override for local DynamoDB
 *   STAFF_PIN                        staff PIN hashed into staffPinHash. If unset,
 *                                    the documented demo PIN 1234 is hashed instead.
 *                                    Demo gating only, never production auth.
 *
 * Usage:
 *   npm run seed              write to DynamoDB
 *   npm run seed -- --dry-run validate and print what would be written
 *
 * Staff-update timestamps are computed relative to execution time from
 * lastStaffUpdateMinutesAgo, so the filmed rows keep their intended freshness
 * (Kamla Market stays 100 minutes old, i.e. unconfirmed).
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SECTIONS, sectionCounters, type ShelterSeed } from '../shared/contract';

const DEMO_STAFF_PIN = '1234';
const BATCH_SIZE = 25;
const MAX_BATCH_ATTEMPTS = 6;

type ShelterItem = Omit<ShelterSeed, 'lastStaffUpdateMinutesAgo'> & {
  staffPinHash: string;
  lastStaffUpdateAtMs: number;
};

function fail(message: string): never {
  throw new Error(message);
}

function validateSeed(shelters: ShelterSeed[]): void {
  if (!Array.isArray(shelters) || shelters.length === 0) fail('Seed data must be a non-empty array');
  const seen = new Set<string>();
  for (const shelter of shelters) {
    if (!shelter.shelterId) fail('Seed shelter is missing shelterId');
    if (seen.has(shelter.shelterId)) fail(`Duplicate shelterId in seed data: ${shelter.shelterId}`);
    seen.add(shelter.shelterId);
    if (!Number.isFinite(shelter.lat) || shelter.lat < -90 || shelter.lat > 90) fail(`${shelter.shelterId}: invalid lat`);
    if (!Number.isFinite(shelter.lng) || shelter.lng < -180 || shelter.lng > 180) fail(`${shelter.shelterId}: invalid lng`);
    if (!Number.isFinite(shelter.lastStaffUpdateMinutesAgo) || shelter.lastStaffUpdateMinutesAgo < 0) {
      fail(`${shelter.shelterId}: lastStaffUpdateMinutesAgo must be a non-negative number`);
    }
    for (const section of SECTIONS) {
      const counters = sectionCounters(shelter, section);
      for (const [field, value] of Object.entries(counters)) {
        if (!Number.isInteger(value) || value < 0) fail(`${shelter.shelterId} ${section}.${field} must be a non-negative integer, got ${value}`);
      }
      if (counters.avail + counters.held + counters.headroom !== counters.cap) {
        fail(`${shelter.shelterId} ${section}: avail + held + headroom (${counters.avail + counters.held + counters.headroom}) !== cap (${counters.cap})`);
      }
    }
  }
}

function buildItems(shelters: ShelterSeed[], nowMs: number, staffPinHash: string): ShelterItem[] {
  return shelters.map((seed) => {
    const { lastStaffUpdateMinutesAgo, ...rest } = seed;
    return {
      ...rest,
      staffPinHash,
      lastStaffUpdateAtMs: nowMs - Math.round(lastStaffUpdateMinutesAgo * 60_000),
    };
  });
}

async function writeItems(items: ShelterItem[], tableName: string, region: string, endpoint: string | undefined): Promise<void> {
  const clientConfig: { region: string; endpoint?: string } = { region };
  if (endpoint) clientConfig.endpoint = endpoint;
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient(clientConfig));
  for (let start = 0; start < items.length; start += BATCH_SIZE) {
    let pending = items.slice(start, start + BATCH_SIZE).map((item) => ({ PutRequest: { Item: item } }));
    let attempt = 0;
    while (pending.length > 0) {
      if (attempt >= MAX_BATCH_ATTEMPTS) fail(`BatchWrite still has ${pending.length} unprocessed items after ${MAX_BATCH_ATTEMPTS} attempts`);
      const result = await doc.send(new BatchWriteCommand({ RequestItems: { [tableName]: pending } }));
      const unprocessed = result.UnprocessedItems?.[tableName] ?? [];
      if (unprocessed.length === 0) break;
      pending = unprocessed as typeof pending;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
    }
  }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'ap-southeast-2';
  const tableName = process.env.SHELTERS_TABLE ?? process.env.SHELTERS_TABLE_NAME ?? 'Shelters';
  const endpoint = process.env.DYNAMODB_ENDPOINT;
  const staffPin = process.env.STAFF_PIN ?? DEMO_STAFF_PIN;
  if (!process.env.STAFF_PIN) {
    console.warn('STAFF_PIN is not set; hashing the documented demo PIN 1234. Demo gating only, not production authentication.');
  }
  const staffPinHash = createHash('sha256').update(staffPin, 'utf8').digest('hex');
  const seedUrl = new URL('../data/shelters.json', import.meta.url);
  const shelters = JSON.parse(await readFile(seedUrl, 'utf8')) as ShelterSeed[];
  validateSeed(shelters);
  const nowMs = Date.now();
  const items = buildItems(shelters, nowMs, staffPinHash);
  console.log(`Validated ${items.length} shelters from data/shelters.json.`);
  if (dryRun) {
    for (const item of items) {
      console.log(`${item.shelterId}: lastStaffUpdateAtMs=${item.lastStaffUpdateAtMs} (${new Date(item.lastStaffUpdateAtMs).toISOString()}) familyAvail=${item.familyAvail}`);
    }
    console.log(`Dry run only. Would write ${items.length} items to table ${tableName} in ${region}.`);
    return;
  }
  await writeItems(items, tableName, region, endpoint);
  console.log(`Seeded ${items.length} shelters into ${tableName} (${region}) at ${new Date(nowMs).toISOString()}.`);
}

main().catch((error: unknown) => {
  console.error(`Seed failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
