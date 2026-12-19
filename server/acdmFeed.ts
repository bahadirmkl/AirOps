/**
 * AeroOps · A-CDM SSE köprüsü.
 *
 * Gerçek A-CDM verisi (TOBT/TSAT/CTOT) genelde havalimanı A-CDM platformu,
 * EUROCONTROL NM B2B veya MQTT/AMQP üzerinden gelir; tarayıcı bu hatlara
 * doğrudan bağlanamaz. Bu middleware:
 *
 * - `ACDM_FEED_MODE=upstream` + `ACDM_UPSTREAM_URL` varsa upstream SSE hattını
 *   okuyup `/api/acdm/stream` üzerinden tarayıcıya aktarır (token server-side).
 * - Aksi halde yerel A-CDM simülatörü çalıştırır. Bu simülatör operasyonel
 *   veri değildir; yalnızca feed → store → UI hattını doğrulamak içindir.
 *
 * Beklenen upstream olayı: `event: acdm` (veya `message`) + JSON `AidxEnvelope`.
 * Gerçek NM B2B/MQTT mesajları için ayrı bir adapter gerekir; bu köprü onun
 * tarayıcıya bakan SSE ucu olarak kullanılabilir.
 */

import type { Plugin } from "vite";
import { createMockAodb } from "../src/aodb/mockSource.ts";
import {
  AODB_SCHEMA_VERSION,
  type AcdmSlotStatus,
  type AcdmTargetSource,
  type AcdmTargets,
  type AidxEnvelope,
  type AodbSnapshot,
} from "../src/aodb/contract.ts";

export interface AcdmFeedOptions {
  mode?: "sim" | "upstream";
  upstreamUrl?: string;
  upstreamToken?: string;
  intervalMs?: number;
}

type Mode = "sim" | "upstream";
type UpstreamStatus = "connecting" | "live" | "offline";
type Timer = ReturnType<typeof setInterval>;
type ServerResponse = import("node:http").ServerResponse;

interface Client {
  id: number;
  res: ServerResponse;
  keys: Set<string> | null;
  heartbeat: Timer;
}

interface RecentEvent {
  id: string;
  data: string;
  flightKey: string | null;
}

const MIN = 60_000;
const MAX_RECENT = 200;
const HEARTBEAT_MS = 15_000;
const UPSTREAM_RETRY_MS = 15_000;

const iso = (ms: number) => new Date(ms).toISOString();

function flightKeyOf(envelope: AidxEnvelope): string | null {
  switch (envelope.type) {
    case "FlightSchedule":
      return envelope.payload.leg.flightKey;
    case "FlightStatus":
      return envelope.payload.flightKey;
    case "StandAssignment":
      return envelope.payload.assignment.flightKey;
    case "TurnaroundEvent":
      return envelope.payload.flightKey;
    case "AcdmTarget":
      return envelope.payload.flightKey;
  }
}

function writeEvent(res: ServerResponse, event: string, id: string | null, data: string) {
  if (res.writableEnded) return;
  if (id) res.write(`id: ${id}\n`);
  res.write(`event: ${event}\n`);
  res.write(`data: ${data}\n\n`);
}

function parseSseBlock(block: string): { event: string; data: string; id: string | null } | null {
  let event = "message";
  let id: string | null = null;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    else if (line.startsWith("id:")) id = line.slice(3).trim();
  }
  if (data.length === 0) return null;
  return { event, data: data.join("\n"), id };
}

