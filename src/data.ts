/**
 * AeroOps · arayüz veri katmanı.
 *
 * Kanonik AODB kayıtları `src/aodb/` altında üretilir (contract → mockSource →
 * projection). Bu dosya projeksiyonu dışa açar, türetilmiş uçuş durumunu
 * hesaplar ve demo simülasyonunu çalıştırır.
 *
 * Not: Gerçek entegrasyonda AODB'den gelen AIDX mesajları kanonik kayıtları
 * günceller; `advanceFlights` yalnızca bu prototipteki mock olay akışıdır.
 */

import {
  ACDM_MILESTONES,
  AIRCRAFT,
  AIRLINES,
  DELAY_REASONS,
  MILESTONE_DEFS,
  MIN,
  NARROW_TYPES,
  ROUTES,
  STANDS,
  TURNAROUND_BASE,
  WIDE_TYPES,
} from "./aodb/reference";
import type { AodbSnapshot } from "./aodb/contract";
import { createMockAodb } from "./aodb/mockSource";
import { projectAodb } from "./aodb/projection";
import type {
  AcdmView,
  AcType,
  AircraftSpec,
  Airline,
  Flight,
  Milestone,
  MilestoneDef,
  MilestoneKey,
  Stand,
} from "./viewModel";

export {
  ACDM_MILESTONES,
  AIRCRAFT,
  AIRLINES,
  DELAY_REASONS,
  MILESTONE_DEFS,
  MIN,
  NARROW_TYPES,
  ROUTES,
  STANDS,
  TURNAROUND_BASE,
  WIDE_TYPES,
};
export type {
  AcdmView,
  AcType,
  AircraftSpec,
  Airline,
  Flight,
  Milestone,
  MilestoneDef,
  MilestoneKey,
  Stand,
};
export type { AcdmMilestoneDef } from "./aodb/reference";

/**
 * Mock AODB anlık görüntüsünü üretir ve arayüz modeline projekte eder.
 * `snapshot` yalnızca teşhis/örnek mesaj incelemesi için döndürülür.
 */
export function buildFlights(now: number): {
  flights: Flight[];
  stands: Stand[];
  snapshot: AodbSnapshot;
} {
  const snapshot = createMockAodb(now);
  const view = projectAodb(snapshot);
  return { ...view, snapshot };
}

/* ------------------------------------------------------------------ */
/* türetilmiş durum                                                    */
/* ------------------------------------------------------------------ */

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
  acdm: AcdmView | null;
}

/**
 * A-CDM slot durumunu canlı plan/gerçekleşen veriden türetir. Kaynak hedef
 * `slotStatus` alanı yalnızca başlangıç değeridir; UI her zaman güncel durumu
 * gösterir.
 */
function deriveAcdm(f: Flight): AcdmView | null {
  const acdm = f.acdm;
  if (!acdm) return null;
  if (acdm.ctot === null) return { ...acdm, slotStatus: "NOT_REGULATED" };

  const offBlock = f.milestones[f.milestones.length - 1];
  if (offBlock.actual !== null) {
    // CTOT bir kalkış slotudur; erken off-block tek başına slot ihlali değildir,
    // uçak pist başında bekleyebilir. Geç off-block ise slotun kaçtığını gösterir.
    const delta = offBlock.actual - acdm.ctot;
    return {
      ...acdm,
      slotStatus: delta > 15 * MIN ? "MISSED" : Math.abs(delta) <= 15 * MIN ? "OK" : "AT_RISK",
    };
  }
  // Henüz off-block yok: hedef saatler değiştikçe güncellenen kaynak durumu kullan.
  return acdm;
}

function shiftAcdm(acdm: AcdmView, delta: number): AcdmView {
  const tsat = acdm.tsat + delta;
  const nominalTtot = tsat + acdm.taxiOutMin * MIN;
  const slotStatus =
    acdm.ctot === null
      ? "NOT_REGULATED"
      : acdm.slotStatus === "MISSED"
        ? "MISSED"
        : nominalTtot > acdm.ctot + 5 * MIN
          ? "MISSED"
          : nominalTtot > acdm.ctot - 5 * MIN
            ? "AT_RISK"
            : acdm.slotStatus === "OK"
              ? "OK"
              : "PENDING";

  return {
    ...acdm,
    tobt: acdm.tobt + delta,
    tsat,
    // CTOT havayolu tarafından kaydırılamayan ATFM slotudur; sabit kalır.
    ttot: acdm.ctot ?? acdm.ttot + delta,
    slotStatus,
    lastUpdated: Date.now(),
  };
}

export function viewFlight(f: Flight, now: number): FlightView {
  let activeTaken = false;
  const milestones: MilestoneView[] = f.milestones.map((m) => {
    let state: MilestoneView["state"];
    if (m.actual !== null) {
      state = "done";
    } else if (!activeTaken && m.planned <= now) {
      state = "active";
      activeTaken = true;
    } else {
      state = "pending";
    }
    const slipMin = Math.round(((m.actual ?? now) - m.planned) / MIN);
    return { ...m, state, slipMin };
  });

  const done = milestones.filter((m) => m.state === "done").length;
  const active = milestones.find((m) => m.state === "active") ?? null;
  const onBlockActual = f.milestones[0].actual;
  const delayMin = Math.max(
    0,
    ...milestones.map((m) => (m.state === "pending" ? 0 : Math.max(0, m.slipMin))),
  );

  let phase: Phase;
  if (onBlockActual === null) phase = "expected";
  else if (active?.key === "pushback") phase = "pushback";
  else if (active?.key === "board") phase = "boarding";
  else if (delayMin >= 5) phase = "delayed";
  else phase = "turnaround";

  return {
    phase,
    progress: done / milestones.length,
    milestones,
    active,
    delayMin,
    onBlockActual,
    ready: done === milestones.length,
    acdm: deriveAcdm(f),
  };
}

