/**
 * AeroOps · mock AODB kaynağı.
 *
 * Arayüzün ihtiyaç duyduğu veriyi doğrudan üretmek yerine, gerçek bir AODB'den
 * gelecek kayıtların kanonik şemasında (contract.ts) üretir. `projection.ts`
 * bunları arayüz modeline çevirir; gerçek entegrasyonda tek değişen, bu dosyanın
 * yerini AIDX adaptörünün almasıdır.
 *
 * Üretim deterministiktir (sabit seed): aynı `now` ile aynı uçuş/stand dağılımı
 * elde edilir. `messages` dizisi, AIDX zarfının nasıl görüneceğini gösteren
 * örnek bir kuyruktur; gerçek bir broker'a gönderilmez.
 */

import {
  AIRCRAFT,
  AIRLINES,
  DELAY_REASONS,
  ICAO_BY_IATA,
  ICAO_TYPE_BY_MODEL,
  MILESTONE_DEFS,
  MIN,
  NARROW_TYPES,
  ROUTES,
  STANDS,
  TURNAROUND_BASE,
  WIDE_TYPES,
} from "./reference";
import {
  AODB_SCHEMA_VERSION,
  type AcdmSlotStatus,
  type AcdmTargetSource,
  type AcdmTargets,
  type AircraftIdentity,
  type AidxEnvelope,
  type AidxMessageType,
  type AidxPayloadByType,
  type AodbSnapshot,
  type FlightLeg,
  type FlightStatus,
  type MilestoneCode,
  type StandAssignment,
  type StandMaster,
  type TurnaroundMilestoneRecord,
  type TurnaroundRecord,
} from "./contract";
import type { AcType, Airline } from "../viewModel";

/* ------------------------------------------------------------------ */
/* deterministik rastgelelik                                           */
/* ------------------------------------------------------------------ */

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function regFor(airline: Airline, rng: () => number): string {
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const L = () => letters[Math.floor(rng() * letters.length)];
  switch (airline.code) {
    case "TK":
      return `TC-J${L()}${L()}`;
    case "VF":
      return `TC-A${L()}${L()}`;
    case "PC":
      return `TC-N${L()}${L()}`;
    case "XQ":
      return `TC-S${L()}${L()}`;
    case "EK":
      return `A6-E${L()}`;
    case "QR":
      return `A7-B${L()}`;
    case "LH":
      return `D-AI${L()}`;
    case "BA":
      return `G-EU${L()}`;
    case "AF":
      return `F-GTA${L()}`;
    case "W6":
      return `HA-LV${L()}`;
    default:
      return `RA-73${L()}`;
  }
}

function pickAirline(rng: () => number): Airline {
  const total = AIRLINES.reduce((sum, airline) => sum + (airline.weight ?? 1), 0);
  let roll = rng() * total;
  for (const airline of AIRLINES) {
    roll -= airline.weight ?? 1;
    if (roll < 0) return airline;
  }
  return AIRLINES[AIRLINES.length - 1];
}

function flightNumber(airline: Airline, rng: () => number): string {
  const base: Record<string, [number, number]> = {
    TK: [1000, 2600],
    VF: [3000, 3900],
    PC: [2000, 2900],
    XQ: [700, 900],
    EK: [120, 130],
    QR: [240, 250],
    LH: [1300, 1400],
    BA: [670, 690],
    AF: [1390, 1400],
    W6: [3700, 3800],
    SU: [210, 220],
  };
  const [lo, hi] = base[airline.code] ?? [100, 999];
  return `${airline.code} ${Math.floor(lo + rng() * (hi - lo))}`;
}

/* ------------------------------------------------------------------ */
/* yardımcılar                                                         */
/* ------------------------------------------------------------------ */

const iso = (ms: number) => new Date(ms).toISOString();

function dayKey(ms: number): string {
  // operasyon günü havalimanı yerel saatine göre (Europe/Istanbul)
  const local = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
  return local.replace(/-/g, "");
}

function statusFor(milestones: { code: MilestoneCode; actual: number | null }[]): FlightStatus {
  if (!milestones[0]?.actual) return "EXPECTED";
  if (milestones[milestones.length - 1]?.actual) return "OFF_BLOCK";
  const next = milestones.find((m) => m.actual === null);
  if (next?.code === "BOARDING") return "BOARDING";
  return "TURNAROUND";
}

interface SeedPlan {
  standId: string;
  /** on-block kaç dakika önce (+), uçak henüz yaklaşıyorsa (-) */
  sinceBlockMin: number;
}

/* ------------------------------------------------------------------ */
/* üretim                                                              */
/* ------------------------------------------------------------------ */

/**
 * Açılışta çalışan mock AODB: 30 standın 22'sini doldurur.
 * 2 stand "uçak yaklaşıyor" (henüz park etmemiş), kalanı boş.
 * Yaklaşan uçuşların havayolusu, ADS-B eşleştirmesi için IST'te yoğun olan
 * taşıyıcılardan (TK / PC) seçilir.
 */
