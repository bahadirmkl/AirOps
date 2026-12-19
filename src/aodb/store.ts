/**
 * AeroOps · kanonik AODB store.
 *
 * Feed'den gelen `AidxEnvelope` mesajlarını sıralı ve idempotent biçimde
 * kanonik snapshot'a uygular. UI bu store'u `useSyncExternalStore` ile dinler;
 * böylece feed, projeksiyon ve arayüz arasında tek yönlü bir akış kalır.
 *
 * Kurallar:
 * - `messageId` idempotency anahtarıdır; aynı mesaj ikinci kez uygulanmaz.
 * - Aynı varlık için `occurredAt` eskiyse mesaj `stale` sayılır.
 * - Bilinmeyen uçuş/turnaround mesajı `unknown` döner ve tekrar denenebilir.
 * - Geçersiz payload uygulanmaz; istatistikte `invalid` olarak izlenir.
 */

import {
  AODB_SCHEMA_VERSION,
  type AcdmTargets,
  type AidxEnvelope,
  type AodbSnapshot,
  type FlightStatus,
  type IsoDateTime,
  type MilestoneCode,
  type StandAssignment,
} from "./contract";
import { MILESTONE_DEFS } from "./reference";

export type ApplyStatus = "applied" | "duplicate" | "stale" | "unknown" | "invalid";

export interface ApplyResult {
  status: ApplyStatus;
  messageId: string;
  entityKey: string | null;
  reason?: string;
}

export interface AodbStoreState {
  snapshot: AodbSnapshot;
  /** Uygulanmış `messageId`'ler (idempotency defteri, uygulama sırasıyla) */
  seen: string[];
  /** Varlık başına son uygulanan `occurredAt` (ms) */
  versions: Array<[string, number]>;
}

export interface AodbStoreStats {
  revision: number;
  applied: number;
  duplicates: number;
  stale: number;
  unknown: number;
  invalid: number;
  /** `FlightLeg.live` alanına yazılan ADS-B/MLAT gözlemi sayısı */
  liveObservations: number;
  lastMessageAt: string | null;
  lastAppliedAt: string | null;
}

/**
 * ADS-B/MLAT eşleşmesinin kanonik kayda yazılan gözlem kısmı. AODB'nin sahip
 * olduğu alanlar (designator, stand, plan) burada yer almaz.
 */
export interface LiveObservation {
  icao24: string;
  typeCode?: string;
  registration?: string;
  callsign?: string;
  matchedBy?: "flightNo" | "airline";
  /** Verilmezse yazma anı kullanılır */
  lastSeen?: IsoDateTime;
}

const MAX_SEEN = 5_000;
const MAX_MESSAGES = 400;
const MILESTONE_CODES = new Set<MilestoneCode>(MILESTONE_DEFS.map((m) => m.code));
const FLIGHT_STATUSES = new Set<FlightStatus>([
  "SCHEDULED",
  "EXPECTED",
  "ON_BLOCK",
  "TURNAROUND",
  "BOARDING",
  "OFF_BLOCK",
  "DEPARTED",
  "CANCELLED",
]);

