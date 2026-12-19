/**
 * AeroOps · ML drift izleme istemcisi.
 *
 * İki iş yapar:
 * 1. Risk kartının ürettiği tahminleri (skor + planlanan off-block) kaydeder ve
 *    gerçek off-block oluştuğunda `/outcome` ile ML API'ye bildirir. Böylece
 *    kalibrasyon, gecikmeli etiketlerle canlı olarak izlenebilir.
 * 2. `/drift` anlık görüntüsünü periyodik olarak çeker; üst bardaki çip ve dev
 *    yardımcısı bu durumu gösterir.
 *
 * Bekleyen tahminler bellek içidir; sayfa yenilenirse kaybolur (prototip).
 */

import { useEffect, useRef, useState } from "react";
import type { Flight } from "./data";

export const RISK_API =
  (import.meta.env.VITE_RISK_API_URL as string | undefined)?.replace(/\/$/, "") ??
  "http://127.0.0.1:8000";

export type DriftStatus = "unknown" | "ok" | "watch" | "alert";

export interface DriftFeatureReport {
  feature: string;
  kind: "numeric" | "categorical";
  psi: number;
  mean_shift_sigma: number | null;
  status: string;
}

export interface DriftSnapshot {
  status: Exclude<DriftStatus, "unknown">;
  generated_at: string;
  window: {
    observations: number;
    capacity: number;
    min_observations: number;
    sufficient: boolean;
    total_observations: number;
    pending_outcomes: number;
    matured_outcomes: number;
    unmatched_outcomes: number;
  };
  prediction: { mean: number; reference_mean: number; psi: number; status: string } | null;
  features: {
    monitored: number;
    top: DriftFeatureReport[];
    alerted: string[];
    watched: string[];
  };
  calibration: {
    matured: number;
    required_labels: number;
    status: string;
    late_rate?: number;
    brier?: number;
    ece?: number;
    reference_brier?: number | null;
    reference_ece?: number | null;
  };
  thresholds: Record<string, number>;
  reference: { built_at?: string; monitored_features?: number };
  disclaimer: string;
}

export interface DriftState {
  status: DriftStatus;
  snapshot: DriftSnapshot | null;
  error: string | null;
}

interface PendingPrediction {
  scheduledOff: number;
  score: number;
  modelVersion: string;
  recordedAt: number;
}

/** Etiket olgunlaşmasını bekleyen tahminler (turnaround_id → kayıt). */
const pending = new Map<string, PendingPrediction>();
const MAX_PENDING_AGE_MS = 6 * 60 * 60 * 1000;
const OUTCOME_SYNC_MS = 15_000;

export function recordPrediction(input: {
  turnaroundId: string;
  scheduledOff: number;
  score: number;
  modelVersion: string;
}): void {
  pending.set(input.turnaroundId, {
    scheduledOff: input.scheduledOff,
    score: input.score,
    modelVersion: input.modelVersion,
    recordedAt: Date.now(),
  });
}

export function pendingPredictionCount(): number {
  return pending.size;
}

/** Bekleyen tahminlerin turnaround kimlikleri (dev/teşhis). */
export function pendingPredictionIds(): string[] {
  return [...pending.keys()];
}

async function postOutcome(
  turnaroundId: string,
  scheduledOff: number,
  actualOff: number,
): Promise<boolean> {
  try {
    const response = await fetch(`${RISK_API}/outcome`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        turnaround_id: turnaroundId,
        actual_off_block: new Date(actualOff).toISOString(),
        scheduled_off_block: new Date(scheduledOff).toISOString(),
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Tahmin edilmiş uçuşların gerçek off-block'u oluştuğunda etiketi ML API'ye
 * bildirir. Bu, canlı Brier/ECE takibini besleyen uçtur.
 */
export function useOutcomeSync(flights: Flight[], enabled = true): void {
  const flightsRef = useRef(flights);
  flightsRef.current = flights;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const sync = async () => {
      if (pending.size === 0) return;
      const byId = new Map(flightsRef.current.map((flight) => [flight.id, flight]));
      for (const [turnaroundId, record] of [...pending.entries()]) {
        if (Date.now() - record.recordedAt > MAX_PENDING_AGE_MS) {
          pending.delete(turnaroundId);
          continue;
        }
        const flight = byId.get(turnaroundId);
        if (!flight) continue;
        const last = flight.milestones[flight.milestones.length - 1];
        if (!last || last.actual === null) continue;
        const ok = await postOutcome(turnaroundId, last.planned, last.actual);
        if (ok && !cancelled) pending.delete(turnaroundId);
      }
    };

    void sync();
    const timer = window.setInterval(() => void sync(), OUTCOME_SYNC_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled]);
}

/** `/drift` anlık görüntüsünü periyodik olarak çeker. */
export function useDriftStatus(intervalMs = 60_000): DriftState {
  const [state, setState] = useState<DriftState>({
    status: "unknown",
    snapshot: null,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    const load = async () => {
      try {
        const response = await fetch(`${RISK_API}/drift`, { signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const snapshot = (await response.json()) as DriftSnapshot;
        if (!cancelled) setState({ status: snapshot.status, snapshot, error: null });
      } catch (error) {
        if (cancelled || controller.signal.aborted) return;
        setState({
          status: "unknown",
          snapshot: null,
          error: error instanceof Error ? error.message : "bilinmeyen hata",
        });
      }
    };

    void load();
    const timer = window.setInterval(() => void load(), intervalMs);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [intervalMs]);

  return state;
}