export const PHASE_LABEL: Record<Phase, string> = {
  expected: "Yaklaşıyor",
  turnaround: "Turnaround",
  boarding: "Biniş",
  pushback: "Push-back",
  delayed: "Gecikme",
};

/** UI renkleri (CSS ve 3D sahnede ortak) */
export const PHASE_COLOR: Record<Phase, string> = {
  expected: "#60a5fa",
  turnaround: "#34d399",
  boarding: "#22d3ee",
  pushback: "#a78bfa",
  delayed: "#fbbf24",
};

export function fmtTime(ts: number | null): string {
  if (ts === null) return "--:--";
  return new Intl.DateTimeFormat("tr-TR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Istanbul",
  }).format(new Date(ts));
}

export function fmtClock(ts: number): string {
  return new Intl.DateTimeFormat("tr-TR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "Europe/Istanbul",
  }).format(new Date(ts));
}

export function fmtDate(ts: number): string {
  return new Intl.DateTimeFormat("tr-TR", {
    day: "2-digit",
    month: "short",
    timeZone: "Europe/Istanbul",
  }).format(new Date(ts));
}

export function minutesUntil(ts: number, now: number): string {
  const diff = Math.round((ts - now) / MIN);
  if (diff <= -1) return `${Math.abs(diff)} dk önce`;
  if (diff === 0) return "şimdi";
  return `${diff} dk`;
}

/**
 * Uçak tipi değişince (equipment swap) turnaround planını yeni tipe göre kurar.
 * On-block planı sabit kalır; adım aralıkları yeni tipin turnaround süresine ölçeklenir.
 * Mevcut plan kayması (delay) korunur, gerçekleşmiş adımlara dokunulmaz.
 */
export function retimeTurnaround(flight: Flight, acType: AcType): Flight {
  if (flight.acType === acType) return flight;
  // geçmişi yeniden yazma: yalnızca henüz başlamamış turnaround'lar yeniden planlanır
  if (flight.milestones.some((m) => m.actual !== null)) return flight;

  const anchor = flight.milestones[0].planned;
  const oldScale = AIRCRAFT[flight.acType].turnaround / TURNAROUND_BASE;
  const newScale = AIRCRAFT[acType].turnaround / TURNAROUND_BASE;

  // mevcut planda birikmiş gecikmeyi (standart programa göre sapma) koru
  let oldOffset = 0;
  let slip = 0;
  flight.milestones.forEach((m, i) => {
    if (i > 0) oldOffset += MILESTONE_DEFS[i].dur * oldScale * MIN;
    slip = Math.max(slip, m.planned - (anchor + oldOffset));
  });

  let offset = 0;
  const milestones = flight.milestones.map((m, i) => {
    if (i > 0) offset += MILESTONE_DEFS[i].dur * newScale * MIN;
    return { ...m, planned: anchor + offset + (i === 0 ? 0 : slip) };
  });
  const delta = milestones[milestones.length - 1].planned - flight.etd;

  return {
    ...flight,
    acType,
    milestones,
    etd: milestones[milestones.length - 1].planned,
    acdm: flight.acdm ? shiftAcdm(flight.acdm, delta) : null,
  };
}

/**
 * Demo simülasyonu: zamanı gelmiş bir milestone'u tamamlar, arada bir uçuşu
 * geciktirir. Gerçek entegrasyonda bunun yerini AIDX `TurnaroundEvent` /
 * `FlightStatus` mesajlarının kanonik store'a uygulanması alır.
 */
export function advanceFlights(flights: Flight[], now: number): Flight[] {
  if (flights.length === 0) return flights;

  const ready = flights.filter((f) => {
    const next = f.milestones.find((m) => m.actual === null);
    return next !== undefined && next.planned <= now;
  });

  if (ready.length === 0) {
    // sıradaki adımı olan bir uçuşa küçük gecikme ekle
    const upcoming = flights.filter((f) => f.milestones.some((m) => m.actual === null));
    if (upcoming.length === 0) return flights;
    const target = upcoming[Math.floor(Math.random() * upcoming.length)];
    const idx = target.milestones.findIndex((m) => m.actual === null);
    const delta = (2 + Math.random() * 4) * MIN;
    return flights.map((f) => {
      if (f.id !== target.id) return f;
      const milestones = f.milestones.map((m, i) =>
        i >= idx ? { ...m, planned: m.planned + delta } : m,
      );
      return {
        ...f,
        // gecikme sonraki adımlara ve A-CDM hedeflerine de yansır; plan süresi kısalmaz
        milestones,
        etd: milestones[milestones.length - 1].planned,
        acdm: f.acdm ? shiftAcdm(f.acdm, delta) : null,
      };
    });
  }

  const target = ready[Math.floor(Math.random() * ready.length)];
  const idx = target.milestones.findIndex((m) => m.actual === null);
  const prevActual = idx > 0 ? target.milestones[idx - 1].actual : null;
  const actual = Math.max(now, (prevActual ?? now) + 20_000);

  return flights.map((f) => {
    if (f.id !== target.id) return f;
    return {
      ...f,
      milestones: f.milestones.map((m, i) => (i === idx ? { ...m, actual } : m)),
    };
  });
}
