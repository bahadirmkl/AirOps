/**
 * AeroOps · kanonik store'un kalıcılığı.
 *
 * Store bellekte tutulur; sayfa yenilenince seed'den yeniden kurulur ve feed'in
 * o ana kadar uyguladığı A-CDM olayları kaybolur. Bu modül kanonik snapshot'ı,
 * idempotency defterini ve son SSE `lastEventId`'sini tarayıcı deposuna yazar;
 * açılışta geri yüklendiğinde `lastEventId` sunucuya taşınır ve kaçırılan
 * olaylar `/api/acdm/stream` replay halkasından gelir.
 *
 * Kapsam: bu bir **istemci taraflı** dayanıklılıktır — tek tarayıcı, tek kullanıcı.
 * Çok kullanıcılı/çok cihazlı senaryo için sunucu tarafı kalıcı store (Postgres/
 * Redis) gerekir; SSE replay halkası da yalnızca son 200 olayı tutar
 * (bkz. docs/aodb-integration.md §5.7).
 */

import { isSnapshotLike, type AodbStore, type AodbStoreState } from "./store";

export const PERSIST_KEY = "aeroops.aodb.v1";
export const PERSIST_VERSION = 1;

/**
 * Bundan eski kayıt yüklenmez: mock seed açılış anına göre üretildiği için
 * saatler/bacaklar kayar, günler önceki bir snapshot panoyu yanıltıcı gösterir.
 */
export const PERSIST_TTL_MS = 12 * 60 * 60 * 1000;

/** localStorage kotasını zorlamamak için üst sınır (yaklaşık karakter). */
const MAX_SERIALIZED_CHARS = 1_500_000;

/** Test edilebilirlik için `Storage`'ın kullandığımız yüzeyi. */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PersistedRecord {
  version: number;
  savedAt: number;
  lastEventId: string | null;
  state: AodbStoreState;
}

export interface RestoredRecord {
  state: AodbStoreState;
  lastEventId: string | null;
  savedAt: number;
  ageMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStoreState(value: unknown): value is AodbStoreState {
  if (!isRecord(value)) return false;
  if (!isSnapshotLike(value.snapshot)) return false;
  if (!Array.isArray(value.seen)) return false;
  if (!value.seen.every((id) => typeof id === "string")) return false;
  if (!Array.isArray(value.versions)) return false;
  return value.versions.every(
    (entry) =>
      Array.isArray(entry) &&
      entry.length === 2 &&
      typeof entry[0] === "string" &&
      Number.isFinite(entry[1]),
  );
}

/**
 * Depodaki kaydı okur. Kayıt yoksa, bozuksa, sürümü farklıysa veya TTL'i
 * geçmişse `null` döner; çağıran taraf seed snapshot'ına düşer.
 */
export function loadPersisted(
  storage: KeyValueStorage,
  now: number = Date.now(),
): RestoredRecord | null {
  let raw: string | null;
  try {
    raw = storage.getItem(PERSIST_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== PERSIST_VERSION) return null;
  if (typeof parsed.savedAt !== "number" || !Number.isFinite(parsed.savedAt)) return null;
  if (!isStoreState(parsed.state)) return null;

  const ageMs = now - parsed.savedAt;
  if (ageMs < 0 || ageMs > PERSIST_TTL_MS) return null;

  const lastEventId = typeof parsed.lastEventId === "string" ? parsed.lastEventId : null;
  return { state: parsed.state, lastEventId, savedAt: parsed.savedAt, ageMs };
}

/**
 * Store durumunu yazar. Kota/erişim hatası veya boyut aşımı durumunda `false`
 * döner; kalıcılık başarısız olsa bile pano çalışmaya devam eder.
 */
export function savePersisted(
  storage: KeyValueStorage,
  store: AodbStore,
  lastEventId: string | null,
  now: number = Date.now(),
): boolean {
  const record: PersistedRecord = {
    version: PERSIST_VERSION,
    savedAt: now,
    lastEventId,
    state: store.exportState(),
  };

  let data: string;
  try {
    data = JSON.stringify(record);
  } catch {
    return false;
  }
  if (data.length > MAX_SERIALIZED_CHARS) return false;

  try {
    storage.setItem(PERSIST_KEY, data);
    return true;
  } catch {
    return false;
  }
}

export function clearPersisted(storage: KeyValueStorage): void {
  try {
    storage.removeItem(PERSIST_KEY);
  } catch {
    // depo erişilemiyorsa yapılacak bir şey yok
  }
}

export interface PersistenceWriter {
  /** SSE olay kimliğini kaydeder; bir sonraki yazımda kalıcı olur. */
  setLastEventId: (id: string | null) => void;
  /** Bekleyen yazımı hemen uygular (sayfa kapanırken). */
  flush: () => boolean;
  /** Son başarılı yazımın zamanı (ms) ya da hiç yazılmadıysa `null`. */
  lastSavedAt: () => number | null;
  detach: () => void;
}

/**
 * Store'a abone olup yazımları geciktirir: A-CDM feed'i saniyeler içinde çok
 * sayıda mesaj uygular, her mesajda senkron yazmak ana iş parçacığını meşgul
 * eder. Sessizlik penceresinden sonra tek yazım yapılır.
 */
export function createPersistenceWriter(
  storage: KeyValueStorage,
  store: AodbStore,
  options: { delayMs?: number; now?: () => number } = {},
): PersistenceWriter {
  const delay = Math.max(0, options.delayMs ?? 1_500);
  const clock = options.now ?? Date.now;
  let lastEventId: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let savedAt: number | null = null;

  const write = (): boolean => {
    const now = clock();
    const ok = savePersisted(storage, store, lastEventId, now);
    if (ok) savedAt = now;
    return ok;
  };

  const flush = (): boolean => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    return write();
  };

  const unsubscribe = store.subscribe(() => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      write();
    }, delay);
  });

  return {
    setLastEventId: (id) => {
      if (id) lastEventId = id;
    },
    flush,
    lastSavedAt: () => savedAt,
    detach: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      unsubscribe();
    },
  };
}

/** Kalıcı kaydın boyutunu (karakter) raporlamak için dev yardımcısı. */
export function persistedSize(storage: KeyValueStorage): number {
  try {
    return storage.getItem(PERSIST_KEY)?.length ?? 0;
  } catch {
    return 0;
  }
}

/** Tarayıcı deposunu döndürür; erişilemiyorsa (gizli mod, kota) `null`. */
export function getBrowserStorage(): KeyValueStorage | null {
  try {
    if (typeof window === "undefined") return null;
    const storage = window.localStorage;
    const probe = "__aeroops_probe__";
    storage.setItem(probe, "1");
    storage.removeItem(probe);
    return storage;
  } catch {
    return null;
  }
}
