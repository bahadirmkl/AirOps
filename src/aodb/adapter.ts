/**
 * AeroOps · AODB adaptör sözleşmesi.
 *
 * Gerçek bir AODB'ye bağlanmanın tek giriş noktası burasıdır: adaptör, kaynağın
 * taşıma protokolünü (REST, dosya, MQTT köprüsü…) kanonik `AodbSnapshot`
 * şemasına indirger. Uygulamanın geri kalanı yalnızca kanonik şemayı bilir;
 * `mockSource` yerine bu adaptör konulduğunda store, projeksiyon ve UI değişmez
 * (bkz. docs/aodb-integration.md §9).
 */

import { AODB_SCHEMA_VERSION, type AodbSnapshot } from "./contract";
import { createMockAodb } from "./mockSource";

export interface AodbAdapter {
  /** Teşhis ve shadow raporlarında görünen kaynak adı */
  readonly name: string;
  /** Açılış/uzlaşma snapshot'ı; canlı akış `AidxEnvelope` üzerinden ayrıca beslenir */
  loadSnapshot(): Promise<AodbSnapshot>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function requireArray(raw: Record<string, unknown>, key: string): unknown[] {
  const value = raw[key];
  if (!Array.isArray(value)) throw new Error(`AODB snapshot: "${key}" dizisi yok`);
  return value;
}

function requireString(entity: Record<string, unknown>, field: string, path: string): void {
  if (typeof entity[field] !== "string" || (entity[field] as string).length === 0) {
    throw new Error(`AODB snapshot: ${path}.${field} eksik veya metin değil`);
  }
}

/**
 * Dış kaynaktan gelen JSON'u kanonik şemaya indirger ve zorunlu kimlik
 * alanlarını doğrular. Amaç tam bir JSON Schema doğrulaması değil, sessizce
 * bozuk veriyle çalışmayı engelleyen bir kapıdır: eksik `legId`/`flightKey`
 * veya `stands`/`legs`/`turnarounds`/`assignments` dizileri hata verir.
 */
export function normalizeSnapshot(raw: unknown): AodbSnapshot {
  if (!isRecord(raw)) throw new Error("AODB snapshot: kök nesne bekleniyor");

  const stands = requireArray(raw, "stands");
  const legs = requireArray(raw, "legs");
  const turnarounds = requireArray(raw, "turnarounds");
  const assignments = requireArray(raw, "assignments");
  const messages = Array.isArray(raw.messages) ? raw.messages : [];

  stands.forEach((stand, index) => {
    if (!isRecord(stand)) throw new Error(`AODB snapshot: stands[${index}] nesne değil`);
    requireString(stand, "standId", `stands[${index}]`);
    requireString(stand, "pier", `stands[${index}]`);
  });

  legs.forEach((leg, index) => {
    if (!isRecord(leg)) throw new Error(`AODB snapshot: legs[${index}] nesne değil`);
    requireString(leg, "legId", `legs[${index}]`);
    requireString(leg, "flightKey", `legs[${index}]`);
    requireString(leg, "scheduled", `legs[${index}]`);
    if (!isRecord(leg.designator)) {
      throw new Error(`AODB snapshot: legs[${index}].designator eksik`);
    }
    if (!isRecord(leg.aircraft)) {
      throw new Error(`AODB snapshot: legs[${index}].aircraft eksik`);
    }
  });

  turnarounds.forEach((turnaround, index) => {
    if (!isRecord(turnaround)) throw new Error(`AODB snapshot: turnarounds[${index}] nesne değil`);
    requireString(turnaround, "turnaroundId", `turnarounds[${index}]`);
    requireString(turnaround, "flightKey", `turnarounds[${index}]`);
    if (!Array.isArray(turnaround.milestones)) {
      throw new Error(`AODB snapshot: turnarounds[${index}].milestones dizisi yok`);
    }
  });

  assignments.forEach((assignment, index) => {
    if (!isRecord(assignment)) throw new Error(`AODB snapshot: assignments[${index}] nesne değil`);
    requireString(assignment, "assignmentId", `assignments[${index}]`);
    requireString(assignment, "flightKey", `assignments[${index}]`);
    requireString(assignment, "standId", `assignments[${index}]`);
  });

  return {
    schemaVersion:
      typeof raw.schemaVersion === "string"
        ? (raw.schemaVersion as typeof AODB_SCHEMA_VERSION)
        : AODB_SCHEMA_VERSION,
    airport: typeof raw.airport === "string" && raw.airport ? raw.airport : "UNKNOWN",
    generatedAt:
      typeof raw.generatedAt === "string" && raw.generatedAt
        ? raw.generatedAt
        : new Date().toISOString(),
    stands: stands as AodbSnapshot["stands"],
    legs: legs as AodbSnapshot["legs"],
    turnarounds: turnarounds as AodbSnapshot["turnarounds"],
    assignments: assignments as AodbSnapshot["assignments"],
    messages: messages as AodbSnapshot["messages"],
  };
}

/** Geliştirme/demo kaynağı: deterministik mock AODB (§mockSource). */
export class MockAodbAdapter implements AodbAdapter {
  readonly name = "mock";
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async loadSnapshot(): Promise<AodbSnapshot> {
    return createMockAodb(this.now());
  }
}

export interface AodbHttpConfig {
  /** Snapshot ucu; Bearer token yalnızca sunucu tarafında kalır */
  url: string;
  token?: string;
  timeoutMs?: number;
  /** Test için enjekte edilebilir fetch */
  fetchImpl?: typeof fetch;
}

/**
 * Gerçek AODB snapshot ucu için **iskelet** adaptör. Uçtan JSON `AodbSnapshot`
 * beklenir; taşıma protokolü farklıysa (MQTT/AMQP, AIDX XML) yalnızca bu sınıfın
 * `loadSnapshot()` gövdesi değiştirilir, `normalizeSnapshot` kapısı korunur.
 */
export class AodbHttpAdapter implements AodbAdapter {
  readonly name = "aodb-http";
  private readonly config: AodbHttpConfig;

  constructor(config: AodbHttpConfig) {
    this.config = config;
  }

  async loadSnapshot(): Promise<AodbSnapshot> {
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 10_000);
    try {
      const res = await fetchImpl(this.config.url, {
        signal: controller.signal,
        headers: {
          accept: "application/json",
          ...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}),
        },
      });
      if (!res.ok) throw new Error(`AODB snapshot: HTTP ${res.status}`);
      return normalizeSnapshot(await res.json());
    } finally {
      clearTimeout(timer);
    }
  }
}
