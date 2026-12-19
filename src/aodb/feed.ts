/**
 * AeroOps · A-CDM feed istemcisi.
 *
 * Tarayıcı, A-CDM sağlayıcısının MQTT/AMQP/NM B2B hattına doğrudan bağlanamaz.
 * Vite/dev sunucusundaki `/api/acdm/stream` köprüsü bu hattı SSE'ye çevirir;
 * bu hook gelen `AidxEnvelope` mesajlarını kanonik store'a uygular.
 *
 * Üretimde aynı sözleşme, A-CDM adapter servisinin SSE/WebSocket köprüsüne
 * bağlanır. `ACDM_UPSTREAM_URL` verilirse sunucu gerçek upstream'i proxy'ler;
 * verilmezse yerel simülatör çalışır.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { AidxEnvelope } from "./contract";
import type { AodbStore } from "./store";

export type AcdmFeedStatus = "connecting" | "live" | "stale" | "offline";
export type AcdmFeedMode = "upstream" | "simulated";

export interface AcdmFeedStats {
  received: number;
  applied: number;
  duplicates: number;
  stale: number;
  unknown: number;
  invalid: number;
}

export interface AcdmFeedState {
  status: AcdmFeedStatus;
  mode: AcdmFeedMode;
  provider: string | null;
  lastEventAt: number | null;
  error: string | null;
  stats: AcdmFeedStats;
  reconnect: () => void;
}

interface HelloEvent {
  mode?: string;
  provider?: string;
  schemaVersion?: string;
  status?: "connecting" | "live" | "offline";
}

interface FeedEvent {
  mode?: string;
  provider?: string;
  status?: "connecting" | "live" | "offline";
}

function feedStatus(
  status: FeedEvent["status"],
  received: number,
): { status: AcdmFeedStatus; error: string | null } {
  if (status === "offline") {
    return {
      status: received > 0 ? "stale" : "offline",
      error: "A-CDM upstream kapalı; yeniden bağlanıyor",
    };
  }
  if (status === "connecting") {
    return { status: "connecting", error: "A-CDM upstream bağlanıyor" };
  }
  return { status: "live", error: null };
}

const EMPTY_STATS: AcdmFeedStats = {
  received: 0,
  applied: 0,
  duplicates: 0,
  stale: 0,
  unknown: 0,
  invalid: 0,
};

function bump(
  stats: AcdmFeedStats,
  status: "applied" | "duplicate" | "stale" | "unknown" | "invalid",
) {
  return {
    ...stats,
    received: stats.received + 1,
    applied: stats.applied + (status === "applied" ? 1 : 0),
    duplicates: stats.duplicates + (status === "duplicate" ? 1 : 0),
    stale: stats.stale + (status === "stale" ? 1 : 0),
    unknown: stats.unknown + (status === "unknown" ? 1 : 0),
    invalid: stats.invalid + (status === "invalid" ? 1 : 0),
  };
}

export interface AcdmFeedOptions {
  /**
   * Önceki oturumdan kalan SSE olay kimliği. Verilirse bağlantı kurulurken
   * sunucuya iletilir ve son 200 olaylık halkadan kaçırılanlar replay edilir.
   */
  initialLastEventId?: string | null;
  /** Her uygulanan olayın kimliği; kalıcılığa yazmak için kullanılır. */
  onEventId?: (id: string) => void;
}

/**
 * `flightKeys` virgülle ayrılmış AODB iş anahtarlarıdır. Boş bırakılırsa
 * sunucudaki tüm uçuşlar dinlenir; doluysa yalnızca bu uçuşların olayları
 * gönderilir. Anahtar listesi değişmedikçe bağlantı yeniden kurulmaz.
 */
