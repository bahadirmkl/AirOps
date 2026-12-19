import { describe, expect, it } from "vitest";
import { AODB_SCHEMA_VERSION, type AidxEnvelope } from "./contract";
import { createMockAodb } from "./mockSource";
import { projectAodb } from "./projection";
import { AodbStore, type LiveObservation } from "./store";

const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const ISO = new Date(NOW).toISOString();

const newStore = () => new AodbStore(createMockAodb(NOW));
const legOf = (store: AodbStore, legId: string) =>
  store.getSnapshot().legs.find((leg) => leg.legId === legId)!;
const flightOf = (store: AodbStore, legId: string) =>
  projectAodb(store.getSnapshot()).flights.find((flight) => flight.id === legId)!;

describe("AodbStore · canlı gözlem (FlightLeg.live)", () => {
  it("gözlemi kanonik bacağa yazar ve projeksiyona taşır", () => {
    const store = newStore();
    const leg = store.getSnapshot().legs[0];
    expect(flightOf(store, leg.legId).liveHex).toBeUndefined();

    const written = store.recordLiveObservation(leg.legId, {
      icao24: "4b1814",
      typeCode: "B77L",
      registration: "TC-JJB",
      callsign: "THY1985",
      matchedBy: "flightNo",
      lastSeen: ISO,
    });

    expect(written).toBe(true);
    expect(legOf(store, leg.legId).live).toEqual({
      icao24: "4b1814",
      typeCode: "B77L",
      registration: "TC-JJB",
      callsign: "THY1985",
      matchedBy: "flightNo",
      lastSeen: ISO,
    });

    const flight = flightOf(store, leg.legId);
    expect(flight.liveHex).toBe("4b1814");
    expect(flight.liveType).toBe("B77L");
    expect(store.getStats().liveObservations).toBe(1);
  });

  it("AODB'nin sahip olduğu alanları değiştirmez", () => {
    const store = newStore();
    const before = store.getSnapshot().legs[0];

    store.recordLiveObservation(before.legId, {
      icao24: "4b1814",
      typeCode: "B77L",
      registration: "TC-JJB",
      callsign: "THY9999",
      matchedBy: "airline",
    });

    const after = legOf(store, before.legId);
    expect(after.designator).toEqual(before.designator);
    expect(after.aircraft).toEqual(before.aircraft);
    expect(after.scheduled).toBe(before.scheduled);
    expect(after.standId).toBe(before.standId);
    expect(after.status).toBe(before.status);
    // projeksiyondaki görünen kimlik de kanonik AODB kaydından gelir
    const flight = flightOf(store, before.legId);
    expect(flight.flightNo).toBe(`${before.designator.carrier} ${before.designator.number}`);
    expect(flight.registration).toBe(before.aircraft.registration);
  });

  it("aynı gözlemi tekrarlamak snapshot'ı değiştirmez ve bildirim üretmez", () => {
    const store = newStore();
    const legId = store.getSnapshot().legs[0].legId;
    const observation: LiveObservation = {
      icao24: "4b1814",
      typeCode: "A21N",
      matchedBy: "flightNo",
    };
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });

    expect(store.recordLiveObservation(legId, observation)).toBe(true);
    const snapshot = store.getSnapshot();
    expect(store.recordLiveObservation(legId, observation)).toBe(false);

    expect(notified).toBe(1);
    expect(store.getSnapshot()).toBe(snapshot);
    expect(store.getStats().liveObservations).toBe(1);
  });

  it("eşleşen uçak değişince gözlemi günceller", () => {
    const store = newStore();
    const legId = store.getSnapshot().legs[0].legId;

    store.recordLiveObservation(legId, { icao24: "aaa111", typeCode: "A20N" });
    const changed = store.recordLiveObservation(legId, {
      icao24: "bbb222",
      typeCode: "B77L",
      matchedBy: "airline",
    });

    expect(changed).toBe(true);
    expect(legOf(store, legId).live).toMatchObject({
      icao24: "bbb222",
      typeCode: "B77L",
      matchedBy: "airline",
    });
    expect(store.getStats().liveObservations).toBe(2);
  });

  it("bilinmeyen bacak için yazmaz", () => {
    const store = newStore();
    const snapshot = store.getSnapshot();
    expect(store.recordLiveObservation("F-YOK", { icao24: "4b1814" })).toBe(false);
    expect(store.getSnapshot()).toBe(snapshot);
    expect(store.getStats().liveObservations).toBe(0);
  });

  it("lastSeen verilmezse yazma anını kullanır", () => {
    const store = newStore();
    const legId = store.getSnapshot().legs[0].legId;
    store.recordLiveObservation(legId, { icao24: "4b1814" });

    const lastSeen = legOf(store, legId).live?.lastSeen;
    expect(lastSeen).toBeDefined();
    expect(Number.isFinite(Date.parse(lastSeen!))).toBe(true);
  });
});

describe("AodbStore · kalıcı durum", () => {
  const statusEvent = (messageId: string, occurredAt: string, flightKey: string): AidxEnvelope => ({
    messageId,
    schemaVersion: AODB_SCHEMA_VERSION,
    type: "FlightStatus",
    occurredAt,
    airport: "IST",
    source: { system: "AODB", systemId: "test" },
    payload: { flightKey, status: "BOARDING" },
  });

  it("exportState/restoreState snapshot ve idempotency defterini taşır", () => {
    const source = newStore();
    const flightKey = source.getSnapshot().legs[0].flightKey;
    const event = statusEvent("T-1", ISO, flightKey);
    expect(source.apply(event).status).toBe("applied");

    const target = newStore();
    expect(target.restoreState(source.exportState())).toBe(true);
    expect(target.getSnapshot()).toEqual(source.getSnapshot());
    expect(target.apply(event).status).toBe("duplicate");
  });

  it("geri yüklenen sürüm eski occurredAt'i stale sayar", () => {
    const source = newStore();
    const flightKey = source.getSnapshot().legs[0].flightKey;
    source.apply(statusEvent("T-late", new Date(NOW + 60_000).toISOString(), flightKey));

    const target = newStore();
    target.restoreState(source.exportState());

    expect(
      target.apply(statusEvent("T-early", new Date(NOW - 60_000).toISOString(), flightKey)).status,
    ).toBe("stale");
  });

  it("geçersiz snapshot reddedilir ve store değişmez", () => {
    const store = newStore();
    const before = store.getSnapshot();

    expect(store.restoreState({ snapshot: {} as never, seen: [], versions: [] })).toBe(false);
    expect(store.getSnapshot()).toBe(before);
  });

  it("geri yükleme abonelere bir kez haber verir", () => {
    const store = newStore();
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });

    store.restoreState(newStore().exportState());
    expect(notified).toBe(1);
  });
});
