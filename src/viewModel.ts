/**
 * AeroOps · arayüz modeli.
 *
 * Kanonik AODB kayıtları (src/aodb/contract.ts) bu tiplere projekte edilir.
 * Buradaki alanlar epoch milisaniye ve sunuma hazır etiketler içerir; kanonik
 * model ise ISO 8601, IATA/ICAO kodları ve kaynak bilgisi kullanır.
 */

import type { AcdmSlotStatus, AcdmTargetSource, MilestoneCode } from "./aodb/contract";

export type AcType =
  "A320neo" | "A321neo" | "B737-8" | "A330-300" | "B777-300ER" | "B787-9" | "A350-900";

export interface AircraftSpec {
  type: AcType;
  /** metre */
  length: number;
  span: number;
  radius: number;
  heavy: boolean;
  /** dakika, standart turnaround süresi */
  turnaround: number;
  seats: number;
}

export interface Airline {
  code: string;
  name: string;
  /** gövde rengi */
  livery: string;
  /** kuyruk / motor vurgusu */
  accent: string;
  /** mock dağılım ağırlığı; kanonik kayıt değil, yalnızca örnek üretimi için */
  weight?: number;
}

export type MilestoneKey =
  "onblock" | "deboard" | "clean" | "catering" | "baggage" | "fuel" | "board" | "pushback";

export interface MilestoneDef {
  key: MilestoneKey;
  /** Kanonik AODB/A-CDM olay kodu */
  code: MilestoneCode;
  label: string;
  short: string;
  /** dakika (A320 referans) */
  dur: number;
}

export interface Milestone {
  key: MilestoneKey;
  label: string;
  short: string;
  planned: number;
  actual: number | null;
}

export interface AcdmView {
  tobt: number;
  tsat: number;
  ctot: number | null;
  ttot: number;
  tobtSource: AcdmTargetSource;
  tsatSource: AcdmTargetSource;
  ctotSource: AcdmTargetSource | null;
  tobtUpdates: number;
  taxiOutMin: number;
  slotStatus: AcdmSlotStatus;
  deicing: boolean;
  lastUpdated: number;
}

export interface Flight {
  id: string;
  flightNo: string;
  airline: Airline;
  acType: AcType;
  /** ADS-B'den gelen tam tip kodu (ör. B77L); varsa arayüzde acType yerine gösterilir */
  liveType?: string;
  /** Bu AODB kaydına bağlanan ADS-B uçağının hex'i (eşleşmeyi sabit tutmak için) */
  liveHex?: string;
  registration: string;
  direction: "dep" | "arr";
  origin: string;
  destination: string;
  originCity: string;
  destinationCity: string;
  sta: number;
  etd: number;
  gate: string;
  standId: string;
  pax: number;
  seats: number;
  bags: number;
  delayReason: string | null;
  milestones: Milestone[];
  acdm: AcdmView | null;
}

export interface Stand {
  id: string;
  pier: "A" | "B" | "C" | "D" | "R";
  /** metre / 10 ölçeğinde dünya koordinatı */
  x: number;
  z: number;
  /** uçağın burnunun baktığı yön (radyan) */
  heading: number;
  wide: boolean;
  remote: boolean;
  gate: string;
  flightId: string | null;
}

export type Phase = "expected" | "turnaround" | "boarding" | "pushback" | "delayed";

export interface MilestoneView extends Milestone {
  state: "done" | "active" | "pending";
  slipMin: number;
}

export interface FlightView {
  phase: Phase;
  progress: number;
  milestones: MilestoneView[];
  active: MilestoneView | null;
  delayMin: number;
  onBlockActual: number | null;
  ready: boolean;
}