export function useAcdmFeed(
  store: AodbStore,
  flightKeys: string,
  options: AcdmFeedOptions = {},
): AcdmFeedState {
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<Omit<AcdmFeedState, "reconnect">>({
    status: "connecting",
    mode: "simulated",
    provider: null,
    lastEventAt: null,
    error: null,
    stats: EMPTY_STATS,
  });
  const lastEventId = useRef<string | null>(options.initialLastEventId ?? null);
  // Callback kimliği her render'da değişebilir; effect bağımlılığı olmamalı.
  const onEventId = useRef(options.onEventId);
  useEffect(() => {
    onEventId.current = options.onEventId;
  });

  const reconnect = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    let closed = false;
    let source: EventSource | null = null;
    let retryTimer: number | undefined;
    let retryMs = 2_000;

    const scheduleReconnect = () => {
      if (closed) return;
      retryMs = Math.min(retryMs * 2, 30_000);
      retryTimer = window.setTimeout(connect, retryMs);
    };

    const connect = () => {
      if (closed) return;
      const params = new URLSearchParams();
      if (flightKeys) params.set("flightKeys", flightKeys);
      if (lastEventId.current) params.set("lastEventId", lastEventId.current);
      const suffix = params.toString();
      source = new EventSource(`/api/acdm/stream${suffix ? `?${suffix}` : ""}`);

      source.onopen = () => {
        if (closed) return;
        retryMs = 2_000;
        // Bağlantı açıldı demek, upstream A-CDM verisi akıyor demek değildir;
        // gerçek durum `hello`/`feed` olayından gelir.
        setState((prev) => ({
          ...prev,
          status: prev.stats.received > 0 ? "live" : "connecting",
          error: null,
        }));
      };

      source.addEventListener("hello", (raw) => {
        if (closed) return;
        try {
          const hello = JSON.parse((raw as MessageEvent<string>).data) as HelloEvent;
          setState((prev) => ({
            ...prev,
            mode: hello.mode === "upstream" ? "upstream" : "simulated",
            provider: hello.provider ?? prev.provider,
            ...feedStatus(hello.status, prev.stats.received),
          }));
        } catch {
          // hello opsiyonel; bağlantı yine de açık kalır
        }
      });

      // Upstream kopunca tarayıcının SSE bağlantısı ayakta kalır; durum
      // değişikliği ayrı `feed` olayıyla bildirilir.
      source.addEventListener("feed", (raw) => {
        if (closed) return;
        try {
          const update = JSON.parse((raw as MessageEvent<string>).data) as FeedEvent;
          setState((prev) => ({
            ...prev,
            mode: update.mode === "upstream" ? "upstream" : prev.mode,
            provider: update.provider ?? prev.provider,
            ...feedStatus(update.status, prev.stats.received),
          }));
        } catch {
          // durum olayı okunamadı; veri akışını etkilemez
        }
      });

      source.addEventListener("acdm", (raw) => {
        if (closed) return;
        const event = raw as MessageEvent<string>;
        try {
          const envelope = JSON.parse(event.data) as AidxEnvelope;
          if (!envelope || typeof envelope !== "object" || !("type" in envelope)) return;
          const result = store.apply(envelope);
          if (event.lastEventId) {
            lastEventId.current = event.lastEventId;
            onEventId.current?.(event.lastEventId);
          }
          setState((prev) => ({
            ...prev,
            status: "live",
            lastEventAt: Date.now(),
            error: null,
            stats: bump(prev.stats, result.status),
          }));
        } catch {
          setState((prev) => ({
            ...prev,
            error: "A-CDM mesajı okunamadı",
            stats: bump(prev.stats, "invalid"),
          }));
        }
      });

      source.onerror = () => {
        if (closed) return;
        source?.close();
        source = null;
        setState((prev) => ({
          ...prev,
          status: prev.stats.received > 0 ? "stale" : "offline",
          error: "A-CDM feed bağlantısı koptu; yeniden deneniyor",
        }));
        scheduleReconnect();
      };
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      source?.close();
    };
  }, [store, flightKeys, nonce]);

  return { ...state, reconnect };
}