function parseIso(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Mesajın hangi kanonik varlığa ait olduğu; sıralama bu anahtar üzerinden yapılır. */
function entityKey(envelope: AidxEnvelope): string | null {
  switch (envelope.type) {
    case "FlightSchedule":
      return `leg:${envelope.payload.leg.legId}`;
    case "FlightStatus":
      return `status:${envelope.payload.flightKey}`;
    case "StandAssignment":
      return `assignment:${envelope.payload.assignment.flightKey}`;
    case "TurnaroundEvent":
      return `turnaround:${envelope.payload.turnaroundId}:${envelope.payload.milestone.code}`;
    case "AcdmTarget":
      return `acdm:${envelope.payload.turnaroundId}`;
  }
}

function validAcdm(targets: AcdmTargets): string | null {
  const tobt = parseIso(targets.tobt);
  const tsat = parseIso(targets.tsat);
  const ttot = parseIso(targets.ttot);
  const ctot = targets.ctot ? parseIso(targets.ctot) : null;
  if (tobt === null) return "TOBT geçersiz";
  if (tsat === null) return "TSAT geçersiz";
  if (ttot === null) return "TTOT geçersiz";
  if (targets.ctot !== undefined && ctot === null) return "CTOT geçersiz";
  if (tsat < tobt) return "TSAT, TOBT'den önce olamaz";
  if (ttot < tsat) return "TTOT, TSAT'den önce olamaz";
  return null;
}

function cloneSnapshot(snapshot: AodbSnapshot): AodbSnapshot {
  return {
    ...snapshot,
    messages: [...snapshot.messages],
    stands: [...snapshot.stands],
    legs: [...snapshot.legs],
    turnarounds: [...snapshot.turnarounds],
    assignments: [...snapshot.assignments],
  };
}

/** Kalıcı kayıttan gelen snapshot'ın kullanılabilir olduğunu doğrular. */
export function isSnapshotLike(value: unknown): value is AodbSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<AodbSnapshot>;
  if (typeof candidate.schemaVersion !== "string") return false;
  if (typeof candidate.airport !== "string") return false;
  return (
    Array.isArray(candidate.messages) &&
    Array.isArray(candidate.stands) &&
    Array.isArray(candidate.legs) &&
    Array.isArray(candidate.turnarounds) &&
    Array.isArray(candidate.assignments)
  );
}

function validAssignment(assignment: StandAssignment): string | null {
  if (!assignment.assignmentId) return "assignmentId yok";
  if (!assignment.flightKey) return "flightKey yok";
  if (!assignment.standId) return "standId yok";
  if (parseIso(assignment.validFrom) === null) return "validFrom geçersiz";
  return null;
}

export class AodbStore {
  private snapshot: AodbSnapshot;
  private readonly seen = new Set<string>();
  private readonly seenOrder: string[] = [];
  /** Varlık başına son uygulanan olay zamanı (ms) */
  private readonly versions = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private stats: AodbStoreStats;

  constructor(initial: AodbSnapshot) {
    this.snapshot = cloneSnapshot(initial);
    this.stats = {
      revision: 0,
      applied: 0,
      duplicates: 0,
      stale: 0,
      unknown: 0,
      invalid: 0,
      liveObservations: 0,
      lastMessageAt: null,
      lastAppliedAt: null,
    };
    // Seed mesajları zaten snapshot'a uygulanmıştır; tekrar uygulanmasın.
    for (const message of initial.messages) this.remember(message.messageId);
  }

  getSnapshot = (): AodbSnapshot => this.snapshot;

  getStats = (): AodbStoreStats => ({ ...this.stats });

  /** Kalıcılık için snapshot + idempotency defterlerini dışa verir. */
  exportState = (): AodbStoreState => ({
    snapshot: this.snapshot,
    seen: [...this.seenOrder],
    versions: [...this.versions.entries()],
  });