function createAcdmFeed(options: AcdmFeedOptions, log: (message: string) => void) {
  const hasUpstream = Boolean(options.upstreamUrl);
  const mode: Mode = options.mode === "upstream" && hasUpstream ? "upstream" : "sim";
  const intervalMs = Math.min(60_000, Math.max(1_000, options.intervalMs ?? 5_000));
  const provider =
    mode === "upstream" && options.upstreamUrl
      ? (() => {
          try {
            return new URL(options.upstreamUrl).host;
          } catch {
            return "acdm-upstream";
          }
        })()
      : "aeroops-acdm-sim";

  let snapshot: AodbSnapshot = createMockAodb(Date.now());
  const clients = new Map<number, Client>();
  const recent: RecentEvent[] = [];
  let clientSeq = 0;
  let messageSeq = 0;
  let lastEventAt: string | null = null;
  let simTimer: Timer | null = null;
  let upstreamTimer: Timer | null = null;
  let upstreamAbort: AbortController | null = null;
  let upstreamStatus: UpstreamStatus = mode === "upstream" ? "connecting" : "live";

  const stats = {
    published: 0,
    upstreamReconnects: 0,
    ticks: 0,
    skippedTicks: 0,
  };

  const eventId = (prefix: string) =>
    `${prefix}-${Date.now().toString(36)}-${String(++messageSeq).padStart(4, "0")}`;

  const statusPayload = () =>
    JSON.stringify({
      mode: mode === "sim" ? "simulated" : "upstream",
      provider,
      status: upstreamStatus,
      clientCount: clients.size,
      lastEventAt,
    });

  const broadcastStatus = () => {
    const data = statusPayload();
    for (const client of clients.values()) writeEvent(client.res, "feed", null, data);
  };

  const publish = (envelope: AidxEnvelope) => {
    const data = JSON.stringify(envelope);
    const flightKey = flightKeyOf(envelope);
    recent.push({ id: envelope.messageId, data, flightKey });
    while (recent.length > MAX_RECENT) recent.shift();
    lastEventAt = envelope.occurredAt;
    stats.published += 1;
    for (const client of clients.values()) {
      if (client.keys && flightKey && !client.keys.has(flightKey)) continue;
      writeEvent(client.res, "acdm", envelope.messageId, data);
    }
  };

  /* ------------------------------------------------------------------ */
  /* yerel simülatör                                                     */
  /* ------------------------------------------------------------------ */

  const emitAcdmUpdate = () => {
    // Kalkışı tamamlanmış dönüşlere yeni TOBT/CTOT üretmeyiz; gerçek A-CDM de
    // off-block sonrası hedef yayınlamaz. Aksi halde panoda geçmiş uçuşun
    // hedefleri değişmeye devam ediyor gibi görünür.
    const candidates = snapshot.turnarounds.filter(
      (turnaround) =>
        turnaround.acdm &&
        (turnaround.milestones[turnaround.milestones.length - 1]?.actual ?? null) === null,
    );
    if (candidates.length === 0) return;
    const turnaround = candidates[Math.floor(Math.random() * candidates.length)];
    if (!turnaround.acdm) return;
    const current = turnaround.acdm;
    const now = Date.now();
    let tobt = Date.parse(current.tobt);
    let tsat = Date.parse(current.tsat);
    let ctot = current.ctot ? Date.parse(current.ctot) : null;
    let tobtUpdates = current.tobtUpdates;
    let tobtSource: AcdmTargetSource = current.tobtSource;
    let ctotSource: AcdmTargetSource | undefined = current.ctotSource;
    const roll = Math.random();

    if (roll < 0.5) {
      const delta = (1 + Math.floor(Math.random() * 5)) * MIN;
      tobt += delta;
      tsat = Math.max(tsat, tobt + 3 * MIN) + Math.floor(Math.random() * 3) * MIN;
      tobtUpdates += 1;
      tobtSource = Math.random() > 0.5 ? "AO" : "GH";
    } else if (roll < 0.7) {
      const delta = (1 + Math.floor(Math.random() * 4)) * MIN;
      tobt = Math.max(now - 5 * MIN, tobt - delta);
      tsat = Math.max(tobt + 3 * MIN, tsat - Math.floor(Math.random() * 3) * MIN);
      tobtUpdates += 1;
      tobtSource = "AO";
    } else if (roll < 0.88 && ctot !== null) {
      ctot += Math.round(Math.random() * 20 - 5) * MIN;
      ctotSource = "A-CDM";
    } else {
      tsat = Math.max(tobt + 3 * MIN, tsat + Math.round(Math.random() * 8 - 2) * MIN);
    }

    // Simülatör de gerçek bir A-CDM feed'i gibi sözleşme kurallarına uymalı:
    // TSAT, TOBT'den; CTOT da TSAT + taksi süresinden erken olamaz. TOBT/TSAT
    // kaydığında eski slot geçersiz kalıyorsa CTOT yeniden tahsis edilir.
    tsat = Math.max(tsat, tobt + 3 * MIN);
    if (ctot !== null) {
      const earliestCtot = tsat + current.taxiOutMin * MIN + 8 * MIN;
      if (ctot < earliestCtot) {
        ctot = earliestCtot;
        ctotSource = "A-CDM";
      }
    }

    const targetRisk = tsat + current.taxiOutMin * MIN;
    const slotStatus: AcdmSlotStatus =
      ctot === null
        ? "NOT_REGULATED"
        : now > ctot + 15 * MIN
          ? "MISSED"
          : targetRisk > ctot - 5 * MIN
            ? "AT_RISK"
            : "PENDING";
    const nextAcdm: AcdmTargets = {
      ...current,
      tobt: iso(tobt),
      tsat: iso(tsat),
      ...(ctot !== null ? { ctot: iso(ctot), ctotSource } : {}),
      ttot: iso(ctot ?? targetRisk),
      tobtSource,
      tobtUpdates,
      slotStatus,
      lastUpdated: iso(now),
    };

    const turnarounds = [...snapshot.turnarounds];
    const index = turnarounds.findIndex((item) => item.turnaroundId === turnaround.turnaroundId);
    if (index < 0) return;
    turnarounds[index] = { ...turnarounds[index], acdm: nextAcdm, lastUpdated: iso(now) };
    snapshot = { ...snapshot, turnarounds };

    publish({
      messageId: eventId("SIM-ACDM"),
      schemaVersion: AODB_SCHEMA_VERSION,
      type: "AcdmTarget",
      occurredAt: iso(now),
      airport: "IST",
      source: { system: "A-CDM", systemId: "aeroops-acdm-sim" },
      payload: {
        turnaroundId: turnaround.turnaroundId,
        flightKey: turnaround.flightKey,
        targets: nextAcdm,
      },
    });
  };

  const emitTurnaroundEvent = () => {
    const now = Date.now();
    const candidates = snapshot.turnarounds.flatMap((turnaround, index) => {
      const milestone = turnaround.milestones.find(
        (item) => !item.actual && Date.parse(item.planned) <= now,
      );
      return milestone ? [{ turnaround, index, milestone }] : [];
    });
    if (candidates.length === 0) return;
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    const actual = iso(Math.max(now, Date.parse(picked.milestone.planned)));
    const milestone = { ...picked.milestone, actual, source: "AODB" as const };
    const milestones = picked.turnaround.milestones.map((item) =>
      item.code === milestone.code ? milestone : item,
    );
    const turnarounds = [...snapshot.turnarounds];
    turnarounds[picked.index] = { ...picked.turnaround, milestones, lastUpdated: iso(now) };
    snapshot = { ...snapshot, turnarounds };

    publish({
      messageId: eventId("SIM-TURN"),
      schemaVersion: AODB_SCHEMA_VERSION,
      type: "TurnaroundEvent",
      occurredAt: iso(now),
      airport: "IST",
      source: { system: "AODB", systemId: "aeroops-aodb-sim" },
      payload: {
        turnaroundId: picked.turnaround.turnaroundId,
        flightKey: picked.turnaround.flightKey,
        milestone,
      },
    });
  };

  const tick = () => {
    if (clients.size === 0) return;
    stats.ticks += 1;
    const before = stats.published;
    if (Math.random() < 0.68) emitAcdmUpdate();
    else emitTurnaroundEvent();
    if (stats.published === before) stats.skippedTicks += 1;
  };

  const startSim = () => {
    if (mode !== "sim" || simTimer) return;
    simTimer = setInterval(tick, intervalMs);
  };

  const stopSim = () => {
    if (!simTimer) return;
    clearInterval(simTimer);
    simTimer = null;
  };

  /* ------------------------------------------------------------------ */
  /* upstream SSE                                                        */
  /* ------------------------------------------------------------------ */

  const handleUpstreamBlock = (block: string) => {
    const parsed = parseSseBlock(block);
    if (!parsed) return;
    if (parsed.event !== "acdm" && parsed.event !== "message") return;
    try {
      const envelope = {
        ...(JSON.parse(parsed.data) as AidxEnvelope),
        ...(parsed.id ? { messageId: parsed.id } : {}),
      } as AidxEnvelope;
      publish(envelope);
    } catch {
      log("upstream mesajı JSON olarak okunamadı");
    }
  };

  const connectUpstream = async () => {
    if (mode !== "upstream" || !options.upstreamUrl) return;
    upstreamStatus = "connecting";
    broadcastStatus();
    const controller = new AbortController();
    upstreamAbort = controller;
    try {
      const res = await fetch(options.upstreamUrl, {
        signal: controller.signal,
        headers: {
          accept: "text/event-stream",
          ...(options.upstreamToken ? { authorization: `Bearer ${options.upstreamToken}` } : {}),
        },
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      upstreamStatus = "live";
      broadcastStatus();
      log(`upstream bağlandı: ${provider}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // SSE blokları LF veya CRLF ile ayrılabilir; bazı upstream'ler CRLF kullanır.
        let match = /\r?\n\r?\n/.exec(buffer);
        while (match) {
          handleUpstreamBlock(buffer.slice(0, match.index));
          buffer = buffer.slice(match.index + match[0].length);
          match = /\r?\n\r?\n/.exec(buffer);
        }
      }
      throw new Error("upstream kapandı");
    } catch (err) {
      if (controller.signal.aborted) return;
      upstreamStatus = "offline";
      broadcastStatus();
      stats.upstreamReconnects += 1;
      log(
        `upstream hatası: ${err instanceof Error ? err.message : String(err)} · ${UPSTREAM_RETRY_MS / 1000}s sonra yeniden denenecek`,
      );
      upstreamTimer = setTimeout(() => {
        void connectUpstream();
      }, UPSTREAM_RETRY_MS);
    }
  };

  const startUpstream = () => {
    if (mode !== "upstream" || upstreamAbort) return;
    void connectUpstream();
  };

  const stopUpstream = () => {
    upstreamAbort?.abort();
    upstreamAbort = null;
    if (upstreamTimer) {
      clearTimeout(upstreamTimer);
      upstreamTimer = null;
    }
  };

  /* ------------------------------------------------------------------ */
  /* HTTP                                                                */
  /* ------------------------------------------------------------------ */

  const sendHello = (client: Client) => {
    writeEvent(
      client.res,
      "hello",
      null,
      JSON.stringify({
        mode: mode === "sim" ? "simulated" : "upstream",
        provider,
        schemaVersion: AODB_SCHEMA_VERSION,
        status: upstreamStatus,
        serverTime: iso(Date.now()),
      }),
    );
  };

  const replay = (client: Client, lastEventId: string | null) => {
    if (!lastEventId) return;
    const index = recent.findIndex((event) => event.id === lastEventId);
    if (index < 0) return;
    for (const event of recent.slice(index + 1)) {
      if (client.keys && event.flightKey && !client.keys.has(event.flightKey)) continue;
      writeEvent(client.res, "acdm", event.id, event.data);
    }
  };

  const stream = (url: URL, res: ServerResponse) => {
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("cache-control", "no-cache, no-transform");
    res.setHeader("connection", "keep-alive");
    res.setHeader("x-accel-buffering", "no");
    res.flushHeaders?.();
    res.write("retry: 2000\n\n");

    const rawKeys = url.searchParams.get("flightKeys") ?? "";
    const keys = rawKeys
      .split(",")
      .map((key) => key.trim())
      .filter(Boolean);
    const client: Client = {
      id: ++clientSeq,
      res,
      keys: keys.length > 0 ? new Set(keys) : null,
      heartbeat: setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, HEARTBEAT_MS),
    };
    clients.set(client.id, client);
    sendHello(client);
    replay(client, url.searchParams.get("lastEventId"));

    if (mode === "sim") startSim();
    else startUpstream();

    const close = () => {
      clearInterval(client.heartbeat);
      clients.delete(client.id);
      if (clients.size === 0 && mode === "sim") stopSim();
    };
    res.on("close", close);
    res.on("error", close);
  };

  const health = (res: ServerResponse) => {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(
      JSON.stringify({
        mode: mode === "sim" ? "simulated" : "upstream",
        provider,
        status: upstreamStatus,
        intervalMs,
        clients: clients.size,
        lastEventAt,
        recent: recent.length,
        activeTurnarounds: snapshot.turnarounds.filter(
          (turnaround) =>
            turnaround.acdm &&
            (turnaround.milestones[turnaround.milestones.length - 1]?.actual ?? null) === null,
        ).length,
        stats,
      }),
    );
  };

  const attach = (
    req: import("node:http").IncomingMessage,
    res: ServerResponse,
    next: (err?: unknown) => void,
  ) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/acdm/stream") {
      stream(url, res);
      return;
    }
    if (url.pathname === "/api/acdm/health") {
      health(res);
      return;
    }
    next();
  };

  const dispose = () => {
    stopSim();
    stopUpstream();
    for (const client of clients.values()) {
      clearInterval(client.heartbeat);
      client.res.end();
    }
    clients.clear();
  };

  return { attach, dispose, mode, provider };
}

export function acdmFeed(options: AcdmFeedOptions = {}): Plugin {
  return {
    name: "aeroops-acdm-feed",
    configureServer(server) {
      const feed = createAcdmFeed(options, (message) =>
        server.config.logger.warn(`[acdm] ${message}`),
      );
      server.middlewares.use(feed.attach);
      server.httpServer?.on("close", feed.dispose);
    },
    configurePreviewServer(server) {
      const feed = createAcdmFeed(options, (message) =>
        server.config.logger.warn(`[acdm] ${message}`),
      );
      server.middlewares.use(feed.attach);
      server.httpServer?.on("close", feed.dispose);
    },
  };
}
