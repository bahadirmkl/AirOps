/**
 * AeroOps · referans verisi (master data).
 *
 * Uçak tipleri, havayolları, rotalar, milestone tanımları ve stand yerleşimi.
 * Kanonik AODB kayıtları bu referansa kodlarla bağlanır; arayüz etiketleri
 * (Türkçe ad, renk) yalnızca projeksiyon sırasında çözülür.
 */

import type { AcType, AircraftSpec, Airline, MilestoneDef, Stand } from "../viewModel";
import type { AcdmMilestoneCode, MilestoneCode } from "./contract";

export const MIN = 60_000;

export const AIRCRAFT: Record<AcType, AircraftSpec> = {
  A320neo: {
    type: "A320neo",
    length: 37.6,
    span: 35.8,
    radius: 2.0,
    heavy: false,
    turnaround: 38,
    seats: 180,
  },
  A321neo: {
    type: "A321neo",
    length: 44.5,
    span: 35.8,
    radius: 2.0,
    heavy: false,
    turnaround: 42,
    seats: 220,
  },
  "B737-8": {
    type: "B737-8",
    length: 39.5,
    span: 35.9,
    radius: 1.9,
    heavy: false,
    turnaround: 38,
    seats: 189,
  },
  "A330-300": {
    type: "A330-300",
    length: 63.7,
    span: 60.3,
    radius: 2.8,
    heavy: true,
    turnaround: 70,
    seats: 289,
  },
  "B777-300ER": {
    type: "B777-300ER",
    length: 73.9,
    span: 64.8,
    radius: 3.1,
    heavy: true,
    turnaround: 78,
    seats: 349,
  },
  "B787-9": {
    type: "B787-9",
    length: 62.8,
    span: 60.1,
    radius: 2.9,
    heavy: true,
    turnaround: 72,
    seats: 300,
  },
  "A350-900": {
    type: "A350-900",
    length: 66.8,
    span: 64.8,
    radius: 2.9,
    heavy: true,
    turnaround: 74,
    seats: 325,
  },
};

/** Kanonik AODB kaydındaki ICAO tip kodu → arayüz modeli */
export const MODEL_BY_ICAO_TYPE: Record<string, AcType> = {
  A20N: "A320neo",
  A21N: "A321neo",
  A320: "A320neo",
  A321: "A321neo",
  B38M: "B737-8",
  B738: "B737-8",
  B39M: "B737-8",
  A332: "A330-300",
  A333: "A330-300",
  B77W: "B777-300ER",
  B77L: "B777-300ER",
  B772: "B777-300ER",
  B788: "B787-9",
  B789: "B787-9",
  B78X: "B787-9",
  A359: "A350-900",
  A35K: "A350-900",
};

export const ICAO_TYPE_BY_MODEL: Record<AcType, string> = {
  A320neo: "A20N",
  A321neo: "A21N",
  "B737-8": "B38M",
  "A330-300": "A333",
  "B777-300ER": "B77W",
  "B787-9": "B789",
  "A350-900": "A359",
};

/** IATA taşıyıcı kodu → operasyonel çağrı adı öneki */
export const ICAO_BY_IATA: Record<string, string> = {
  TK: "THY",
  VF: "TKJ",
  PC: "PGT",
  XQ: "SXS",
  EK: "UAE",
  QR: "QTR",
  LH: "DLH",
  BA: "BAW",
  AF: "AFR",
  W6: "WZZ",
  SU: "AFL",
};

export const AIRLINES: Airline[] = [
  { code: "TK", name: "Turkish Airlines", livery: "#eef2f7", accent: "#c8102e", weight: 3 },
  { code: "VF", name: "AJet", livery: "#e9eef6", accent: "#1e4fa3" },
  { code: "PC", name: "Pegasus", livery: "#f4f6f8", accent: "#f5c518" },
  { code: "XQ", name: "SunExpress", livery: "#f2f6fb", accent: "#0a63b0" },
  { code: "EK", name: "Emirates", livery: "#f3f4f6", accent: "#d71921" },
  { code: "QR", name: "Qatar Airways", livery: "#f2f0ee", accent: "#5c0632" },
  { code: "LH", name: "Lufthansa", livery: "#eef1f5", accent: "#05164d" },
  { code: "BA", name: "British Airways", livery: "#eef1f5", accent: "#1c3f94" },
  { code: "AF", name: "Air France", livery: "#f1f3f7", accent: "#002157" },
  { code: "W6", name: "Wizz Air", livery: "#f3f0f6", accent: "#c6007e" },
  { code: "SU", name: "Aeroflot", livery: "#eef1f5", accent: "#0f3f8c" },
];

