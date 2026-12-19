/**
 * AeroOps · canlı ADS-B köprüsü.
 *
 * Tarayıcı, açık ADS-B servislerine doğrudan CORS nedeniyle erişemez. Bu middleware
 * (Vite dev + preview sunucusu) `/api/adsb` ucunu açar, upstream yanıtı tek bir şemaya
 * normalize eder, 30 saniye önbelleğe alır ve bir sağlayıcı düşerse diğerine geçer.
 *
 * Şema:
 *   { provider, fetchedAt, count, aircraft: [
 *       { hex, callsign, reg, type, lat, lon, altFt, onGround, gsKt, track, vertFpm, seenSec }
 *   ] }
 */

import type { Plugin } from "vite";

interface NormalizedAircraft {
  hex: string;
  callsign: string;
  reg: string | null;
  type: string | null;
  lat: number;
  lon: number;
  altFt: number | null;
  onGround: boolean;
  gsKt: number | null;
  track: number | null;
  vertFpm: number | null;
  seenSec: number | null;
}

interface Snapshot {
  at: number;
  provider: string;
  body: string;
}

/** Aynı upstream isteğini paylaşan önbellek */
const CACHE_MS = 30_000;
const STALE_MS = 5 * 60_000;
const UPSTREAM_TIMEOUT_MS = 9_000;

type Raw = Record<string, unknown>;

const PROVIDERS: {
  name: string;
  url: (lat: number, lon: number, nm: number) => string;
  list: (raw: Raw) => unknown;
}[] = [
  {
    name: "adsb.fi",
    url: (lat, lon, nm) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${nm}`,
    list: (raw) => raw.aircraft,
  },
  {
    name: "adsb.lol",
    url: (lat, lon, nm) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${nm}`,
    list: (raw) => raw.ac,
  },
];

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function normalizeOne(entry: unknown): NormalizedAircraft | null {
  if (!entry || typeof entry !== "object") return null;
  const a = entry as Raw;
  const lat = num(a.lat);
  const lon = num(a.lon);
  if (lat === null || lon === null) return null;

  const hex = typeof a.hex === "string" ? a.hex.toLowerCase() : null;
  if (!hex) return null;

  const altRaw = a.alt_baro;
  const onGround = altRaw === "ground" || a.ground === true;
  const altFt = num(altRaw) ?? num(a.alt_geom);
  const callsign =
    typeof a.flight === "string"
      ? a.flight.trim()
      : typeof a.call === "string"
        ? a.call.trim()
        : "";
  const reg = typeof a.r === "string" && a.r ? a.r : null;
  const type = typeof a.t === "string" && a.t ? a.t : null;
  const seen = num(a.seen_pos) ?? num(a.seen);

  return {
    hex,
    callsign,
    reg,
    type,
    lat,
    lon,
    altFt,
    onGround,
    gsKt: num(a.gs),
    track: num(a.track) ?? num(a.true_heading) ?? num(a.nav_heading),
    vertFpm: num(a.baro_rate) ?? num(a.geom_rate),
    seenSec: seen === null ? null : Math.round(seen),
  };
}

async function fetchProvider(
  provider: (typeof PROVIDERS)[number],
  lat: number,
  lon: number,
  nm: number,
): Promise<Snapshot> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(provider.url(lat, lon, nm), {
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "user-agent": "AeroOps-IST/0.1 (local airport dashboard prototype)",
      },
    });
    if (!res.ok) throw new Error(`${provider.name}: HTTP ${res.status}`);
    const raw = (await res.json()) as Raw;
    const list = provider.list(raw);
    if (!Array.isArray(list)) throw new Error(`${provider.name}: beklenmeyen yanıt`);

    const aircraft: NormalizedAircraft[] = [];
    for (const entry of list) {
      const item = normalizeOne(entry);
      if (item) aircraft.push(item);
    }

    const at = Date.now();
    return {
      at,
      provider: provider.name,
      body: JSON.stringify({
        provider: provider.name,
        fetchedAt: at,
        count: aircraft.length,
        aircraft,
      }),
    };
  } finally {
    clearTimeout(timer);
  }
}

function createHandler(log: (msg: string) => void) {
  const caches = new Map<string, Snapshot>();
  const inflights = new Map<string, Promise<Snapshot>>();

  const load = async (lat: number, lon: number, nm: number): Promise<Snapshot> => {
    const errors: string[] = [];
    for (const provider of PROVIDERS) {
      try {
        return await fetchProvider(provider, lat, lon, nm);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    throw new Error(errors.join(" · ") || "ADS-B kaynağına ulaşılamadı");
  };

  return async (url: URL, res: import("node:http").ServerResponse) => {
    const lat = Number(url.searchParams.get("lat"));
    const lon = Number(url.searchParams.get("lon"));
    const nmParam = Number(url.searchParams.get("nm"));

    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    ) {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "lat/lon gerekli (örn. 41.2753 / 28.7519)" }));
      return;
    }
    const nm = Number.isFinite(nmParam) ? Math.min(250, Math.max(10, Math.round(nmParam))) : 150;

    const key = `${lat.toFixed(3)},${lon.toFixed(3)},${nm}`;
    const now = Date.now();
    let snapshot = caches.get(key) ?? null;
    let stale = false;

    if (!snapshot || now - snapshot.at > CACHE_MS) {
      try {
        let pending = inflights.get(key);
        if (!pending) {
          pending = load(lat, lon, nm).finally(() => {
            inflights.delete(key);
          });
          inflights.set(key, pending);
        }
        snapshot = await pending;
        caches.set(key, snapshot);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const cached = caches.get(key);
        if (cached && now - cached.at < STALE_MS) {
          snapshot = cached;
          stale = true;
          log(
            `ADS-B kaynağı yanıt vermedi, ${Math.round((now - cached.at) / 1000)} sn önceki veri sunuluyor (${message})`,
          );
        } else {
          res.statusCode = 502;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ error: message }));
          return;
        }
      }
    }

    if (!snapshot) return;
    res.statusCode = 200;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-adsb-provider", snapshot.provider);
    res.setHeader("x-adsb-age-ms", String(Date.now() - snapshot.at));
    if (stale) res.setHeader("x-adsb-stale", "1");
    res.end(snapshot.body);
  };
}

function attach(handler: ReturnType<typeof createHandler>) {
  return (
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
    next: (err?: unknown) => void,
  ) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/api/adsb") {
      next();
      return;
    }
    handler(url, res).catch((err) => {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : "bilinmeyen hata" }));
    });
  };
}

export function adsbProxy(): Plugin {
  return {
    name: "aeroops-adsb-proxy",
    configureServer(server) {
      const handler = createHandler((msg) => server.config.logger.warn(`[adsb] ${msg}`));
      server.middlewares.use(attach(handler));
    },
    configurePreviewServer(server) {
      const handler = createHandler((msg) => server.config.logger.warn(`[adsb] ${msg}`));
      server.middlewares.use(attach(handler));
    },
  };
}
