import { useCallback, useEffect, useState } from "react";
import { AIRCRAFT, retimeTurnaround, type AcType, type Flight } from "./data";

/** İGA İstanbul Havalimanı referans noktası (apron merkezi) */
export const IST_REF = { lat: 41.2753, lon: 28.7519 };

/** Canlı ADS-B katmanının kapsama yarıçapı (deniz mili) */
export const LIVE_RADIUS_NM = 150;

export interface LiveAircraft {
  hex: string;
  callsign: string;
  reg: string | null;
  typeCode: string | null;
  lat: number;
  lon: number;
  altFt: number | null;
  onGround: boolean;
  gsKt: number | null;
  track: number | null;
  vertFpm: number | null;
  seenSec: number | null;
  /** IST referansına kuş uçuşu mesafe */
  distKm: number;
  /** IST referansından manyetik olmayan bearing (0 = kuzey) */
  bearingDeg: number;
}

export type LiveStatus = "loading" | "live" | "stale" | "offline";

export interface LiveFeed {
  aircraft: LiveAircraft[];
  status: LiveStatus;
  provider: string | null;
  fetchedAt: number | null;
  error: string | null;
  refresh: () => void;
}

interface RawResponse {
  provider?: string;
  fetchedAt?: number;
  aircraft?: unknown;
}

const POLL_MS = 60_000;
const MAX_BACKOFF_MS = 240_000;

const toRad = (deg: number) => (deg * Math.PI) / 180;

