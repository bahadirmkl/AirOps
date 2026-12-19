import { describe, expect, it } from "vitest";
import { createMockAodb } from "./mockSource";
import { projectAodb } from "./projection";
import { MILESTONE_DEFS, MIN, STANDS } from "./reference";

const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const snapshot = createMockAodb(NOW);
const view = projectAodb(snapshot);

const legFor = (legId: string) => snapshot.legs.find((leg) => leg.legId === legId)!;
const turnaroundFor = (flightKey: string) =>
  snapshot.turnarounds.find((turnaround) => turnaround.flightKey === flightKey)!;

describe("projectAodb · snapshot sayaçları", () => {
  it("mock seed'in sabit sayaçlarını korur", () => {
    expect(snapshot.stands).toHaveLength(30);
    expect(snapshot.legs).toHaveLength(22);
    expect(snapshot.turnarounds).toHaveLength(22);
    expect(snapshot.assignments).toHaveLength(22);
    expect(snapshot.messages).toHaveLength(264);
  });

  it("her turnaround için tek uçuş üretir", () => {
    expect(view.flights).toHaveLength(snapshot.turnarounds.length);
    expect(new Set(view.flights.map((flight) => flight.id)).size).toBe(view.flights.length);
  });

  it("stand master'ını referans yerleşimle aynı sırada projekte eder", () => {
    expect(view.stands.map((stand) => stand.id)).toEqual(STANDS.map((stand) => stand.id));
  });

  it("turnaround'ı olmayan bacağı projekte etmez", () => {
    const without = projectAodb({ ...snapshot, turnarounds: [] });
    expect(without.flights).toHaveLength(0);
    expect(without.stands).toHaveLength(30);
    // stand → uçuş bağı atama tablosundan kurulur; bacağı projekte edilmeyen
    // atama bir uçuşa çözülemez ve sahne tarafında boş kalır.
    expect(without.stands.filter((stand) => stand.flightId !== null)).toHaveLength(22);
    expect(
      without.stands.every(
        (stand) => stand.flightId === null || !without.flights.some((f) => f.id === stand.flightId),
      ),
    ).toBe(true);
  });
});

describe("projectAodb · zaman eşlemesi", () => {
  it("milestone plan/gerçekleşme zamanlarını epoch ms'e çevirir", () => {
    for (const flight of view.flights) {
      const turnaround = turnaroundFor(legFor(flight.id).flightKey);
      expect(flight.milestones.map((m) => m.key)).toEqual(MILESTONE_DEFS.map((def) => def.key));
      expect(flight.milestones.map((m) => m.planned)).toEqual(
        turnaround.milestones.map((m) => Date.parse(m.planned)),
      );
      expect(flight.milestones.map((m) => m.actual)).toEqual(
        turnaround.milestones.map((m) => (m.actual ? Date.parse(m.actual) : null)),
      );
    }
  });

  it("sta/etd'yi bacak yönüne göre türetir", () => {
    for (const flight of view.flights) {
      const leg = legFor(flight.id);
      const onBlock = flight.milestones[0].planned;
      const last = flight.milestones[flight.milestones.length - 1].planned;
      expect(flight.sta).toBe(onBlock + (leg.direction === "ARRIVAL" ? -2 * MIN : 0));
      expect(flight.etd).toBe(last);
    }
  });

  it("A-CDM hedeflerini epoch ms'e çevirir, CTOT yoksa null bırakır", () => {
    for (const flight of view.flights) {
      const turnaround = turnaroundFor(legFor(flight.id).flightKey);
      if (!turnaround.acdm) {
        expect(flight.acdm).toBeNull();
        continue;
      }
      expect(flight.acdm).not.toBeNull();
      expect(flight.acdm!.tobt).toBe(Date.parse(turnaround.acdm.tobt));
      expect(flight.acdm!.tsat).toBe(Date.parse(turnaround.acdm.tsat));
      expect(flight.acdm!.ttot).toBe(Date.parse(turnaround.acdm.ttot));
      expect(flight.acdm!.ctot).toBe(
        turnaround.acdm.ctot ? Date.parse(turnaround.acdm.ctot) : null,
      );
      expect(flight.acdm!.slotStatus).toBe(turnaround.acdm.slotStatus);
      expect(flight.acdm!.taxiOutMin).toBe(turnaround.acdm.taxiOutMin);
    }
    // seed'de hem slotlu hem slotsuz turnaround bulunur
    expect(view.flights.some((flight) => flight.acdm?.ctot === null)).toBe(true);
    expect(view.flights.some((flight) => flight.acdm?.ctot !== null)).toBe(true);
  });
});

describe("projectAodb · stand eşlemesi", () => {
  it("koordinat, kapı ve uçuş atamasını taşır", () => {
    for (const stand of view.stands) {
      const master = snapshot.stands.find((item) => item.standId === stand.id)!;
      expect(stand.x).toBe(master.position.x);
      expect(stand.z).toBe(master.position.z);
      expect(stand.heading).toBeCloseTo((master.position.headingDeg * Math.PI) / 180, 12);
      expect(stand.gate).toBe(master.gate);
      expect(stand.wide).toBe(master.wideBody);
      expect(stand.remote).toBe(master.remote);

      if (stand.flightId === null) continue;
      const flight = view.flights.find((item) => item.id === stand.flightId)!;
      const assignment = snapshot.assignments.find(
        (item) => item.flightKey === legFor(flight.id).flightKey,
      )!;
      expect(assignment.standId).toBe(stand.id);
      expect(flight.gate).toBe(assignment.gate);
      expect(flight.standId).toBe(stand.id);
    }

    expect(view.stands.filter((stand) => stand.flightId !== null)).toHaveLength(22);
  });
});
