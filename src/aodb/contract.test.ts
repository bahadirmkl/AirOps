import { describe, expect, it } from "vitest";
import { AODB_SCHEMA_VERSION, type AidxEnvelope } from "./contract";
import { createMockAodb } from "./mockSource";
import { ACDM_MILESTONES, MILESTONE_DEFS } from "./reference";

const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const ISO = new Date(NOW).toISOString();
const snapshot = createMockAodb(NOW);

const base = {
  messageId: "MSG-TEST-0001",
  schemaVersion: AODB_SCHEMA_VERSION,
  occurredAt: ISO,
  airport: "IST",
  source: { system: "MOCK", systemId: "aeroops-test" },
} as const;

/** Zarfı tipine göre daraltır; payload alanlarına erişim derleniyorsa daraltma çalışıyor. */
function summarize(envelope: AidxEnvelope): string {
  switch (envelope.type) {
    case "FlightSchedule":
      return `leg:${envelope.payload.leg.legId}`;
    case "FlightStatus":
      return `status:${envelope.payload.status}`;
    case "StandAssignment":
      return `assignment:${envelope.payload.assignment.standId}`;
    case "TurnaroundEvent":
      return `milestone:${envelope.payload.milestone.code}`;
    case "AcdmTarget":
      return `acdm:${envelope.payload.targets.tobt}`;
  }
}

describe("AidxEnvelope · tip daraltması", () => {
  it("type alanı payload'ı daraltır", () => {
    const envelope: AidxEnvelope = {
      ...base,
      type: "FlightStatus",
      payload: { flightKey: "IST-20261027-TK1985", status: "BOARDING" },
    };
    expect(summarize(envelope)).toBe("status:BOARDING");
  });

  it("her mesaj tipi kendi payload'ını taşır", () => {
    const leg = snapshot.legs[0];
    const turnaround = snapshot.turnarounds[0];
    const assignment = snapshot.assignments[0];

    expect(summarize({ ...base, type: "FlightSchedule", payload: { leg } })).toBe(
      `leg:${leg.legId}`,
    );
    expect(summarize({ ...base, type: "StandAssignment", payload: { assignment } })).toBe(
      `assignment:${assignment.standId}`,
    );
    expect(
      summarize({
        ...base,
        type: "TurnaroundEvent",
        payload: {
          turnaroundId: turnaround.turnaroundId,
          flightKey: turnaround.flightKey,
          milestone: turnaround.milestones[0],
        },
      }),
    ).toBe(`milestone:${turnaround.milestones[0].code}`);
    expect(
      summarize({
        ...base,
        type: "AcdmTarget",
        payload: {
          turnaroundId: turnaround.turnaroundId,
          flightKey: turnaround.flightKey,
          targets: turnaround.acdm!,
        },
      }),
    ).toBe(`acdm:${turnaround.acdm!.tobt}`);
  });

  it("uyumsuz payload derlenmez", () => {
    const mismatched: AidxEnvelope = {
      ...base,
      type: "FlightStatus",
      // @ts-expect-error FlightStatus zarfı yalnızca FlightStatusPayload taşıyabilir
      payload: { leg: snapshot.legs[0] },
    };
    expect(mismatched.type).toBe("FlightStatus");
  });
});

describe("mock AIDX mesaj kuyruğu", () => {
  it("beklenen sayıda ve tipte mesaj üretir", () => {
    const counts = snapshot.messages.reduce<Record<string, number>>((acc, message) => {
      acc[message.type] = (acc[message.type] ?? 0) + 1;
      return acc;
    }, {});

    expect(snapshot.messages).toHaveLength(264);
    expect(counts).toEqual({
      FlightSchedule: 22,
      FlightStatus: 22,
      StandAssignment: 22,
      TurnaroundEvent: 176,
      AcdmTarget: 22,
    });
  });

  it("messageId'leri tekildir", () => {
    const ids = snapshot.messages.map((message) => message.messageId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("her zarf sözleşme alanlarını doldurur", () => {
    for (const message of snapshot.messages) {
      expect(message.schemaVersion).toBe(AODB_SCHEMA_VERSION);
      expect(message.airport).toBe("IST");
      expect(message.source.system).toBe("MOCK");
      expect(Number.isFinite(Date.parse(message.occurredAt))).toBe(true);
      expect(message.messageId).toMatch(/^MSG-\d{5}$/);
    }
  });
});

describe("referans tabloları", () => {
  it("turnaround 8 adım, A-CDM 16 milestone", () => {
    expect(MILESTONE_DEFS).toHaveLength(8);
    expect(ACDM_MILESTONES).toHaveLength(16);
    expect(new Set(ACDM_MILESTONES.map((m) => m.number)).size).toBe(16);
    expect(new Set(ACDM_MILESTONES.map((m) => m.code)).size).toBe(16);
  });

  it("A-CDM adımlarının kanonik kodlara eşlemesi geçerli", () => {
    const codes = new Set(MILESTONE_DEFS.map((def) => def.code));
    for (const milestone of ACDM_MILESTONES) {
      for (const mapped of milestone.mapsTo) {
        expect(codes.has(mapped)).toBe(true);
      }
    }
  });
});
