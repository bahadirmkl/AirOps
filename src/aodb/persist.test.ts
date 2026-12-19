import { describe, expect, it, vi } from "vitest";
import { AODB_SCHEMA_VERSION, type AidxEnvelope } from "./contract";
import { createMockAodb } from "./mockSource";
import {
  PERSIST_KEY,
  PERSIST_TTL_MS,
  PERSIST_VERSION,
  clearPersisted,
  createPersistenceWriter,
  loadPersisted,
  persistedSize,
  savePersisted,
  type KeyValueStorage,
} from "./persist";
import { AodbStore } from "./store";

const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const ISO = new Date(NOW).toISOString();

const newStore = () => new AodbStore(createMockAodb(NOW));

interface MemoryStorage extends KeyValueStorage {
  data: Map<string, string>;
  writes: number;
  failWrites: boolean;
}

function memoryStorage(): MemoryStorage {
  const data = new Map<string, string>();
  const storage: MemoryStorage = {
    data,
    writes: 0,
    failWrites: false,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      if (storage.failWrites) throw new Error("QuotaExceededError");
      storage.writes += 1;
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
  return storage;
}

const statusEnvelope = (flightKey: string, messageId = "T-1"): AidxEnvelope => ({
  messageId,
  schemaVersion: AODB_SCHEMA_VERSION,
  type: "FlightStatus",
  occurredAt: ISO,
  airport: "IST",
  source: { system: "AODB", systemId: "test" },
  payload: { flightKey, status: "BOARDING" },
});

describe("kalıcılık · yaz/oku", () => {
  it("snapshot'ı ve idempotency defterini geri yükler", () => {
    const storage = memoryStorage();
    const store = newStore();
    const flightKey = store.getSnapshot().legs[0].flightKey;
    expect(store.apply(statusEnvelope(flightKey)).status).toBe("applied");

    expect(savePersisted(storage, store, "evt-7", NOW)).toBe(true);

    const restored = loadPersisted(storage, NOW);
    expect(restored).not.toBeNull();
    expect(restored!.lastEventId).toBe("evt-7");
    expect(restored!.ageMs).toBe(0);

    const fresh = newStore();
    expect(fresh.restoreState(restored!.state)).toBe(true);
    expect(fresh.getSnapshot()).toEqual(store.getSnapshot());
    // replay edilen mesaj idempotency defteri sayesinde ikinci kez uygulanmaz
    expect(fresh.apply(statusEnvelope(flightKey)).status).toBe("duplicate");
  });

  it("farklı sürüm, bozuk JSON ve TTL dışı kayıt yüklenmez", () => {
    const storage = memoryStorage();
    savePersisted(storage, newStore(), null, NOW);
    const record = JSON.parse(storage.getItem(PERSIST_KEY)!) as Record<string, unknown>;

    storage.setItem(PERSIST_KEY, JSON.stringify({ ...record, version: PERSIST_VERSION + 1 }));
    expect(loadPersisted(storage, NOW)).toBeNull();

    storage.setItem(PERSIST_KEY, "{bozuk");
    expect(loadPersisted(storage, NOW)).toBeNull();

    storage.setItem(PERSIST_KEY, JSON.stringify(record));
    expect(loadPersisted(storage, NOW + PERSIST_TTL_MS + 1)).toBeNull();
    // geleceğe tarihlenmiş kayıt da (saat kayması) kabul edilmez
    expect(loadPersisted(storage, NOW - 1)).toBeNull();
  });

  it("eksik/bozuk state reddedilir", () => {
    const storage = memoryStorage();
    storage.setItem(
      PERSIST_KEY,
      JSON.stringify({
        version: PERSIST_VERSION,
        savedAt: NOW,
        lastEventId: null,
        state: { snapshot: {}, seen: [], versions: [] },
      }),
    );
    expect(loadPersisted(storage, NOW)).toBeNull();
  });

  it("kota hatasında yazım başarısız olur ama fırlatmaz", () => {
    const storage = memoryStorage();
    storage.failWrites = true;
    expect(savePersisted(storage, newStore(), null, NOW)).toBe(false);
    expect(loadPersisted(storage, NOW)).toBeNull();
  });

  it("clearPersisted kaydı siler, boyut raporlanır", () => {
    const storage = memoryStorage();
    expect(persistedSize(storage)).toBe(0);

    savePersisted(storage, newStore(), null, NOW);
    expect(persistedSize(storage)).toBeGreaterThan(1000);

    clearPersisted(storage);
    expect(persistedSize(storage)).toBe(0);
  });
});

describe("kalıcılık · yazıcı", () => {
  it("yazımları geciktirir, flush hemen yazar, lastEventId taşınır", () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const store = newStore();
      const writer = createPersistenceWriter(storage, store, {
        delayMs: 1_000,
        now: () => NOW,
      });

      store.recordLiveObservation(store.getSnapshot().legs[0].legId, { icao24: "4b1814" });
      expect(storage.writes).toBe(0);

      vi.advanceTimersByTime(999);
      expect(storage.writes).toBe(0);
      vi.advanceTimersByTime(1);
      expect(storage.writes).toBe(1);
      expect(writer.lastSavedAt()).toBe(NOW);

      writer.setLastEventId("evt-42");
      expect(writer.flush()).toBe(true);
      expect(storage.writes).toBe(2);
      expect(loadPersisted(storage, NOW)!.lastEventId).toBe("evt-42");

      // bekleyen zamanlayıcı kalmadı
      vi.advanceTimersByTime(10_000);
      expect(storage.writes).toBe(2);

      writer.detach();
      store.recordLiveObservation(store.getSnapshot().legs[0].legId, { icao24: "aaa111" });
      vi.advanceTimersByTime(10_000);
      expect(storage.writes).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
