/**
 * Lightweight unit tests for the frozen contract helpers and the seed data
 * invariants the demo story depends on. Run with:
 *   npx tsx --test tests/contract.test.ts
 *
 * Ranking and voice-parsing modules live in other tracks and do not exist
 * yet, so this file tests only what is real today: staleness, hold codes,
 * counter invariants, and the filmed seed rows.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  HOLD_CODE_PATTERN,
  SECTIONS,
  STALENESS_THRESHOLD_MS,
  displayHoldCode,
  isConfirmed,
  isHoldCode,
  normalizeHoldCode,
  sectionCounters,
  type ShelterSeed,
} from '../shared/contract';

const shelters = JSON.parse(readFileSync(new URL('../data/shelters.json', import.meta.url), 'utf8')) as ShelterSeed[];

function byId(shelterId: string): ShelterSeed {
  const found = shelters.find((s) => s.shelterId === shelterId);
  if (!found) throw new Error(`seed data is missing ${shelterId}`);
  return found;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

test('staleness boundary is exactly 90 minutes', () => {
  const now = 1_700_000_000_000;
  assert.equal(isConfirmed(now - STALENESS_THRESHOLD_MS, now), true);
  assert.equal(isConfirmed(now - STALENESS_THRESHOLD_MS - 1, now), false);
  assert.equal(isConfirmed(now, now), true);
});

test('hold code helpers accept only the unambiguous RB-XXXXX alphabet', () => {
  assert.equal(displayHoldCode('7K4P2'), 'RB-7K4P2');
  assert.equal(displayHoldCode('RB-7K4P2'), 'RB-7K4P2');
  assert.equal(normalizeHoldCode(' rb-7k4p2 '), '7K4P2');
  assert.equal(isHoldCode('RB-7K4P2'), true);
  assert.equal(isHoldCode('7K4P2'), true);
  assert.equal(HOLD_CODE_PATTERN.test('RB-7K4P2'), true);
  assert.equal(isHoldCode('RB-7K4PO'), false, 'letter O is excluded');
  assert.equal(isHoldCode('RB-7K4P0'), false, 'digit 0 is excluded');
  assert.equal(isHoldCode('RB-7K4P'), false, 'too short');
  assert.equal(isHoldCode('RB-7K4P22'), false, 'too long');
});

test('seed data has 25 unique shelters with counter invariants intact', () => {
  assert.equal(shelters.length, 25);
  assert.equal(new Set(shelters.map((s) => s.shelterId)).size, 25);
  for (const shelter of shelters) {
    for (const section of SECTIONS) {
      const c = sectionCounters(shelter, section);
      assert.equal(c.avail + c.held + c.headroom, c.cap, `${shelter.shelterId} ${section}`);
      assert.ok(c.avail >= 0 && c.held >= 0 && c.headroom >= 0 && c.cap >= 0);
    }
  }
});

test('filmed rows match the demo story exactly', () => {
  assert.deepEqual(sectionCounters(byId('paharganj-mandir'), 'family'), { cap: 12, avail: 1, held: 2, headroom: 9 });
  assert.deepEqual(sectionCounters(byId('ajmeri-gate'), 'family'), { cap: 18, avail: 3, held: 0, headroom: 15 });
  assert.deepEqual(sectionCounters(byId('kamla-market'), 'family'), { cap: 20, avail: 5, held: 0, headroom: 15 });
  assert.deepEqual(sectionCounters(byId('sadar-bazaar'), 'family'), { cap: 16, avail: 4, held: 1, headroom: 11 });
  assert.equal(byId('paharganj-mandir').lastStaffUpdateMinutesAgo, 4);
  assert.equal(byId('ajmeri-gate').lastStaffUpdateMinutesAgo, 2);
  assert.equal(byId('kamla-market').lastStaffUpdateMinutesAgo, 100);
  assert.equal(byId('sadar-bazaar').lastStaffUpdateMinutesAgo, 6);
});

test('kamla-market is closer than sadar-bazaar but unconfirmed, sadar-bazaar is confirmed', () => {
  const ndls = { lat: 28.6427, lng: 77.2193 };
  const kamla = byId('kamla-market');
  const sadar = byId('sadar-bazaar');
  const kamlaKm = haversineKm(ndls.lat, ndls.lng, kamla.lat, kamla.lng);
  const sadarKm = haversineKm(ndls.lat, ndls.lng, sadar.lat, sadar.lng);
  assert.ok(kamlaKm < sadarKm, `kamla ${kamlaKm} km should be closer than sadar ${sadarKm} km`);
  const now = Date.now();
  assert.equal(isConfirmed(now - kamla.lastStaffUpdateMinutesAgo * 60_000, now), false);
  assert.equal(isConfirmed(now - sadar.lastStaffUpdateMinutesAgo * 60_000, now), true);
});