  /**
   * Kalıcı kayıttan gelen durumu yükler. Snapshot ile birlikte idempotency
   * defteri de geri geldiği için replay edilen mesajlar ikinci kez uygulanmaz;
   * `versions` sayesinde eski `occurredAt`'li mesajlar yine `stale` sayılır.
   * Geçersiz snapshot yüklenmez ve store olduğu gibi kalır.
   */
  restoreState = (state: AodbStoreState): boolean => {
    if (!isSnapshotLike(state.snapshot)) return false;
    this.snapshot = cloneSnapshot(state.snapshot);
    this.seen.clear();
    this.seenOrder.length = 0;
    for (const id of state.seen.slice(-MAX_SEEN)) this.remember(id);
    this.versions.clear();
    for (const [key, occurredAt] of state.versions) this.versions.set(key, occurredAt);
    this.stats = { ...this.stats, revision: this.stats.revision + 1 };
    this.notify();
    return true;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Bir zarfı uygular. Aynı mesajı tekrar göndermek güvenlidir; dönen
   * `status` feed istatistikleri ve dev teşhis için kullanılır.
   */
  apply(envelope: AidxEnvelope): ApplyResult {
    const messageId = envelope.messageId;
    const occurred = parseIso(envelope.occurredAt);
    if (occurred === null) {
      this.stats.invalid += 1;
      return { status: "invalid", messageId, entityKey: null, reason: "occurredAt geçersiz" };
    }

    if (this.seen.has(messageId)) {
      this.stats.duplicates += 1;
      this.touch(envelope);
      return { status: "duplicate", messageId, entityKey: entityKey(envelope) };
    }

    if (envelope.schemaVersion !== AODB_SCHEMA_VERSION) {
      this.stats.invalid += 1;
      this.touch(envelope);
      return {
        status: "invalid",
        messageId,
        entityKey: entityKey(envelope),
        reason: `şema sürümü desteklenmiyor: ${envelope.schemaVersion}`,
      };
    }

    const key = entityKey(envelope);
    if (!key) {
      this.stats.invalid += 1;
      this.touch(envelope);
      return { status: "invalid", messageId, entityKey: null, reason: "bilinmeyen mesaj tipi" };
    }

    const last = this.versions.get(key);
    if (last !== undefined && occurred < last) {
      this.stats.stale += 1;
      this.remember(messageId);
      this.touch(envelope);
      return { status: "stale", messageId, entityKey: key };
    }

    const result = this.applyEnvelope(envelope, key);
    if (result.status === "applied") {
      this.versions.set(key, occurred);
      this.stats.applied += 1;
      this.stats.revision += 1;
      this.stats.lastAppliedAt = envelope.occurredAt;
      this.remember(messageId);
      this.snapshot = {
        ...this.snapshot,
        messages: [...this.snapshot.messages, envelope].slice(-MAX_MESSAGES),
      };
      this.touch(envelope);
      this.notify();
      return result;
    }

    // unknown/invalid tekrar denenebilir; seen'a yazılmaz.
    if (result.status === "unknown") this.stats.unknown += 1;
    if (result.status === "invalid") this.stats.invalid += 1;
    this.touch(envelope);
    return result;
  }

  /**
   * ADS-B/MLAT eşleşmesini kanonik `FlightLeg.live` alanına yazar. Yalnızca
   * gözlem kimliği (hex, tip, tescil, çağrı adı, eşleşme gerekçesi) değiştiğinde
   * snapshot güncellenir; aynı gözlemi tekrarlamak bildirim üretmez. Böylece her
   * ADS-B yoklaması yeni bir render tetiklemez.
   *
   * AODB'nin sahip olduğu designator/stand/plan alanları ile `aircraft` kaydı
   * değişmez; eşleşme tahminîdir (bkz. docs/aodb-integration.md §5.6).
   *
   * @returns gözlem yazıldıysa `true`, değişiklik yoksa/bacak yoksa `false`
   */
  recordLiveObservation(legId: string, observation: LiveObservation): boolean {
    const index = this.snapshot.legs.findIndex((leg) => leg.legId === legId);
    if (index < 0) return false;

    const leg = this.snapshot.legs[index];
    const current = leg.live;
    if (
      current &&
      current.icao24 === observation.icao24 &&
      current.typeCode === observation.typeCode &&
      current.registration === observation.registration &&
      current.callsign === observation.callsign &&
      current.matchedBy === observation.matchedBy
    ) {
      return false;
    }

    const legs = [...this.snapshot.legs];
    legs[index] = {
      ...leg,
      live: { ...observation, lastSeen: observation.lastSeen ?? new Date().toISOString() },
    };
    this.snapshot = { ...this.snapshot, legs };
    this.stats.revision += 1;
    this.stats.liveObservations += 1;
    this.notify();
    return true;
  }

  private touch(envelope: AidxEnvelope) {
    this.stats.lastMessageAt = envelope.occurredAt;
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }

  private remember(messageId: string) {
    if (this.seen.has(messageId)) return;
    this.seen.add(messageId);
    this.seenOrder.push(messageId);
    while (this.seenOrder.length > MAX_SEEN) {
      const old = this.seenOrder.shift();
      if (old) this.seen.delete(old);
    }
  }

  private applyEnvelope(envelope: AidxEnvelope, key: string): ApplyResult {
    const fallbackMessageId = envelope.messageId;
    switch (envelope.type) {
      case "AcdmTarget": {
        const { turnaroundId, flightKey, targets } = envelope.payload;
        const index = this.snapshot.turnarounds.findIndex(
          (turnaround) =>
            turnaround.turnaroundId === turnaroundId || turnaround.flightKey === flightKey,
        );
        if (index < 0) {
          return {
            status: "unknown",
            messageId: envelope.messageId,
            entityKey: key,
            reason: `turnaround bulunamadı: ${turnaroundId || flightKey}`,
          };
        }
        const invalid = validAcdm(targets);
        if (invalid) {
          return {
            status: "invalid",
            messageId: envelope.messageId,
            entityKey: key,
            reason: invalid,
          };
        }
        const turnarounds = [...this.snapshot.turnarounds];
        turnarounds[index] = {
          ...turnarounds[index],
          acdm: { ...targets, lastUpdated: envelope.occurredAt },
          source: envelope.source.system,
          lastUpdated: envelope.occurredAt,
        };
        this.snapshot = { ...this.snapshot, turnarounds };
        return { status: "applied", messageId: envelope.messageId, entityKey: key };
      }

      case "TurnaroundEvent": {
        const { turnaroundId, flightKey, milestone } = envelope.payload;
        const index = this.snapshot.turnarounds.findIndex(
          (turnaround) =>
            turnaround.turnaroundId === turnaroundId || turnaround.flightKey === flightKey,
        );
        if (index < 0) {
          return {
            status: "unknown",
            messageId: envelope.messageId,
            entityKey: key,
            reason: `turnaround bulunamadı: ${turnaroundId || flightKey}`,
          };
        }
        if (!MILESTONE_CODES.has(milestone.code)) {
          return {
            status: "invalid",
            messageId: envelope.messageId,
            entityKey: key,
            reason: `bilinmeyen milestone: ${milestone.code}`,
          };
        }
        const planned = parseIso(milestone.planned);
        const actual = parseIso(milestone.actual);
        if (planned === null) {
          return {
            status: "invalid",
            messageId: envelope.messageId,
            entityKey: key,
            reason: "planned geçersiz",
          };
        }
        if (milestone.actual && actual === null) {
          return {
            status: "invalid",
            messageId: envelope.messageId,
            entityKey: key,
            reason: "actual geçersiz",
          };
        }

        const turnaround = this.snapshot.turnarounds[index];
        const milestoneIndex = turnaround.milestones.findIndex((m) => m.code === milestone.code);
        if (milestoneIndex < 0) {
          return {
            status: "unknown",
            messageId: envelope.messageId,
            entityKey: key,
            reason: `milestone kaydı yok: ${milestone.code}`,
          };
        }

        const existing = turnaround.milestones[milestoneIndex];
        const existingActual = parseIso(existing.actual);
        const nextMilestone = {
          ...existing,
          planned: milestone.planned,
          actual:
            milestone.actual &&
            existingActual !== null &&
            actual !== null &&
            actual < existingActual
              ? existing.actual
              : (milestone.actual ?? existing.actual),
          source: envelope.source.system,
          ...(milestone.note ? { note: milestone.note } : {}),
        };
        const milestones = [...turnaround.milestones];
        milestones[milestoneIndex] = nextMilestone;
        const turnarounds = [...this.snapshot.turnarounds];
        turnarounds[index] = {
          ...turnaround,
          milestones,
          source: envelope.source.system,
          lastUpdated: envelope.occurredAt,
        };

        const legs = [...this.snapshot.legs];
        const legIndex = legs.findIndex((leg) => leg.flightKey === flightKey);
        if (legIndex >= 0) {
          const leg = legs[legIndex];
          let status = leg.status;
          if (milestone.code === "OFF_BLOCK" && milestone.actual) status = "OFF_BLOCK";
          else if (milestone.code === "BOARDING" && milestone.actual) status = "BOARDING";
          else if (milestone.actual) status = "TURNAROUND";
          legs[legIndex] = { ...leg, status, lastUpdated: envelope.occurredAt };
        }

        this.snapshot = { ...this.snapshot, turnarounds, legs };
        return { status: "applied", messageId: envelope.messageId, entityKey: key };
      }

      case "FlightStatus": {
        const { flightKey, status, estimated, actual } = envelope.payload;
        if (!FLIGHT_STATUSES.has(status)) {
          return {
            status: "invalid",
            messageId: envelope.messageId,
            entityKey: key,
            reason: `bilinmeyen uçuş durumu: ${status}`,
          };
        }
        const legs = [...this.snapshot.legs];
        const legIndex = legs.findIndex((leg) => leg.flightKey === flightKey);
        if (legIndex < 0) {
          return {
            status: "unknown",
            messageId: envelope.messageId,
            entityKey: key,
            reason: `uçuş bulunamadı: ${flightKey}`,
          };
        }
        legs[legIndex] = {
          ...legs[legIndex],
          status,
          ...(estimated ? { estimated } : {}),
          ...(actual ? { actual } : {}),
          source: envelope.source.system,
          lastUpdated: envelope.occurredAt,
        };
        this.snapshot = { ...this.snapshot, legs };
        return { status: "applied", messageId: envelope.messageId, entityKey: key };
      }

      case "FlightSchedule": {
        const leg = envelope.payload.leg;
        if (!leg.legId || !leg.flightKey) {
          return {
            status: "invalid",
            messageId: envelope.messageId,
            entityKey: key,
            reason: "legId/flightKey eksik",
          };
        }
        const legs = [...this.snapshot.legs];
        const index = legs.findIndex(
          (item) => item.legId === leg.legId || item.flightKey === leg.flightKey,
        );
        const next = { ...leg, source: envelope.source.system, lastUpdated: envelope.occurredAt };
        if (index >= 0) legs[index] = next;
        else legs.push(next);
        this.snapshot = { ...this.snapshot, legs };
        return { status: "applied", messageId: envelope.messageId, entityKey: key };
      }

      case "StandAssignment": {
        const assignment = envelope.payload.assignment;
        const invalid = validAssignment(assignment);
        if (invalid) {
          return {
            status: "invalid",
            messageId: envelope.messageId,
            entityKey: key,
            reason: invalid,
          };
        }
        const assignments = [...this.snapshot.assignments];
        const index = assignments.findIndex(
          (item) => item.assignmentId === assignment.assignmentId,
        );
        if (index >= 0) {
          assignments[index] = { ...assignment, source: envelope.source.system };
        } else {
          const currentIndex = assignments.findIndex(
            (item) => item.flightKey === assignment.flightKey,
          );
          if (currentIndex >= 0) {
            assignments[currentIndex] = {
              ...assignments[currentIndex],
              validTo: envelope.occurredAt,
            };
          }
          assignments.push({ ...assignment, source: envelope.source.system });
        }

        const legs = [...this.snapshot.legs];
        const legIndex = legs.findIndex((leg) => leg.flightKey === assignment.flightKey);
        if (legIndex >= 0) {
          legs[legIndex] = {
            ...legs[legIndex],
            standId: assignment.standId,
            gate: assignment.gate,
            lastUpdated: envelope.occurredAt,
          };
        }
        this.snapshot = { ...this.snapshot, assignments, legs };
        return { status: "applied", messageId: envelope.messageId, entityKey: key };
      }
    }

    return {
      status: "invalid",
      messageId: fallbackMessageId,
      entityKey: key,
      reason: "desteklenmeyen mesaj",
    };
  }
}

export { entityKey };
