import seedData from "../../data/shelters.json";
import type { ShelterSeed } from "../../shared/contract";
import { staffPinHash, type ShelterRecord } from "./core";

export const SHELTER_SEED = seedData as unknown as ShelterSeed[];

/**
 * Build the DynamoDB shelter item for a seed row, computing the staff-update
 * timestamp relative to `nowMs` so filmed freshness (including Kamla Market
 * at 100 minutes, therefore unconfirmed) survives every demo reset.
 */
export function seedToRecord(seed: ShelterSeed, nowMs: number): ShelterRecord {
  const { lastStaffUpdateMinutesAgo, ...rest } = seed;
  const hash = staffPinHash();
  return {
    ...rest,
    lastStaffUpdateAtMs: nowMs - lastStaffUpdateMinutesAgo * 60 * 1000,
    ...(hash ? { staffPinHash: hash } : {}),
  };
}

export function allSeedRecords(nowMs: number): ShelterRecord[] {
  return SHELTER_SEED.map((seed) => seedToRecord(seed, nowMs));
}
