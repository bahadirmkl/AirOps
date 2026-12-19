import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import ApronScene, { type FocusRequest } from "./scene/ApronScene";
import { RiskCard } from "./RiskCard";
import {
  pendingPredictionCount,
  pendingPredictionIds,
  useDriftStatus,
  useOutcomeSync,
  type DriftState,
  type DriftStatus,
} from "./drift";
import { useAcdmFeed, type AcdmFeedStatus } from "./aodb/feed";
import { projectAodb } from "./aodb/projection";
import { AodbStore } from "./aodb/store";
import {
  clearPersisted,
  createPersistenceWriter,
  getBrowserStorage,
  loadPersisted,
  persistedSize,
  type PersistenceWriter,
} from "./aodb/persist";
import {
  ACDM_MILESTONES,
  MIN,
  PHASE_COLOR,
  PHASE_LABEL,
  buildFlights,
  fmtClock,
  fmtDate,
  fmtTime,
  minutesUntil,
  viewFlight,
  type AcdmView,
  type Flight,
} from "./data";
import {
  LIVE_RADIUS_NM,
  MATCH_REASON_LABEL,
  applyLiveIdentity,
  compass,
  fmtAlt,
  fmtDistance,
  fmtSpeed,
  liveEtaMinutes,
  liveStatusText,
  matchLiveToFlights,
  useLiveTraffic,
  type LiveFeed,
  type LiveMatch,
} from "./live";

const FEED_STATUS_LABEL: Record<AcdmFeedStatus, string> = {
  connecting: "bağlanıyor",
  live: "canlı",
  stale: "gecikti",
  offline: "kapalı",
};

const DRIFT_STATUS_LABEL: Record<DriftStatus, string> = {
  unknown: "yok",
  ok: "stabil",
  watch: "izle",
  alert: "alarm",
};

const DRIFT_CHIP_CLASS: Record<DriftStatus, string> = {
  unknown: "",
  ok: "chip-live",
  watch: "chip-mock",
  alert: "chip-offline",
};

function driftTitle(state: DriftState): string {
  const snapshot = state.snapshot;
  if (!snapshot) {
    return `ML drift izleme kapalı veya API yanıt vermiyor${state.error ? ` — ${state.error}` : ""}`;
  }
  const { window: stats, features, calibration } = snapshot;
  const top = features.top[0];
  const parts = [
    stats.sufficient
      ? `${stats.observations}/${stats.capacity} tahmin penceresi`
      : `veri toplanıyor ${stats.observations}/${stats.min_observations}`,
    `${stats.matured_outcomes} olgun etiket, ${stats.pending_outcomes} bekliyor`,
    stats.sufficient
      ? top
        ? `en yüksek sapma ${top.feature} (PSI ${top.psi})`
        : "sapma yok"
      : "kayma için yeterli gözlem yok",
    `kalibrasyon ${calibration.status}`,
  ];
  return `ML drift izleme: ${parts.join(" · ")}`;
}

const PHASE_FILTERS = [
  { id: "all", label: "Tümü" },
  { id: "A", label: "A" },
  { id: "B", label: "B" },
  { id: "C", label: "C" },
  { id: "D", label: "D" },
  { id: "R", label: "Uzak" },
];

