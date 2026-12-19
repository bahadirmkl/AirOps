import { useEffect, useMemo, useState } from "react";
import { MIN, fmtTime, type AcType, type Flight, type Milestone, type Stand } from "./data";
import { RISK_API, recordPrediction } from "./drift";

/** API'de tanımlı eşik politikaları; varsayılan maliyet-optimaldir. */
const RISK_POLICY = (import.meta.env.VITE_RISK_POLICY as string | undefined) ?? "";

const POLICY_LABEL: Record<string, string> = {
  cost_optimal: "maliyet-optimal",
  high_recall: "yüksek yakalama",
  balanced: "dengeli",
};

const AC_TYPE_TO_ML: Record<AcType, string> = {
  A320neo: "A320",
  A321neo: "A321",
  "B737-8": "B738",
  "A330-300": "A330",
  "B777-300ER": "B77W",
  "B787-9": "B789",
  "A350-900": "A350",
};

const RISK_CODE: Record<Milestone["key"], string> = {
  onblock: "ON_BLOCK",
  deboard: "DEBOARDING",
  clean: "CLEANING",
  catering: "CATERING",
  baggage: "BAGGAGE",
  fuel: "FUELING",
  board: "BOARDING",
  pushback: "OFF_BLOCK",
};

const FEATURE_LABEL: Record<string, string> = {
  overdue_planned_min: "Planı geçen adımlar",
  last_completed_delay: "Son adım gecikmesi",
  mean_delay_so_far: "Ortalama adım gecikmesi",
  max_delay_so_far: "En büyük adım gecikmesi",
  weather_score: "Hava koşulları",
  sum_delay_so_far: "Biriken gecikme",
  active_turnarounds_at_cutoff: "Apron yoğunluğu",
  pax_load_factor: "Yolcu doluluğu",
  on_block_delay_min: "On-block gecikmesi",
  bags: "Bagaj yükü",
  ctot_slack_min: "CTOT'a kalan süre",
  visibility_km: "Görüş mesafesi",
  stand_id: "Stand",
  airline: "Havayolu",
  slack_min: "Plan tamponu",
  remaining_planned_min: "Kalan planlı süre",
  completed_count: "Tamamlanan adım",
  current_milestone: "Sıradaki adım",
  deicing: "De-icing",
  is_remote: "Uzak stand",
};

const BAND_LABEL = {
  low: "düşük",
  medium: "orta",
  high: "yüksek",
} as const;

interface RiskMilestone {
  code: string;
  sequence: number;
  planned_start: string;
  planned_end: string;
  actual_start: string | null;
  actual_end: string | null;
}

interface RiskRequest {
  turnaround_id: string;
  flight_key: string;
  airline: string;
  aircraft_type: string;
  stand_id: string;
  pier: string;
  is_remote: boolean;
  wide: boolean;
  pax: number;
  bags: number;
  seats: number;
  deicing: boolean;
  weather_score: number;
  wind_kt: number;
  visibility_km: number;
  temperature_c: number;
  scheduled_on_block: string;
  scheduled_off_block: string;
  actual_on_block: string | null;
  taxi_out_min: number;
  ctot: string | null;
  active_turnarounds_at_cutoff: number;
  prediction_time: string;
  milestones: RiskMilestone[];
}

interface RiskFactor {
  feature: string;
  impact: number;
  direction: "increases_risk" | "decreases_risk";
  value: unknown;
}

interface RiskPrediction {
  turnaround_id: string;
  risk_score: number;
  raw_risk_score: number | null;
  calibrated: boolean;
  risk_band: keyof typeof BAND_LABEL;
  threshold: number;
  policy: string;
  prediction_time: string;
  model_version: string;
  top_factors: RiskFactor[];
  disclaimer: string;
}

type RiskState =
  | { status: "idle" | "loading"; data: null; error: null }
  | { status: "ready"; data: RiskPrediction; error: null }
  | { status: "error"; data: null; error: string };

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function buildRequest(flight: Flight, stand: Stand, flights: Flight[]): RiskRequest {
  const milestones = flight.milestones;
  const scheduledOn = milestones[0].planned;
  const scheduledOff = milestones[milestones.length - 1].planned;
  const cutoff = scheduledOff - 30 * MIN;
  const ctot = flight.acdm?.ctot ?? null;
  const active = flights.filter((item) => {
    const first = item.milestones[0]?.planned;
    const last = item.milestones[item.milestones.length - 1]?.planned;
    return first !== undefined && last !== undefined && first <= cutoff && last >= cutoff;
  }).length;

  return {
    turnaround_id: flight.id,
    flight_key: flight.id,
    airline: flight.airline.code,
    aircraft_type: AC_TYPE_TO_ML[flight.acType],
    stand_id: stand.id,
    pier: stand.pier,
    is_remote: stand.remote,
    wide: stand.wide,
    pax: flight.pax,
    bags: flight.bags,
    seats: flight.seats,
    deicing: flight.acdm?.deicing ?? false,
    // Demo weather layer; METAR/weather integration is a separate feed.
    weather_score: 0.24,
    wind_kt: 12,
    visibility_km: 10,
    temperature_c: 18,
    scheduled_on_block: iso(scheduledOn),
    scheduled_off_block: iso(scheduledOff),
    actual_on_block: milestones[0].actual !== null ? iso(milestones[0].actual) : null,
    taxi_out_min: flight.acdm?.taxiOutMin ?? 15,
    ctot: ctot !== null ? iso(ctot) : null,
    active_turnarounds_at_cutoff: active,
    prediction_time: iso(cutoff),
    milestones: milestones.map((milestone, index) => {
      const next = milestones[index + 1];
      const plannedEnd = next ? next.planned : milestone.planned;
      return {
        code: RISK_CODE[milestone.key],
        sequence: index,
        planned_start: iso(milestone.planned),
        planned_end: iso(plannedEnd),
        actual_start: milestone.actual !== null ? iso(milestone.actual) : null,
        actual_end: milestone.actual !== null ? iso(milestone.actual) : null,
      };
    }),
  };
}