export interface Route {
  code: string;
  city: string;
}

export const ROUTES: Route[] = [
  { code: "FRA", city: "Frankfurt" },
  { code: "LHR", city: "Londra" },
  { code: "CDG", city: "Paris" },
  { code: "AMS", city: "Amsterdam" },
  { code: "DXB", city: "Dubai" },
  { code: "DOH", city: "Doha" },
  { code: "JFK", city: "New York" },
  { code: "MUC", city: "Münih" },
  { code: "TLV", city: "Tel Aviv" },
  { code: "BER", city: "Berlin" },
  { code: "MAD", city: "Madrid" },
  { code: "FCO", city: "Roma" },
  { code: "ESB", city: "Ankara" },
  { code: "ADB", city: "İzmir" },
  { code: "AYT", city: "Antalya" },
];

export const MILESTONE_DEFS: MilestoneDef[] = [
  { key: "onblock", code: "ON_BLOCK", label: "Uçak parka oturdu", short: "On-block", dur: 0 },
  { key: "deboard", code: "DEBOARDING", label: "Yolcu indirme", short: "Deboard", dur: 5 },
  { key: "clean", code: "CLEANING", label: "Kabin temizliği", short: "Temizlik", dur: 6 },
  { key: "catering", code: "CATERING", label: "İkram yükleme", short: "Catering", dur: 5 },
  { key: "baggage", code: "BAGGAGE", label: "Bagaj boşaltma / yükleme", short: "Bagaj", dur: 8 },
  { key: "fuel", code: "FUELING", label: "Yakıt ikmali", short: "Yakıt", dur: 6 },
  { key: "board", code: "BOARDING", label: "Yolcu binişi", short: "Biniş", dur: 6 },
  {
    key: "pushback",
    code: "OFF_BLOCK",
    label: "Push-back / off-block",
    short: "Push-back",
    dur: 4,
  },
];

export const TURNAROUND_BASE = MILESTONE_DEFS.reduce((sum, m) => sum + m.dur, 0);

/**
 * A-CDM 16 milestone referansı. `mapsTo`, bu adımın bizim 8 adımlı
 * turnaround zaman çizelgesindeki karşılığını gösterir; boşsa yalnızca
 * A-CDM tarafında izlenen bir olaydır (uçuş planı, radar, kalkış vb.).
 *
 * Numaralandırma tek bir kronolojik çizgi değildir: A-CDM hem gelen hem
 * giden bacağı ve planlama olaylarını aynı sette izler. UI'da bu yüzden
 * `phase` alanıyla gruplanır.
 */
export interface AcdmMilestoneDef {
  number: number;
  code: AcdmMilestoneCode;
  label: string;
  short: string;
  phase: "PLANNING" | "INBOUND" | "TURNAROUND" | "OUTBOUND";
  mapsTo: MilestoneCode[];
}