export default function App() {
  // Kalıcı kayıt varsa (ve TTL içindeyse) store onunla açılır: snapshot,
  // idempotency defteri ve son SSE olay kimliği geri gelir. Yoksa seed kullanılır.
  const [boot] = useState(() => {
    const storage = getBrowserStorage();
    const persisted = storage ? loadPersisted(storage) : null;
    const store = new AodbStore(persisted?.state.snapshot ?? buildFlights(Date.now()).snapshot);
    if (persisted) store.restoreState(persisted.state);
    return { storage, persisted, store };
  });
  const { store } = boot;
  const [persistenceBox] = useState<{ current: PersistenceWriter | null }>(() => ({
    current: null,
  }));
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const projected = useMemo(() => projectAodb(snapshot), [snapshot]);
  const canonicalFlights = projected.flights;
  const stands = projected.stands;
  const flightKeyParam = useMemo(
    () =>
      snapshot.legs
        .map((leg) => leg.flightKey)
        .sort()
        .join(","),
    [snapshot.legs],
  );
  const feed = useAcdmFeed(store, flightKeyParam, {
    initialLastEventId: boot.persisted?.lastEventId ?? null,
    onEventId: (id) => persistenceBox.current?.setLastEventId(id),
  });
  const [now, setNow] = useState(() => Date.now());
  const [selected, setSelected] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<FocusRequest>({ standId: null, nonce: 0 });
  const [pier, setPier] = useState("all");
  const [query, setQuery] = useState("");
  const [showLive, setShowLive] = useState(true);

  const live = useLiveTraffic();
  const drift = useDriftStatus();
  const matches = useMemo(
    () => matchLiveToFlights(canonicalFlights, live.aircraft),
    [canonicalFlights, live.aircraft],
  );

  // ADS-B eşleşmesi gözlem olarak kanonik store'a yazılır (FlightLeg.live);
  // yalnızca gözlem kimliği değiştiğinde bildirim üretir.
  useEffect(() => {
    for (const match of matches) {
      store.recordLiveObservation(match.flight.id, {
        icao24: match.aircraft.hex,
        typeCode: match.aircraft.typeCode ?? undefined,
        registration: match.aircraft.reg ?? undefined,
        callsign: match.aircraft.callsign || undefined,
        matchedBy: match.reason,
      });
    }
  }, [matches, store]);

  // Store değişimlerini geciktirerek kalıcı depoya yazar; sayfa kapanırken
  // bekleyen yazım hemen uygulanır.
  useEffect(() => {
    if (!boot.storage) return;
    const writer = createPersistenceWriter(boot.storage, store);
    persistenceBox.current = writer;
    const flush = () => {
      writer.flush();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      flush();
      writer.detach();
      persistenceBox.current = null;
    };
  }, [boot.storage, store, persistenceBox]);

  // Görünen kimlik (uçuş no, tescil, koltuk) yalnızca sunum katmanında uygulanır;
  // AODB'nin designator/stand/plan alanlarını değiştirmez.
  const flights = useMemo(() => {
    if (matches.length === 0) return canonicalFlights;
    const planeByFlight = new Map(matches.map((match) => [match.flight.id, match.aircraft]));
    let changed = false;
    const next = canonicalFlights.map((flight) => {
      const plane = planeByFlight.get(flight.id);
      if (!plane || flight.milestones[0].actual !== null) return flight;
      const updated = applyLiveIdentity(flight, plane);
      if (updated !== flight) changed = true;
      return updated;
    });
    return changed ? next : canonicalFlights;
  }, [canonicalFlights, matches]);

  // Tahmin edilen uçuşun gerçek off-block'u oluşunca etiketi ML API'ye bildir;
  // bu, canlı Brier/ECE takibini besler.
  useOutcomeSync(flights);

  const matchByFlight = useMemo(() => new Map(matches.map((m) => [m.flight.id, m])), [matches]);
  const liveFlightByHex = useMemo(
    () => new Map(matches.map((m) => [m.aircraft.hex, m.flight.id])),
    [matches],
  );
  const airborne = useMemo(() => live.aircraft.filter((a) => !a.onGround).length, [live.aircraft]);

  // dev yardımcısı: canlı kanonik store, feed ve A-CDM hedeflerini incelemek için
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __aeroopsAodb?: unknown }).__aeroopsAodb = {
      schemaVersion: snapshot.schemaVersion,
      airport: snapshot.airport,
      generatedAt: snapshot.generatedAt,
      counts: {
        stands: snapshot.stands.length,
        legs: snapshot.legs.length,
        turnarounds: snapshot.turnarounds.length,
        assignments: snapshot.assignments.length,
        messages: snapshot.messages.length,
        liveObservedLegs: snapshot.legs.filter((leg) => leg.live).length,
        acdmTargets: snapshot.turnarounds.filter((turnaround) => turnaround.acdm).length,
        messageTypes: snapshot.messages.reduce<Record<string, number>>((acc, message) => {
          acc[message.type] = (acc[message.type] ?? 0) + 1;
          return acc;
        }, {}),
      },
      store: store.getStats(),
      persistence: {
        enabled: Boolean(boot.storage),
        restored: Boolean(boot.persisted),
        restoredAgeMs: boot.persisted?.ageMs ?? null,
        resumeEventId: boot.persisted?.lastEventId ?? null,
        lastSavedAt: persistenceBox.current?.lastSavedAt() ?? null,
        chars: boot.storage ? persistedSize(boot.storage) : 0,
      },
      resetPersistence: () => {
        if (boot.storage) clearPersisted(boot.storage);
      },
      feed: {
        status: feed.status,
        mode: feed.mode,
        provider: feed.provider,
        lastEventAt: feed.lastEventAt,
        error: feed.error,
        stats: feed.stats,
      },
      recentMessages: snapshot.messages.slice(-6).map((message) => {
        const payload = message.payload as {
          flightKey?: string;
          leg?: { flightKey: string };
          assignment?: { flightKey: string };
        };
        return {
          messageId: message.messageId,
          type: message.type,
          occurredAt: message.occurredAt,
          flightKey:
            payload.flightKey ?? payload.leg?.flightKey ?? payload.assignment?.flightKey ?? null,
          targets: message.type === "AcdmTarget" ? message.payload.targets : null,
        };
      }),
      sample: {
        leg: snapshot.legs[0],
        turnaround: snapshot.turnarounds[0],
        message: snapshot.messages[0],
        acdm: snapshot.turnarounds[0]?.acdm ?? null,
      },
    };
  }, [
    snapshot,
    store,
    feed.status,
    feed.mode,
    feed.provider,
    feed.lastEventAt,
    feed.error,
    feed.stats,
  ]);

  // dev yardımcısı: feed bağlantısını ve uygulama istatistiklerini doğrulamak için
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __aeroopsAcdm?: unknown }).__aeroopsAcdm = {
      status: feed.status,
      mode: feed.mode,
      provider: feed.provider,
      lastEventAt: feed.lastEventAt,
      error: feed.error,
      stats: feed.stats,
      store: store.getStats(),
      reconnect: feed.reconnect,
    };
  }, [
    store,
    feed.status,
    feed.mode,
    feed.provider,
    feed.lastEventAt,
    feed.error,
    feed.stats,
    feed.reconnect,
  ]);

  // dev yardımcısı: canlı beslemeyi ve eşleşmeleri tarayıcıdan doğrulamak için
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __aeroopsLive?: unknown }).__aeroopsLive = {
      status: live.status,
      provider: live.provider,
      fetchedAt: live.fetchedAt,
      error: live.error,
      aircraft: live.aircraft.length,
      airborne,
      matches: matches.map((m) => ({
        flight: m.flight.flightNo,
        stand: m.flight.standId,
        callsign: m.aircraft.callsign,
        hex: m.aircraft.hex,
        reason: m.reason,
        distKm: Math.round(m.aircraft.distKm),
      })),
      nearest: live.aircraft.slice(0, 5).map((a) => ({
        callsign: a.callsign,
        km: Math.round(a.distKm),
        altFt: a.altFt,
      })),
    };
  }, [live.status, live.provider, live.fetchedAt, live.error, live.aircraft, matches, airborne]);

  // dev yardımcısı: ML drift durumunu ve bekleyen etiketleri doğrulamak için
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __aeroopsDrift?: unknown }).__aeroopsDrift = {
      status: drift.status,
      error: drift.error,
      snapshot: drift.snapshot,
      pendingPredictions: pendingPredictionCount,
      pendingIds: pendingPredictionIds,
    };
  }, [drift.status, drift.error, drift.snapshot]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const flightByStand = useMemo(() => {
    const map = new Map<string, Flight>();
    const byId = new Map(flights.map((f) => [f.id, f]));
    for (const s of stands) {
      const f = s.flightId ? byId.get(s.flightId) : null;
      if (f) map.set(s.id, f);
    }
    return map;
  }, [flights, stands]);

  const views = useMemo(() => {
    const map = new Map<string, ReturnType<typeof viewFlight>>();
    for (const f of flights) map.set(f.id, viewFlight(f, now));
    return map;
  }, [flights, now]);

  const stats = useMemo(() => {
    const active = flights.filter((f) => f.milestones[0].actual !== null);
    const delayed = active.filter((f) => (views.get(f.id)?.delayMin ?? 0) >= 5);
    const onTime = active.length
      ? Math.round(((active.length - delayed.length) / active.length) * 100)
      : 0;
    const expected = flights.filter((f) => (views.get(f.id)?.phase ?? "") === "expected").length;
    const occupied = flightByStand.size;
    return {
      active: active.length,
      onTime,
      delayed: delayed.length,
      expected,
      occupied,
      total: stands.length,
      load: Math.round((occupied / stands.length) * 100),
    };
  }, [flights, views, flightByStand, stands.length]);

  const railStands = useMemo(() => {
    const q = query.trim().toLowerCase();
    const order: Record<string, number> = {
      delayed: 0,
      pushback: 1,
      boarding: 2,
      turnaround: 3,
      expected: 4,
    };
    return stands
      .filter((s) => (pier === "all" ? true : pier === "R" ? s.remote : s.pier === pier))
      .filter((s) => {
        if (!q) return true;
        const f = flightByStand.get(s.id);
        return (
          s.id.toLowerCase().includes(q) ||
          (f?.flightNo.toLowerCase().includes(q) ?? false) ||
          (f?.destination.toLowerCase().includes(q) ?? false) ||
          (f?.airline.name.toLowerCase().includes(q) ?? false)
        );
      })
      .sort((a, b) => {
        const fa = flightByStand.get(a.id);
        const fb = flightByStand.get(b.id);
        const oa = fa ? (order[views.get(fa.id)?.phase ?? "turnaround"] ?? 5) : 6;
        const ob = fb ? (order[views.get(fb.id)?.phase ?? "turnaround"] ?? 5) : 6;
        return oa - ob || a.id.localeCompare(b.id);
      });
  }, [stands, pier, query, flightByStand, views]);

  const selectedStand = stands.find((s) => s.id === selected) ?? null;
  const selectedFlight = selected ? (flightByStand.get(selected) ?? null) : null;
  const selectedView = selectedFlight ? (views.get(selectedFlight.id) ?? null) : null;

  const selectStand = (id: string | null) => {
    setSelected(id);
    setFocusRequest((prev) => ({ standId: id, nonce: prev.nonce + 1 }));
  };

  const resetView = () => {
    setSelected(null);
    setFocusRequest((prev) => ({ standId: null, nonce: prev.nonce + 1 }));
  };

  return (
    <div className="app">
      <ApronScene
        flights={flights}
        stands={stands}
        now={now}
        selectedStandId={selected}
        focusRequest={focusRequest}
        onSelect={selectStand}
        live={live.aircraft}
        liveFlightByHex={liveFlightByHex}
        liveVisible={showLive}
      />

      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">◈</span>
          <span className="brand-name">AeroOps</span>
        </div>
        <div className="topbar-sep" />
        <div className="airport">
          <span className="airport-name">İGA İstanbul Havalimanı</span>
          <span className="airport-sub">Terminal 1 · Kuzey Apron</span>
        </div>
        <span className="chip chip-mock" title="Gerçek AODB bağlantısı yok — demo verisi">
          MOCK AODB
        </span>
        <span
          className={`chip chip-feed ${
            feed.status === "live"
              ? "chip-live"
              : feed.status === "offline"
                ? "chip-offline"
                : "chip-pending"
          }`}
          title={`${feed.mode === "upstream" ? "Gerçek A-CDM upstream" : "Yerel A-CDM simülatörü"} · ${feed.stats.received} mesaj, ${feed.stats.applied} uygulandı${feed.error ? ` — ${feed.error}` : ""}`}
        >
          A-CDM {feed.mode === "upstream" ? "FEED" : "SİM"} · {FEED_STATUS_LABEL[feed.status]}
        </span>
        <span
          className={`chip chip-feed ${DRIFT_CHIP_CLASS[drift.status]}`}
          title={driftTitle(drift)}
        >
          ML İZLEME · {DRIFT_STATUS_LABEL[drift.status]}
        </span>

        <div className="topbar-right">
          <div className="wx">
            <span className="wx-temp">18°</span>
            <span className="wx-detail">
              240° / 12 kt
              <br />
              görüş 10 km
            </span>
          </div>
          <div className="clock">
            <span className="clock-time">{fmtClock(now)}</span>
            <span className="clock-date">{fmtDate(now)} · TRT</span>
          </div>
          <button
            className={`live live-${live.status} ${showLive ? "" : "is-off"}`}
            onClick={() => setShowLive((v) => !v)}
            aria-pressed={showLive}
            title={`${liveStatusText(live, now)}${live.error ? ` — ${live.error}` : ""} · kapsama ${LIVE_RADIUS_NM} nm · canlı uçak katmanını ${showLive ? "kapat" : "aç"}`}
          >
            <i className="live-dot" />
            {live.status === "live"
              ? `CANLI · ${airborne}`
              : live.status === "loading"
                ? "ADS-B…"
                : live.status === "stale"
                  ? "ADS-B GECİKTİ"
                  : "ADS-B KAPALI"}
          </button>
        </div>
      </header>

      <section className="kpis">
        <Kpi label="Aktif uçuş" value={String(stats.active)} sub={`${stats.expected} yaklaşıyor`} />
        <Kpi
          label="On-time"
          value={`${stats.onTime}%`}
          sub={`${stats.active - stats.delayed}/${stats.active} zamanında`}
          tone={stats.onTime >= 80 ? "ok" : "warn"}
        />
        <Kpi
          label="Geciken"
          value={String(stats.delayed)}
          sub={stats.delayed ? "müdahale önerilir" : "sorun yok"}
          tone={stats.delayed ? "bad" : "ok"}
        />
        <Kpi
          label="Stand doluluğu"
          value={`${stats.load}%`}
          sub={`${stats.occupied}/${stats.total} stand`}
        />
        <Kpi
          label="Havada"
          value={live.status === "live" || live.status === "stale" ? String(airborne) : "—"}
          sub={liveStatusText(live, now)}
          tone={live.status === "stale" ? "warn" : live.status === "offline" ? "bad" : undefined}
        />
        <Kpi label="Apron" value="2" sub="kuzey sahası" />
      </section>

      <aside className="rail">
        <div className="rail-head">
          <input
            className="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Stand / uçuş / şehir ara"
            spellCheck={false}
          />
          <div className="filters">
            {PHASE_FILTERS.map((f) => (
              <button
                key={f.id}
                className={`filter ${pier === f.id ? "is-on" : ""}`}
                onClick={() => setPier(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div className="rail-list">
          {railStands.map((stand) => {
            const flight = flightByStand.get(stand.id);
            const view = flight ? views.get(flight.id) : null;
            const color = view ? PHASE_COLOR[view.phase] : "#33414e";
            return (
              <button
                key={stand.id}
                className={`stand-row ${selected === stand.id ? "is-sel" : ""} ${
                  flight ? "" : "is-empty"
                }`}
                onClick={() => selectStand(stand.id)}
              >
                <span
                  className="stand-dot"
                  style={{ background: color, boxShadow: `0 0 10px ${color}` }}
                />
                <span className="stand-id">{stand.id}</span>
                <span className="stand-flight">
                  {flight ? `${flight.flightNo}` : "—"}
                  <em>
                    {flight
                      ? `${flight.origin}→${flight.destination}`
                      : stand.remote
                        ? "uzak stand"
                        : "boş"}
                  </em>
                </span>
                <span className="stand-time">
                  {flight && view ? (
                    <>
                      {fmtTime(view.milestones[view.milestones.length - 1].planned)}
                      {view.delayMin >= 5 && <b>+{view.delayMin}</b>}
                    </>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </span>
              </button>
            );
          })}
          {railStands.length === 0 && <p className="rail-empty">Sonuç yok.</p>}
        </div>

        <div className="rail-foot">
          <span>{railStands.length} stand</span>
          <button className="link" onClick={resetView}>
            Genel görünüm
          </button>
        </div>
      </aside>

      <aside className={`panel ${selected ? "is-open" : ""}`}>
        {selectedStand ? (
          <>
            <div className="panel-head">
              <div>
                <div className="panel-eyebrow">
                  {selectedStand.remote ? "Uzak stand" : `${selectedStand.pier} pier`} · kapı{" "}
                  {selectedStand.gate}
                </div>
                <h2>
                  Stand {selectedStand.id}
                  <span className="tag">{selectedStand.wide ? "geniş gövde" : "dar gövde"}</span>
                </h2>
              </div>
              <button className="icon-btn" onClick={resetView} aria-label="Kapat">
                ✕
              </button>
            </div>

            {selectedFlight && selectedView ? (
              <div className="panel-body">
                <div className="flight-card">
                  <div className="flight-top">
                    <span className="flight-no">{selectedFlight.flightNo}</span>
                    <span
                      className="phase-pill"
                      style={{
                        color: PHASE_COLOR[selectedView.phase],
                        borderColor: `${PHASE_COLOR[selectedView.phase]}55`,
                        background: `${PHASE_COLOR[selectedView.phase]}14`,
                      }}
                    >
                      {PHASE_LABEL[selectedView.phase]}
                    </span>
                  </div>
                  <div className="flight-airline">
                    {selectedFlight.airline.name} ·{" "}
                    {selectedFlight.liveType ?? selectedFlight.acType} ·{" "}
                    {selectedFlight.registration}
                  </div>

                  <div className="route">
                    <div className="route-end">
                      <span className="route-code">{selectedFlight.origin}</span>
                      <span className="route-city">{selectedFlight.originCity}</span>
                      <span className="route-time">{fmtTime(selectedFlight.sta)}</span>
                    </div>
                    <div className="route-mid">
                      <span className="route-plane">✈</span>
                      <span className="route-line" />
                      <span className="route-dur">
                        {selectedFlight.direction === "dep" ? "kalkış" : "varış"}
                      </span>
                    </div>
                    <div className="route-end is-right">
                      <span className="route-code">{selectedFlight.destination}</span>
                      <span className="route-city">{selectedFlight.destinationCity}</span>
                      <span className="route-time">{fmtTime(selectedFlight.etd)}</span>
                    </div>
                  </div>
                </div>

                {selectedView.phase === "expected" && (
                  <LiveAdsbCard
                    match={matchByFlight.get(selectedFlight.id) ?? null}
                    feed={live}
                    now={now}
                  />
                )}

                <div className="meta-grid">
                  <Meta k="Yolcu" v={`${selectedFlight.pax}/${selectedFlight.seats}`} />
                  <Meta k="Bagaj" v={`${selectedFlight.bags} adet`} />
                  <Meta k="Stand" v={selectedStand.id} />
                  <Meta k="Kapı" v={selectedStand.gate} />
                  <Meta
                    k="On-block"
                    v={
                      selectedView.onBlockActual
                        ? fmtTime(selectedView.onBlockActual)
                        : minutesUntil(selectedFlight.milestones[0].planned, now)
                    }
                  />
                  <Meta
                    k="Gecikme"
                    v={selectedView.delayMin >= 5 ? `+${selectedView.delayMin} dk` : "yok"}
                    tone={selectedView.delayMin >= 5 ? "bad" : "ok"}
                  />
                </div>

                {selectedView.acdm && <AcdmCard view={selectedView.acdm} />}

                <RiskCard flight={selectedFlight} stand={selectedStand} flights={flights} />

                {selectedFlight.delayReason && selectedView.delayMin >= 5 && (
                  <div className="alert">
                    <span className="alert-dot" />
                    <div>
                      <b>{selectedFlight.delayReason}</b>
                      <span>
                        Tahmini kalkış{" "}
                        {fmtTime(
                          selectedFlight.milestones[selectedFlight.milestones.length - 1].planned +
                            selectedView.delayMin * MIN,
                        )}
                      </span>
                    </div>
                  </div>
                )}

                <div className="progress-block">
                  <div className="progress-head">
                    <span>Turnaround</span>
                    <span>
                      {selectedView.active
                        ? `${selectedView.active.short} · ${minutesUntil(selectedView.active.planned, now)}`
                        : selectedView.ready
                          ? "tamamlandı"
                          : (() => {
                              const next = selectedView.milestones.find(
                                (m) => m.state === "pending",
                              );
                              return next
                                ? `sıradaki: ${next.short} · ${minutesUntil(next.planned, now)}`
                                : "beklemede";
                            })()}
                    </span>
                  </div>
                  <div className="progress-bar">
                    <i style={{ width: `${Math.round(selectedView.progress * 100)}%` }} />
                  </div>
                  <div className="progress-foot">
                    <span>
                      {selectedView.milestones.filter((m) => m.state === "done").length}/
                      {selectedView.milestones.length} adım
                    </span>
                    <span>%{Math.round(selectedView.progress * 100)}</span>
                  </div>
                </div>

                <h3 className="section-title">Turnaround adımları</h3>
                <ol className="timeline">
                  {selectedView.milestones.map((m) => (
                    <li key={m.key} className={`tl-row tl-${m.state}`}>
                      <span className="tl-dot" />
                      <div className="tl-main">
                        <span className="tl-label">{m.label}</span>
                        <span className="tl-times">
                          plan {fmtTime(m.planned)}
                          {m.actual !== null ? ` · gerçek ${fmtTime(m.actual)}` : ""}
                        </span>
                      </div>
                      <span className="tl-status">
                        {m.state === "done"
                          ? m.slipMin >= 2
                            ? `+${m.slipMin} dk`
                            : "tamam"
                          : m.state === "active"
                            ? "devam"
                            : "—"}
                      </span>
                    </li>
                  ))}
                </ol>

                <div className="panel-foot">
                  <span>
                    AODB mock · A-CDM {feed.mode === "upstream" ? "feed" : "sim"} ·{" "}
                    {FEED_STATUS_LABEL[feed.status]}
                  </span>
                  <span>
                    {feed.lastEventAt
                      ? `son olay ${fmtClock(feed.lastEventAt).slice(0, 5)}`
                      : "olay bekleniyor"}
                  </span>
                </div>
              </div>
            ) : (
              <div className="panel-body">
                <div className="empty-state">
                  <div className="empty-ring" />
                  <b>Stand boş</b>
                  <p>
                    Bu standa atanmış uçuş yok. Sol listeden başka bir stand seçebilir veya sahnede
                    bir uçağa tıklayabilirsin.
                  </p>
                </div>
              </div>
            )}
          </>
        ) : null}
      </aside>

      <div className="bottom-bar">
        <div className="legend">
          {(["turnaround", "boarding", "pushback", "delayed", "expected"] as const).map((p) => (
            <span key={p}>
              <i style={{ background: PHASE_COLOR[p] }} />
              {PHASE_LABEL[p]}
            </span>
          ))}
        </div>
        <span className="hint">
          sürükle: döndür · tekerlek: zoom · tıkla: detay
          {showLive && live.aircraft.length > 0 ? " · hava katmanı: mesafe √ ölçek" : ""}
        </span>
      </div>
    </div>
  );
}

function Kpi({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub: string;
  tone?: "ok" | "warn" | "bad";
}) {
  return (
    <div className="kpi">
      <span className="kpi-label">{label}</span>
      <span className={`kpi-value ${tone ? `tone-${tone}` : ""}`}>{value}</span>
      <span className="kpi-sub">{sub}</span>
    </div>
  );
}

function Meta({ k, v, tone }: { k: string; v: string; tone?: "ok" | "bad" }) {
  return (
    <div className="meta">
      <span>{k}</span>
      <b className={tone ? `tone-${tone}` : ""}>{v}</b>
    </div>
  );
}

const SLOT_LABEL: Record<AcdmView["slotStatus"], string> = {
  PENDING: "slot bekliyor",
  OK: "slot uyumlu",
  AT_RISK: "slot riski",
  MISSED: "slot kaçtı",
  NOT_REGULATED: "slot yok",
};

/** A-CDM hedefleri: TOBT / TSAT / CTOT / TTOT ve 16 milestone referansı */
function AcdmCard({ view }: { view: AcdmView }) {
  return (
    <div className={`acdm-card is-${view.slotStatus.toLowerCase().replace(/_/g, "-")}`}>
      <div className="acdm-head">
        <span className="acdm-dot" />
        <b>A-CDM HEDEFLERİ</b>
        <span className="acdm-status">{SLOT_LABEL[view.slotStatus]}</span>
      </div>
      <div className="acdm-grid">
        <Meta k="TOBT" v={fmtTime(view.tobt)} />
        <Meta k="TSAT" v={fmtTime(view.tsat)} />
        <Meta k="CTOT" v={view.ctot === null ? "—" : fmtTime(view.ctot)} />
        <Meta k="TTOT" v={fmtTime(view.ttot)} />
      </div>
      <div className="acdm-foot">
        <span>
          TOBT {view.tobtSource} · {view.tobtUpdates} güncelleme
        </span>
        <span>
          taksi {view.taxiOutMin} dk{view.deicing ? " · de-icing" : ""}
        </span>
      </div>
      <details className="acdm-ref">
        <summary>16 milestone eşlemesi</summary>
        <ol>
          {ACDM_MILESTONES.map((milestone) => (
            <li key={milestone.code} className={milestone.mapsTo.length > 0 ? "is-linked" : ""}>
              <span className="acdm-ref-no">{String(milestone.number).padStart(2, "0")}</span>
              <span className="acdm-ref-name">{milestone.short}</span>
              <span className="acdm-ref-map">
                {milestone.mapsTo.length > 0 ? milestone.mapsTo.join(" · ") : milestone.phase}
              </span>
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

/** Yaklaşan bir AODB uçuşuyla eşleşen canlı ADS-B uçağının telemetrisi */
function LiveAdsbCard({
  match,
  feed,
  now,
}: {
  match: LiveMatch | null;
  feed: LiveFeed;
  now: number;
}) {
  if (!match) {
    return (
      <div className="adsb-card is-idle">
        <div className="adsb-head">
          <span className="adsb-dot" />
          <b>CANLI ADS-B</b>
          <span className="adsb-src">{liveStatusText(feed, now)}</span>
          <button className="adsb-refresh" onClick={feed.refresh} title="Yenile">
            ↻
          </button>
        </div>
        <p className="adsb-note">
          {feed.status === "offline"
            ? "Canlı ADS-B kaynağı kapalı; uçuş mock AODB verisinden gösteriliyor."
            : "Bu uçuşla eşleşen bir ADS-B yayını yok (aynı havayolu / uçuş numarası bulunamadı)."}
        </p>
      </div>
    );
  }

  const plane = match.aircraft;
  const eta = liveEtaMinutes(plane);
  const identity = [plane.typeCode, plane.reg].filter(Boolean).join(" · ");

  return (
    <div className="adsb-card">
      <div className="adsb-head">
        <span className="adsb-dot is-live" />
        <b>CANLI ADS-B</b>
        <span className="adsb-src">{liveStatusText(feed, now)}</span>
        <button className="adsb-refresh" onClick={feed.refresh} title="Yenile">
          ↻
        </button>
      </div>
      <div className="adsb-row">
        <span className="adsb-callsign">{plane.callsign || plane.hex.toUpperCase()}</span>
        <span className="adsb-type">{identity || plane.hex.toUpperCase()}</span>
      </div>
      <div className="adsb-grid">
        <Meta k="Mesafe" v={`${fmtDistance(plane.distKm)} ${compass(plane.bearingDeg)}`} />
        <Meta k="İrtifa" v={fmtAlt(plane.altFt)} />
        <Meta k="Yer hızı" v={fmtSpeed(plane.gsKt)} />
        <Meta k="ETA" v={eta ? `${eta} dk` : "—"} />
      </div>
      <p className="adsb-note">
        Tahmini eşleşme: {MATCH_REASON_LABEL[match.reason]} · {compass(plane.bearingDeg)}{" "}
        {fmtDistance(plane.distKm)} ·{" "}
        {plane.seenSec !== null ? `${plane.seenSec} sn önce alındı` : "tazelik bilinmiyor"}
      </p>
    </div>
  );
}