function distanceKm(lat: number, lon: number): number {
  const R = 6371;
  const dLat = toRad(lat - IST_REF.lat);
  const dLon = toRad(lon - IST_REF.lon);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(IST_REF.lat)) * Math.cos(toRad(lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function bearingDeg(lat: number, lon: number): number {
  const φ1 = toRad(IST_REF.lat);
  const φ2 = toRad(lat);
  const Δλ = toRad(lon - IST_REF.lon);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (Math.atan2(y, x) * 180) / Math.PI;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseAircraft(raw: unknown): LiveAircraft[] {
  if (!Array.isArray(raw)) return [];
  const out: LiveAircraft[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const a = entry as Record<string, unknown>;
    if (typeof a.hex !== "string" || typeof a.lat !== "number" || typeof a.lon !== "number")
      continue;
    const callsign = typeof a.callsign === "string" ? a.callsign : "";
    const track = num(a.track);
    const seenSec = num(a.seenSec);
    out.push({
      hex: a.hex,
      callsign,
      reg: typeof a.reg === "string" ? a.reg : null,
      typeCode: typeof a.type === "string" ? a.type : null,
      lat: a.lat,
      lon: a.lon,
      altFt: num(a.altFt),
      onGround: a.onGround === true,
      gsKt: num(a.gsKt),
      track,
      vertFpm: num(a.vertFpm),
      seenSec,
      distKm: distanceKm(a.lat, a.lon),
      bearingDeg: bearingDeg(a.lat, a.lon),
    });
  }
  // yaşı bilinmeyen kayıtları kabul et, 2 dakikadan eski pozisyonları at
  return out.filter((a) => a.seenSec === null || a.seenSec <= 120);
}

/**
 * Açık ADS-B köprüsünden (`/api/adsb`, Vite dev/preview middleware) periyodik besleme.
 * 60 saniyede bir yenilenir; hata durumunda geri çekilir ve son iyi veriyi korur.
 */
export function useLiveTraffic(): LiveFeed {
  const [feed, setFeed] = useState<Omit<LiveFeed, "refresh">>({
    aircraft: [],
    status: "loading",
    provider: null,
    fetchedAt: null,
    error: null,
  });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let delay = POLL_MS;
    const controller = new AbortController();

    const tick = async () => {
      if (document.hidden) {
        timer = window.setTimeout(tick, 15_000);
        return;
      }
      try {
        const res = await fetch(
          `/api/adsb?lat=${IST_REF.lat}&lon=${IST_REF.lon}&nm=${LIVE_RADIUS_NM}`,
          { signal: controller.signal, headers: { accept: "application/json" } },
        );
        const type = res.headers.get("content-type") ?? "";
        if (!type.includes("application/json")) {
          throw new Error("Canlı ADS-B köprüsü bulunamadı (dev/preview sunucusu gerekir)");
        }
        const body = (await res.json()) as RawResponse & { error?: string };
        if (!res.ok) throw new Error(body.error ?? `ADS-B isteği başarısız (HTTP ${res.status})`);

        const fetchedAt = typeof body.fetchedAt === "number" ? body.fetchedAt : Date.now();
        const aircraft = parseAircraft(body.aircraft).sort((a, b) => a.distKm - b.distKm);
        if (cancelled) return;

        setFeed({
          aircraft,
          status: "live",
          provider: body.provider ?? null,
          fetchedAt,
          error: null,
        });
        delay = POLL_MS;
      } catch (err) {
        if (cancelled || controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : "ADS-B bağlantısı kurulamadı";
        setFeed((prev) => ({
          ...prev,
          status: prev.aircraft.length > 0 ? "stale" : "offline",
          error: message,
        }));
        delay = Math.min(delay * 2, MAX_BACKOFF_MS);
      } finally {
        if (!cancelled) timer = window.setTimeout(tick, delay);
      }
    };

    timer = window.setTimeout(tick, 300);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      controller.abort();
    };
  }, [nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  return { ...feed, refresh };
}

/* ------------------------------------------------------------------ */
/* AODB eşleştirme                                                     */
/* ------------------------------------------------------------------ */

const ICAO_TO_IATA: Record<string, string> = {
  THY: "TK",
  PGT: "PC",
  AJT: "VF",
  TKJ: "VF",
  SXS: "XQ",
  UAE: "EK",
  QTR: "QR",
  DLH: "LH",
  BAW: "BA",
  AFR: "AF",
  WZZ: "W6",
  AFL: "SU",
  KLM: "KL",
  SWR: "LX",
  AUA: "OS",
  TAR: "TU",
  MSR: "MS",
  RJA: "RJ",
  SVA: "SV",
  ETD: "EY",
  FDB: "FZ",
  KAC: "KU",
  GFA: "GF",
  OMA: "WY",
  RAM: "AT",
  AEE: "A3",
  ELY: "LY",
  IAW: "IA",
  SBI: "S7",
  KZR: "KC",
  AHY: "J2",
  IGO: "6E",
  VTI: "IX",
  SEJ: "SG",
};

export function airlineIata(callsign: string): string | null {
  const prefix = callsign.replace(/\s+/g, "").slice(0, 3).toUpperCase();
  return ICAO_TO_IATA[prefix] ?? null;
}

/** ADS-B tip kodundan sahnedeki en yakın model */
const AC_TYPE_BY_CODE: Record<string, AcType> = {
  A20N: "A320neo",
  A21N: "A321neo",
  A320: "A320neo",
  A321: "A321neo",
  B38M: "B737-8",
  B738: "B737-8",
  B39M: "B737-8",
  A332: "A330-300",
  A333: "A330-300",
  B77W: "B777-300ER",
  B77L: "B777-300ER",
  B772: "B777-300ER",
  B788: "B787-9",
  B789: "B787-9",
  B78X: "B787-9",
  A359: "A350-900",
  A35K: "A350-900",
};

export function acTypeFromCode(code: string | null): AcType | null {
  if (!code) return null;
  return AC_TYPE_BY_CODE[code.toUpperCase()] ?? null;
}

/** ADS-B callsign'inden AODB uçuş numarası: THY6302 → "TK 6302" */
export function aodbFlightNo(callsign: string): string | null {
  const compact = callsign.replace(/\s+/g, "").toUpperCase();
  if (compact.length < 4) return null;
  const iata = ICAO_TO_IATA[compact.slice(0, 3)];
  if (!iata) return null;
  const number = compact.slice(3);
  if (!/^[0-9][0-9A-Z]*$/.test(number)) return null;
  return `${iata} ${number}`;
}

/**
 * Eşleşen canlı uçağın **görünen** kimliğini projeksiyona uygular: uçuş no,
 * tescil, uçak tipi ve koltuk sayısı. Gözlem alanları (`liveHex`, `liveType`)
 * kanonik `FlightLeg.live` kaydından gelir; burada yeniden yazılmaz. Tip
 * değişirse koltuk sayısı yeni modele göre güncellenir, yolcu/bagaj oranı korunur.
 */
export function applyLiveIdentity(flight: Flight, plane: LiveAircraft): Flight {
  const acType = acTypeFromCode(plane.typeCode) ?? flight.acType;
  const registration = plane.reg?.trim() || flight.registration;
  const flightNo = aodbFlightNo(plane.callsign) ?? flight.flightNo;

  if (
    acType === flight.acType &&
    registration === flight.registration &&
    flightNo === flight.flightNo
  ) {
    return flight;
  }

  let seats = flight.seats;
  let pax = flight.pax;
  let bags = flight.bags;
  if (acType !== flight.acType) {
    const nextSeats = AIRCRAFT[acType].seats;
    const ratio = nextSeats / AIRCRAFT[flight.acType].seats;
    seats = nextSeats;
    pax = Math.max(1, Math.min(nextSeats, Math.round(flight.pax * ratio)));
    bags = Math.max(1, Math.round(flight.bags * ratio));
  }

  // yeni tipe göre turnaround planı (on-block sabit, adım aralıkları ölçekli)
  const retimed = retimeTurnaround(flight, acType);

  return {
    ...retimed,
    acType,
    registration,
    flightNo,
    seats,
    pax,
    bags,
  };
}

export type MatchReason = "flightNo" | "airline";

export interface LiveMatch {
  flight: Flight;
  aircraft: LiveAircraft;
  reason: MatchReason;
}

export const MATCH_REASON_LABEL: Record<MatchReason, string> = {
  flightNo: "uçuş numarası",
  airline: "havayolu kodu",
};

function matchScore(
  flight: Flight,
  aircraft: LiveAircraft,
): { score: number; reason: MatchReason } | null {
  const callsign = aircraft.callsign.toUpperCase();
  const flightDigits = flight.flightNo.replace(/\D/g, "");
  const callDigits = callsign.replace(/\D/g, "");
  const sameNumber =
    flightDigits.length >= 3 &&
    callDigits.length >= 3 &&
    (callDigits === flightDigits || callDigits.endsWith(flightDigits));
  const iata = airlineIata(callsign);

  if (sameNumber && iata === flight.airline.code) return { score: 1000, reason: "flightNo" };
  if (sameNumber) return { score: 700, reason: "flightNo" };
  if (iata && iata === flight.airline.code) {
    // aynı uçak hâlâ yaklaşıyorsa bağlantıyı koru; her yoklamada kimlik değişmesin
    const sticky = flight.liveHex === aircraft.hex ? 500 : 0;
    return { score: 300 + sticky + (140 - Math.min(140, aircraft.distKm)), reason: "airline" };
  }
  return null;
}

/**
 * Mock AODB'de henüz park etmemiş ("yaklaşıyor") uçuşlarla canlı uçakları eşleştirir.
 * Yalnızca uçuş numarası veya havayolu kodu tutan adaylar kabul edilir; keyfî eşleşme yapılmaz.
 */
export function matchLiveToFlights(flights: Flight[], aircraft: LiveAircraft[]): LiveMatch[] {
  const expected = flights.filter((f) => f.milestones[0].actual === null);
  if (expected.length === 0) return [];

  const inbound = aircraft
    .filter((a) => {
      if (a.onGround || a.distKm > 140) return false;
      // seyir irtifasındaki geçiş uçaklarını değil, alçalan / yaklaşan uçakları eşleştir
      if (a.vertFpm !== null && a.vertFpm <= -300) return true;
      return a.altFt !== null && a.altFt <= 12_000;
    })
    .sort((a, b) => a.distKm - b.distKm);
  if (inbound.length === 0) return [];

  const candidates = expected
    .flatMap((flight) =>
      inbound.flatMap((plane) => {
        const scored = matchScore(flight, plane);
        return scored ? [{ flight, plane, ...scored }] : [];
      }),
    )
    .sort((a, b) => b.score - a.score);

  const usedAircraft = new Set<string>();
  const usedFlights = new Set<string>();
  const matches: LiveMatch[] = [];
  for (const cand of candidates) {
    if (usedAircraft.has(cand.plane.hex) || usedFlights.has(cand.flight.id)) continue;
    usedAircraft.add(cand.plane.hex);
    usedFlights.add(cand.flight.id);
    matches.push({ flight: cand.flight, aircraft: cand.plane, reason: cand.reason });
  }
  return matches;
}

/** Mesafe ve yer hızından kaba varış tahmini (dakika) */
export function liveEtaMinutes(aircraft: LiveAircraft): number | null {
  if (!aircraft.gsKt || aircraft.gsKt < 60) return null;
  const kmPerMin = (aircraft.gsKt * 1.852) / 60;
  return Math.max(1, Math.round(aircraft.distKm / kmPerMin));
}

export function fmtAlt(ft: number | null): string {
  if (ft === null) return "—";
  return `${(Math.round(ft / 100) * 100).toLocaleString("tr-TR")} ft`;
}

export function fmtSpeed(kt: number | null): string {
  if (kt === null) return "—";
  return `${Math.round(kt)} kt`;
}

const COMPASS = ["K", "KD", "D", "GD", "G", "GB", "B", "KB"];

export function compass(bearing: number): string {
  const index = Math.round((((bearing % 360) + 360) % 360) / 45) % 8;
  return COMPASS[index];
}

export function fmtDistance(km: number): string {
  return km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`;
}

export function liveStatusText(feed: LiveFeed, now: number): string {
  switch (feed.status) {
    case "loading":
      return "ADS-B bağlanıyor";
    case "live": {
      const age = feed.fetchedAt ? Math.max(0, Math.round((now - feed.fetchedAt) / 1000)) : 0;
      return `${feed.provider ?? "ADS-B"} · ${age} sn önce`;
    }
    case "stale":
      return "ADS-B gecikti · son iyi veri";
    case "offline":
      return "ADS-B kapalı · mock veri";
  }
}