function useRiskPrediction(payload: RiskRequest | null): RiskState {
  const key = payload ? JSON.stringify(payload) : "";
  const [state, setState] = useState<RiskState>({
    status: "idle",
    data: null,
    error: null,
  });

  useEffect(() => {
    if (!key) {
      setState({ status: "idle", data: null, error: null });
      return;
    }
    const controller = new AbortController();
    setState({ status: "loading", data: null, error: null });

    const url = RISK_POLICY
      ? `${RISK_API}/predict?policy=${encodeURIComponent(RISK_POLICY)}`
      : `${RISK_API}/predict`;
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: key,
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = (await response.json()) as RiskPrediction;
        // Drift izleme: tahmin, gerçek off-block gelince etiketle eşleşsin.
        if (payload) {
          recordPrediction({
            turnaroundId: data.turnaround_id,
            scheduledOff: Date.parse(payload.scheduled_off_block),
            score: data.risk_score,
            modelVersion: data.model_version,
          });
        }
        setState({ status: "ready", data, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          status: "error",
          data: null,
          error: error instanceof Error ? error.message : "bilinmeyen hata",
        });
      });

    return () => controller.abort();
  }, [key]);

  return state;
}

function factorLabel(feature: string): string {
  return FEATURE_LABEL[feature] ?? feature.replace(/_/g, " ");
}

export function RiskCard({
  flight,
  stand,
  flights,
}: {
  flight: Flight;
  stand: Stand;
  flights: Flight[];
}) {
  const payload = useMemo(() => buildRequest(flight, stand, flights), [flight, stand, flights]);
  const state = useRiskPrediction(payload);

  if (state.status === "idle" || state.status === "loading") {
    return (
      <div className="risk-card is-loading">
        <div className="risk-head">
          <span className="risk-dot" />
          <b>TURNAROUND RİSKİ</b>
          <span className="risk-src">ML · T-30</span>
        </div>
        <p className="risk-note">Tahmin hesaplanıyor…</p>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="risk-card is-error">
        <div className="risk-head">
          <span className="risk-dot" />
          <b>TURNAROUND RİSKİ</b>
          <span className="risk-src">ML · çevrimdışı</span>
        </div>
        <p className="risk-note">
          Tahmin servisi yanıt vermiyor. ML API’yi başlatın:{" "}
          <code>cd ml &amp;&amp; uv run aeroops-serve</code>
        </p>
      </div>
    );
  }

  const data = state.data;
  if (data === null) return null;

  const score = Math.round(data.risk_score * 100);
  const threshold = Math.round(data.threshold * 100);
  const rawScore = data.raw_risk_score === null ? null : Math.round(data.raw_risk_score * 100);
  const policyLabel = POLICY_LABEL[data.policy] ?? data.policy;
  const factors = data.top_factors.slice(0, 3);

  return (
    <div className={`risk-card is-${data.risk_band}`}>
      <div className="risk-head">
        <span className="risk-dot" />
        <b>TURNAROUND RİSKİ</b>
        <span className="risk-src">{data.calibrated ? "ML · T-30 · kalibre" : "ML · T-30"}</span>
      </div>
      <div className="risk-score-row">
        <div className="risk-score">
          <b>{score}%</b>
          <span>{BAND_LABEL[data.risk_band]} risk</span>
        </div>
        <div className="risk-side">
          <span>
            eşik %{threshold} · {policyLabel}
          </span>
          {rawScore !== null && <span>ham skor %{rawScore}</span>}
          <span>{fmtTime(Date.parse(data.prediction_time))} anı</span>
        </div>
      </div>
      <div className="risk-bar">
        <i style={{ width: `${Math.max(3, score)}%` }} />
        <span style={{ left: `${Math.min(97, threshold)}%` }} />
      </div>
      {factors.length > 0 && (
        <ul className="risk-factors">
          {factors.map((factor) => (
            <li key={factor.feature}>
              <span>{factorLabel(factor.feature)}</span>
              <b className={factor.impact >= 0 ? "is-up" : "is-down"}>
                {factor.impact >= 0 ? "+" : ""}
                {(factor.impact * 100).toFixed(1)}
              </b>
            </li>
          ))}
        </ul>
      )}
      <div className="risk-foot">
        <span>nedenler: eğitim referansına göre sapma</span>
        <span>{data.model_version.replace(/^0\.\d+\.\d+-/, "")}</span>
      </div>
    </div>
  );
}