export function createMockAodb(now: number): AodbSnapshot {
  const nowIso = iso(now);
  const rng = mulberry32(20261025);

  const stands: StandMaster[] = STANDS.map((s) => ({
    standId: s.id,
    pier: s.pier,
    gate: s.gate,
    remote: s.remote,
    wideBody: s.wide,
    position: {
      x: s.x,
      z: s.z,
      headingDeg: (s.heading * 180) / Math.PI,
    },
  }));

  const plans: SeedPlan[] = [];
  const occupancy = [
    2, 6, 14, 22, 30, 40, 48, 55, 61, 10, 18, 26, 34, 44, 52, 4, 12, 20, 28, 36, -14, -6,
  ];
  const free = new Set([3, 9, 17, 25, 5, 21, 12, 28]);

  for (let i = 0; i < STANDS.length; i++) {
    if (free.has(i)) continue;
    const stand = STANDS[i];
    let offset: number;
    if (plans.length < occupancy.length) {
      offset = occupancy[plans.length];
    } else {
      offset = Math.round((rng() * 70 - 15) * 10) / 10;
    }
    plans.push({ standId: stand.id, sinceBlockMin: offset });
  }

  const legs: FlightLeg[] = [];
  const turnarounds: TurnaroundRecord[] = [];
  const assignments: StandAssignment[] = [];
  const usedFlightKeys = new Set<string>();
  let inboundSeen = 0;

  for (const plan of plans) {
    const stand = STANDS.find((s) => s.id === plan.standId)!;
    const inbound = plan.sinceBlockMin < 0;
    const airline = inbound
      ? AIRLINES.find((a) => a.code === (inboundSeen++ === 0 ? "TK" : "PC"))!
      : pickAirline(rng);
    const acType: AcType = stand.wide
      ? WIDE_TYPES[Math.floor(rng() * WIDE_TYPES.length)]
      : NARROW_TYPES[Math.floor(rng() * NARROW_TYPES.length)];
    const spec = AIRCRAFT[acType];
    const route = ROUTES[Math.floor(rng() * ROUTES.length)];
    const direction: "dep" | "arr" = rng() > 0.42 ? "dep" : "arr";
    const sinceBlock =
      plan.sinceBlockMin > 0
        ? Math.min(plan.sinceBlockMin, spec.turnaround * 0.82)
        : plan.sinceBlockMin;
    const onBlock = now - sinceBlock * MIN;
    const scale = spec.turnaround / TURNAROUND_BASE;

    let cursor = onBlock;
    let prevActual: number | null = null;
    const milestones = MILESTONE_DEFS.map((def, i) => {
      if (i > 0) cursor += def.dur * scale * MIN;
      let actual: number | null =
        i === 0
          ? onBlock <= now
            ? onBlock
            : null
          : cursor <= now - 40_000
            ? cursor + (rng() > 0.78 ? (2 + rng() * 7) * MIN : (rng() - 0.4) * 2 * MIN)
            : null;
      if (actual !== null) {
        actual = Math.max(actual, (prevActual ?? actual) + 20_000);
        prevActual = actual;
      }
      return {
        code: def.code,
        planned: i === 0 ? onBlock : cursor,
        actual,
      };
    });

    const delayMin = Math.max(
      0,
      ...milestones.map((m) => (m.actual === null ? 0 : Math.round((m.actual - m.planned) / MIN))),
    );

    const seats = spec.seats;
    const pax = Math.round(seats * (0.62 + rng() * 0.33));

    // RNG sırası bilinçli olarak korunuyor: uçuş no → tescil → kapı → bagaj → gecikme
    const flightNo = flightNumber(airline, rng);
    const [carrier, number] = flightNo.split(" ");
    const registration = regFor(airline, rng);
    const gate = stand.gate + (rng() > 0.5 ? "B" : "A");
    const bags = Math.round(pax * (0.7 + rng() * 0.5));
    const delayReason =
      delayMin >= 5 ? DELAY_REASONS[Math.floor(rng() * DELAY_REASONS.length)] : null;
    const lastPlanned = milestones[milestones.length - 1].planned;

    // A-CDM hedefleri: TOBT çıkış bacağının hedef off-block zamanıdır.
    // Gecikme varsa havayolu/yer hizmeti TOBT'yi ileri çeker; CTOT ise
    // havayolu tarafından değiştirilemeyen ATFM slotu olarak sabit kalır.
    const taxiOutMin = 12 + Math.round(rng() * 8);
    const regulated = rng() > 0.42;
    const tobt = lastPlanned + (delayMin >= 5 ? delayMin * MIN : 0);
    const tsat = tobt + (3 + Math.round(rng() * 4)) * MIN;
    const nominalTtot = tsat + taxiOutMin * MIN;
    const ctot = regulated ? nominalTtot + Math.round(rng() * 24 - 8) * MIN : null;
    const ttot = ctot ?? nominalTtot;
    const tobtSource: AcdmTargetSource = delayMin >= 5 ? (rng() > 0.5 ? "AO" : "GH") : "AODB";
    const tobtUpdates = delayMin >= 5 ? 1 + Math.floor(rng() * 3) : 0;
    const actualOffBlock = milestones[milestones.length - 1].actual;
    const slotStatus: AcdmSlotStatus =
      ctot === null
        ? "NOT_REGULATED"
        : actualOffBlock !== null
          ? Math.abs(actualOffBlock - ctot) <= 15 * MIN
            ? "OK"
            : "MISSED"
          : nominalTtot > ctot
            ? "AT_RISK"
            : "PENDING";
    const acdm: AcdmTargets = {
      tobt: iso(tobt),
      tsat: iso(tsat),
      ...(ctot !== null ? { ctot: iso(ctot), ctotSource: "A-CDM" as const } : {}),
      ttot: iso(ttot),
      tobtSource,
      tsatSource: "A-CDM",
      tobtUpdates,
      taxiOutMin,
      slotStatus,
      deicing: rng() > 0.9,
      lastUpdated: nowIso,
    };

    const baseKey = `IST-${dayKey(onBlock)}-${carrier}${number}`;
    let flightKey = baseKey;
    let keySuffix = 2;
    let designatorSuffix: string | undefined;
    while (usedFlightKeys.has(flightKey)) {
      designatorSuffix = String(keySuffix);
      flightKey = `${baseKey}-${keySuffix++}`;
    }
    usedFlightKeys.add(flightKey);

    const legId = `F-${stand.id}`;
    const ist = { code: "IST", city: "İstanbul" };
    const routePoint = { code: route.code, city: route.city };
    const origin = direction === "dep" ? ist : routePoint;
    const destination = direction === "dep" ? routePoint : ist;

    const aircraft: AircraftIdentity = {
      typeCode: ICAO_TYPE_BY_MODEL[acType],
      model: acType,
      registration,
    };

    legs.push({
      legId,
      flightKey,
      airport: "IST",
      direction: direction === "dep" ? "DEPARTURE" : "ARRIVAL",
      designator: { carrier, number, ...(designatorSuffix ? { suffix: designatorSuffix } : {}) },
      callsign: `${ICAO_BY_IATA[carrier] ?? carrier}${number}`,
      aircraft,
      origin,
      destination,
      // bacağın kendi plan zamanı: varışta on-block, kalkışta off-block
      scheduled: iso(direction === "dep" ? lastPlanned : onBlock),
      status: statusFor(milestones),
      standId: stand.id,
      gate,
      pax,
      seats,
      bags,
      delayReason,
      source: "MOCK",
      lastUpdated: nowIso,
    });

    const recordMilestones: TurnaroundMilestoneRecord[] = milestones.map((m) => ({
      code: m.code,
      planned: iso(m.planned),
      ...(m.actual !== null ? { actual: iso(m.actual) } : {}),
      source: "MOCK",
    }));

    turnarounds.push({
      turnaroundId: `TURN-${stand.id}`,
      airport: "IST",
      flightKey,
      standId: stand.id,
      ...(direction === "arr" ? { inboundLegId: legId } : { outboundLegId: legId }),
      milestones: recordMilestones,
      acdm,
      source: "MOCK",
      lastUpdated: nowIso,
    });

    assignments.push({
      assignmentId: `ASG-${stand.id}`,
      flightKey,
      standId: stand.id,
      gate,
      validFrom: iso(onBlock - 3 * 60 * MIN),
      validTo: iso(lastPlanned + 30 * MIN),
      source: "MOCK",
    });
  }

  /* ---------------- örnek AIDX mesaj kuyruğu ---------------- */

  const messages: AidxEnvelope[] = [];
  let seq = 0;

  const message = <T extends AidxMessageType>(
    type: T,
    payload: AidxPayloadByType[T],
    occurredAt: string,
  ): AidxEnvelope<T> =>
    ({
      messageId: `MSG-${String(++seq).padStart(5, "0")}`,
      schemaVersion: AODB_SCHEMA_VERSION,
      type,
      occurredAt,
      airport: "IST",
      source: { system: "MOCK", systemId: "aeroops-mock-aodb" },
      payload,
    }) as AidxEnvelope<T>;

  for (const leg of legs) {
    messages.push(message("FlightSchedule", { leg }, nowIso));
    messages.push(
      message("FlightStatus", { flightKey: leg.flightKey, status: leg.status }, leg.lastUpdated),
    );
  }
  for (const assignment of assignments) {
    messages.push(message("StandAssignment", { assignment }, nowIso));
  }
  for (const turnaround of turnarounds) {
    for (const milestone of turnaround.milestones) {
      messages.push(
        message(
          "TurnaroundEvent",
          {
            turnaroundId: turnaround.turnaroundId,
            flightKey: turnaround.flightKey,
            milestone,
          },
          milestone.actual ?? milestone.planned,
        ),
      );
    }
    if (turnaround.acdm) {
      messages.push(
        message(
          "AcdmTarget",
          {
            turnaroundId: turnaround.turnaroundId,
            flightKey: turnaround.flightKey,
            targets: turnaround.acdm,
          },
          turnaround.acdm.lastUpdated,
        ),
      );
    }
  }

  return {
    schemaVersion: AODB_SCHEMA_VERSION,
    airport: "IST",
    generatedAt: nowIso,
    stands,
    legs,
    turnarounds,
    assignments,
    messages,
  };
}
