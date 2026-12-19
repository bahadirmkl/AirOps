/**
 * AeroOps · test yardımcıları.
 *
 * Uçuş/A-CDM/canlı uçak nesnelerini sabit bir "şimdi" etrafında kurar; böylece
 * testler `Date.now()`'a ve mock seed'in mutlak zamanlarına bağlı kalmaz.
 */

import { MILESTONE_DEFS, MIN } from "../aodb/reference";
import type { LiveAircraft } from "../live";
import type { AcdmView, Airline, Flight, Milestone } from "../viewModel";

/** Testlerde sabit referans anı (2026-10-27 12:00 UTC) */
export const NOW = Date.parse("2026-10-27T12:00:00.000Z");

export const TEST_AIRLINE: Airline = {
  code: "TK",
  name: "Turkish Airlines",
  livery: "#eef2f7",
  accent: "#c8102e",
};

export interface MilestonePlanOptions {
  /** On-block planı (epoch ms) */
  start: number;
  /** Turnaround ölçeği; 1 = A320neo referansı */
  scale?: number;
  /** Adım başına gerçekleşme zamanı; `null` planlanmış ama gerçekleşmemiş demek */
  actuals?: (number | null)[];
  /** On-block sonrası adımlara eklenen plan kayması (dakika) */
  slipMin?: number;
}

export function makeMilestones({
  start,
  scale = 1,
  actuals = [],
  slipMin = 0,
}: MilestonePlanOptions): Milestone[] {
  let cursor = start;
  return MILESTONE_DEFS.map((def, i) => {
    if (i > 0) cursor += def.dur * scale * MIN;
    return {
      key: def.key,
      label: def.label,
      short: def.short,
      planned: cursor + (i === 0 ? 0 : slipMin * MIN),
      actual: actuals[i] ?? null,
    };
  });
}

export function makeAcdm(over: Partial<AcdmView> = {}): AcdmView {
  return {
    tobt: NOW + 10 * MIN,
    tsat: NOW + 20 * MIN,
    ctot: NOW + 45 * MIN,
    ttot: NOW + 45 * MIN,
    tobtSource: "AODB",
    tsatSource: "A-CDM",
    ctotSource: "A-CDM",
    tobtUpdates: 0,
    taxiOutMin: 15,
    slotStatus: "PENDING",
    deicing: false,
    lastUpdated: NOW,
    ...over,
  };
}

export function makeFlight(over: Partial<Flight> = {}): Flight {
  const milestones = over.milestones ?? makeMilestones({ start: NOW - 60 * MIN });
  return {
    id: "F-TEST-1",
    flightNo: "TK 1985",
    airline: TEST_AIRLINE,
    acType: "A320neo",
    registration: "TC-JAA",
    direction: "arr",
    origin: "FRA",
    destination: "IST",
    originCity: "Frankfurt",
    destinationCity: "İstanbul",
    sta: milestones[0].planned,
    etd: milestones[milestones.length - 1].planned,
    gate: "A11",
    standId: "A01",
    pax: 120,
    seats: 180,
    bags: 150,
    delayReason: null,
    milestones,
    acdm: null,
    ...over,
  };
}

export function makeAircraft(over: Partial<LiveAircraft> = {}): LiveAircraft {
  return {
    hex: "4b1814",
    callsign: "THY1985",
    reg: "TC-JAA",
    typeCode: "A21N",
    lat: 41.2,
    lon: 28.7,
    altFt: 3200,
    onGround: false,
    gsKt: 210,
    track: 90,
    vertFpm: -1200,
    seenSec: 4,
    distKm: 40,
    bearingDeg: 300,
    ...over,
  };
}
