import { describe, expect, it } from "vitest";
import type { AodbSnapshot } from "./contract";
import { createMockAodb } from "./mockSource";
import { MIN } from "./reference";
import { diffSnapshots, formatShadowReport } from "./shadow";

const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const base = () => createMockAodb(NOW);
const clone = (): AodbSnapshot => JSON.parse(JSON.stringify(base())) as AodbSnapshot;

const fieldFindings = (report: ReturnType<typeof diffSnapshots>, field: string) =>
  report.findings.filter((finding) => finding.field === field);

describe("diffSnapshots · aynı veri", () => {
  it("özdeş snapshot'ta fark üretmez", () => {
    const report = diffSnapshots(base(), clone());

    expect(report.hasDrift).toBe(false);
    expect(report.findings).toEqual([]);
    expect(report.summary).toEqual({ critical: 0, warning: 0, missing: 0, extra: 0, total: 0 });
    expect(report.reference.counts).toEqual({
      stands: 30,
      legs: 22,
      turnarounds: 22,
      assignments: 22,
    });
  });

  it("formatlanan rapor 'fark yok' der", () => {
    const text = formatShadowReport(diffSnapshots(base(), clone()));
    expect(text).toContain("Fark yok");
    expect(text).toContain("30 stand / 22 bacak");
  });
});

describe("diffSnapshots · alan farkları", () => {
  it("plan ve stand değişikliğini kritik olarak raporlar", () => {
    const candidate = clone();
    const leg = candidate.legs[0];
    leg.scheduled = new Date(NOW + 60 * MIN).toISOString();
    leg.standId = "R01";

    const report = diffSnapshots(base(), candidate);
    const fields = report.findings.map((finding) => finding.field);

    expect(report.hasDrift).toBe(true);
    expect(fields).toContain("scheduled");
    expect(fields).toContain("standId");
    expect(fieldFindings(report, "scheduled")[0].severity).toBe("critical");
    expect(fieldFindings(report, "scheduled")[0].key).toBe(leg.flightKey);
  });

  it("durum ve kimlik farklarını uyarı olarak raporlar", () => {
    const candidate = clone();
    candidate.legs[0].status = "DEPARTED";
    candidate.legs[0].aircraft.registration = "TC-JZZ";

    const report = diffSnapshots(base(), candidate);

    expect(fieldFindings(report, "status")[0].severity).toBe("warning");
    expect(fieldFindings(report, "aircraft.registration")[0].candidate).toBe("TC-JZZ");
  });

  it("A-CDM hedef farkını yakalar", () => {
    const candidate = clone();
    candidate.turnarounds[0].acdm!.tobt = new Date(NOW + 15 * MIN).toISOString();

    const report = diffSnapshots(base(), candidate);
    const tobt = fieldFindings(report, "acdm.tobt");

    expect(tobt).toHaveLength(1);
    expect(tobt[0].entity).toBe("turnaround");
    expect(tobt[0].severity).toBe("critical");
  });

  it("milestone gerçekleşme farkını yakalar", () => {
    const candidate = clone();
    const turnaround = candidate.turnarounds[0];
    turnaround.milestones[1] = {
      ...turnaround.milestones[1],
      actual: new Date(NOW - 5 * MIN).toISOString(),
    };

    const report = diffSnapshots(base(), candidate);

    expect(fieldFindings(report, "milestone.DEBOARDING.actual")).toHaveLength(1);
  });

  it("kritik bulgular uyarılardan önce sıralanır", () => {
    const candidate = clone();
    candidate.legs[0].status = "DEPARTED";
    candidate.legs[1].scheduled = new Date(NOW + 5 * MIN).toISOString();

    const severities = diffSnapshots(base(), candidate).findings.map((finding) => finding.severity);
    const firstWarning = severities.indexOf("warning");

    expect(firstWarning).toBeGreaterThan(0);
    expect(severities.slice(firstWarning).every((severity) => severity === "warning")).toBe(true);
  });
});

describe("diffSnapshots · kayıt farkları", () => {
  it("eksik ve fazla bacağı sayar", () => {
    const candidate = clone();
    const removed = candidate.legs[0];
    const removedKey = removed.flightKey;

    candidate.legs = candidate.legs.filter((leg) => leg.flightKey !== removedKey);
    candidate.turnarounds = candidate.turnarounds.filter((t) => t.flightKey !== removedKey);
    candidate.assignments = candidate.assignments.filter((a) => a.flightKey !== removedKey);
    candidate.legs.push({
      ...removed,
      legId: "F-EXTRA",
      flightKey: `${removedKey}-EXTRA`,
      designator: { ...removed.designator, number: "9999" },
    });

    const report = diffSnapshots(base(), candidate);

    // eksik uçuş üç kanonik varlık olarak sayılır: bacak + turnaround + atama
    expect(report.summary.missing).toBe(3);
    expect(report.summary.extra).toBe(1);
    expect(report.findings.some((f) => f.key === removedKey && f.candidate === "—")).toBe(true);
    expect(
      report.findings.some((f) => f.key === `${removedKey}-EXTRA` && f.candidate === "var"),
    ).toBe(true);
  });

  it("formatlanan rapor bulguları listeler ve kısaltır", () => {
    const candidate = clone();
    for (const leg of candidate.legs) leg.status = "DEPARTED";

    const report = diffSnapshots(base(), candidate);
    const text = formatShadowReport(report, 5);

    expect(report.summary.warning).toBe(22);
    expect(text).toContain("22 uyarı");
    expect(text).toContain("… 17 bulgu daha");
  });
});