export const ACDM_MILESTONES: AcdmMilestoneDef[] = [
  {
    number: 1,
    code: "ATC_FPL_ACTIVATION",
    label: "ATC uçuş planı aktivasyonu",
    short: "FPL aktivasyonu",
    phase: "PLANNING",
    mapsTo: [],
  },
  {
    number: 2,
    code: "EOBT_MINUS_2H",
    label: "EOBT -2 saat / CTOT kontrolü",
    short: "EOBT -2s",
    phase: "PLANNING",
    mapsTo: [],
  },
  {
    number: 3,
    code: "OUTSTATION_TAKEOFF",
    label: "Kalkış havalimanından teker kalkışı",
    short: "Outstation",
    phase: "INBOUND",
    mapsTo: [],
  },
  {
    number: 4,
    code: "LOCAL_RADAR_UPDATE",
    label: "Yerel radar güncellemesi (FIR girişi)",
    short: "Radar",
    phase: "INBOUND",
    mapsTo: [],
  },
  {
    number: 5,
    code: "FINAL_APPROACH",
    label: "Son yaklaşma",
    short: "Final",
    phase: "INBOUND",
    mapsTo: [],
  },
  {
    number: 6,
    code: "LANDED",
    label: "İniş (ALDT)",
    short: "Landed",
    phase: "INBOUND",
    mapsTo: [],
  },
  {
    number: 7,
    code: "IN_BLOCK",
    label: "Parka giriş (AIBT)",
    short: "In-block",
    phase: "TURNAROUND",
    mapsTo: ["ON_BLOCK"],
  },
  {
    number: 8,
    code: "AIRCRAFT_AT_GATE",
    label: "Uçak kapıda / yer hizmetleri",
    short: "At gate",
    phase: "TURNAROUND",
    mapsTo: ["DEBOARDING", "CLEANING", "CATERING", "BAGGAGE", "FUELING"],
  },
  {
    number: 9,
    code: "TOBT_UPDATE",
    label: "TOBT güncellemesi",
    short: "TOBT",
    phase: "TURNAROUND",
    mapsTo: [],
  },
  {
    number: 10,
    code: "TSAT_ISSUED",
    label: "TSAT verildi",
    short: "TSAT",
    phase: "TURNAROUND",
    mapsTo: [],
  },
  {
    number: 11,
    code: "BOARDING_START",
    label: "Biniş başladı (ASBT)",
    short: "Boarding",
    phase: "TURNAROUND",
    mapsTo: ["BOARDING"],
  },
  {
    number: 12,
    code: "AIRCRAFT_READY",
    label: "Uçak hazır (ARDT)",
    short: "Ready",
    phase: "TURNAROUND",
    mapsTo: [],
  },
  {
    number: 13,
    code: "STARTUP_REQUEST",
    label: "Motor çalıştırma talebi (ASRT)",
    short: "Start req",
    phase: "TURNAROUND",
    mapsTo: [],
  },
  {
    number: 14,
    code: "STARTUP_APPROVED",
    label: "Motor çalıştırma onayı (ASAT)",
    short: "Start ok",
    phase: "TURNAROUND",
    mapsTo: [],
  },
  {
    number: 15,
    code: "OFF_BLOCK",
    label: "Off-block (AOBT)",
    short: "Off-block",
    phase: "OUTBOUND",
    mapsTo: ["OFF_BLOCK"],
  },
  {
    number: 16,
    code: "TAKEOFF",
    label: "Kalkış (ATOT)",
    short: "Take-off",
    phase: "OUTBOUND",
    mapsTo: [],
  },
];

export const WIDE_TYPES: AcType[] = ["A330-300", "B777-300ER", "B787-9", "A350-900"];
export const NARROW_TYPES: AcType[] = ["A320neo", "A321neo", "B737-8"];

export const DELAY_REASONS = [
  "Yakıt ikmali gecikmesi",
  "Bagaj aktarımı bekleniyor",
  "Kabin temizliği uzadı",
  "İkram aracı gecikti",
  "Slots / CTOT beklemesi",
  "Körük arızası",
];

/* ------------------------------------------------------------------ */
/* apron yerleşimi                                                     */
/* ------------------------------------------------------------------ */

const PIERS: { id: "A" | "B" | "C" | "D"; x: number }[] = [
  { id: "A", x: -58 },
  { id: "B", x: -20 },
  { id: "C", x: 20 },
  { id: "D", x: 58 },
];

const STAND_Z = [-16.5, -8.5, -0.5];

function buildStands(): Stand[] {
  const stands: Stand[] = [];
  for (const pier of PIERS) {
    [-1, 1].forEach((side, sideIndex) => {
      STAND_Z.forEach((z, i) => {
        const n = sideIndex * 3 + i + 1;
        const id = `${pier.id}${String(n).padStart(2, "0")}`;
        const wide = i === 0;
        stands.push({
          id,
          pier: pier.id,
          x: pier.x + side * 8.5,
          z,
          heading: Math.PI,
          wide,
          remote: false,
          gate: `${pier.id}${10 + n}`,
          flightId: null,
        });
      });
    });
  }
  [-60, -36, -12, 12, 36, 60].forEach((x, i) => {
    stands.push({
      id: `R${String(i + 1).padStart(2, "0")}`,
      pier: "R",
      x,
      z: 30,
      heading: Math.PI,
      wide: i % 3 === 0,
      remote: true,
      gate: `R${i + 1}`,
      flightId: null,
    });
  });
  return stands;
}

/** Statik stand master verisi (uçuş ataması yok) */
export const STANDS: Stand[] = buildStands();
