/**
 * AeroOps · shadow mode.
 *
 * Gerçek AODB'ye geçerken iki snapshot'ı (referans = mock/mevcut sistem, aday =
 * yeni kaynak) alan bazında karşılaştırır ve okunabilir bir fark raporu üretir.
 * Amaç hiçbir yazma yapmadan, gerçek kaynağın sözleşmeyle nerede ayrıştığını
 * görmek: uçuş planı, stand ataması, durum ve A-CDM hedefleri.
 *
 * Rapor yalnızca teşhis içindir; kanonik store'a yazılmaz.
 */

import type { AcdmTargets, AodbSnapshot, FlightLeg, TurnaroundRecord } from "./contract";

export type ShadowEntity = "leg" | "turnaround" | "stand" | "assignment";
export type ShadowSeverity = "critical" | "warning";

export interface ShadowCounts {
  stands: number;
  legs: number;
  turnarounds: number;
  assignments: number;
}

export interface ShadowFinding {
  entity: ShadowEntity;
  key: string;
  field: string;
  reference: string;
  candidate: string;
  severity: ShadowSeverity;
}

export interface ShadowReport {
  generatedAt: string;
  reference: { airport: string; generatedAt: string; counts: ShadowCounts };
  candidate: { airport: string; generatedAt: string; counts: ShadowCounts };
  findings: ShadowFinding[];
  summary: {
    critical: number;
    warning: number;
    /** Referansta olup adayda olmayan kayıt/alan */
    missing: number;
    /** Adayda olup referansta olmayan kayıt */
    extra: number;
    total: number;
  };
  hasDrift: boolean;
}

const MISSING = "—";

function render(value: unknown): string {
  if (value === null || value === undefined || value === "") return MISSING;
  return String(value);
}

function countsOf(snapshot: AodbSnapshot): ShadowCounts {
  return {
    stands: snapshot.stands.length,
    legs: snapshot.legs.length,
    turnarounds: snapshot.turnarounds.length,
    assignments: snapshot.assignments.length,
  };
}

function byKey<T>(items: T[], key: (item: T) => string): Map<string, T> {
  return new Map(items.map((item) => [key(item), item]));
}

/** A-CDM hedef alanları: slot/zaman farkları operasyonel olarak kritik. */
function compareAcdm(
  findings: ShadowFinding[],
  key: string,
  reference: AcdmTargets | undefined,
  candidate: AcdmTargets | undefined,
): void {
  const fields: (keyof AcdmTargets)[] = [
    "tobt",
    "tsat",
    "ctot",
    "ttot",
    "slotStatus",
    "tobtUpdates",
  ];
  if (!reference && !candidate) return;
  if (!reference || !candidate) {
    findings.push({
      entity: "turnaround",
      key,
      field: "acdm",
      reference: reference ? "var" : MISSING,
      candidate: candidate ? "var" : MISSING,
      severity: "critical",
    });
    return;
  }
  for (const field of fields) {
    if (render(reference[field]) === render(candidate[field])) continue;
    findings.push({
      entity: "turnaround",
      key,
      field: `acdm.${field}`,
      reference: render(reference[field]),
      candidate: render(candidate[field]),
      severity: field === "tobtUpdates" ? "warning" : "critical",
    });
  }
}

function compareLeg(
  findings: ShadowFinding[],
  key: string,
  reference: FlightLeg,
  candidate: FlightLeg,
) {
  const fields: { field: string; severity: ShadowSeverity; value: (leg: FlightLeg) => unknown }[] =
    [
      { field: "scheduled", severity: "critical", value: (leg) => leg.scheduled },
      { field: "status", severity: "warning", value: (leg) => leg.status },
      { field: "standId", severity: "critical", value: (leg) => leg.standId },
      { field: "gate", severity: "warning", value: (leg) => leg.gate },
      { field: "direction", severity: "warning", value: (leg) => leg.direction },
      { field: "aircraft.typeCode", severity: "warning", value: (leg) => leg.aircraft.typeCode },
      {
        field: "aircraft.registration",
        severity: "warning",
        value: (leg) => leg.aircraft.registration,
      },
      { field: "pax", severity: "warning", value: (leg) => leg.pax },
    ];

  for (const { field, severity, value } of fields) {
    const before = render(value(reference));
    const after = render(value(candidate));
    if (before === after) continue;
    findings.push({ entity: "leg", key, field, reference: before, candidate: after, severity });
  }
}

function compareTurnaround(
  findings: ShadowFinding[],
  key: string,
  reference: TurnaroundRecord,
  candidate: TurnaroundRecord,
): void {
  if (reference.standId !== candidate.standId) {
    findings.push({
      entity: "turnaround",
      key,
      field: "standId",
      reference: render(reference.standId),
      candidate: render(candidate.standId),
      severity: "critical",
    });
  }

  const candidateMilestones = byKey(candidate.milestones, (milestone) => milestone.code);
  for (const milestone of reference.milestones) {
    const other = candidateMilestones.get(milestone.code);
    if (!other) {
      findings.push({
        entity: "turnaround",
        key,
        field: `milestone.${milestone.code}`,
        reference: milestone.planned,
        candidate: MISSING,
        severity: "critical",
      });
      continue;
    }
    if (milestone.planned !== other.planned) {
      findings.push({
        entity: "turnaround",
        key,
        field: `milestone.${milestone.code}.planned`,
        reference: milestone.planned,
        candidate: other.planned,
        severity: "critical",
      });
    }
    const before = render(milestone.actual);
    const after = render(other.actual);
    if (before !== after) {
      findings.push({
        entity: "turnaround",
        key,
        field: `milestone.${milestone.code}.actual`,
        reference: before,
        candidate: after,
        severity: other.actual ? "warning" : "critical",
      });
    }
  }

  compareAcdm(findings, key, reference.acdm, candidate.acdm);
}

/**
 * İki snapshot'ı karşılaştırır. Anahtarlar kanonik kimliklerdir: bacaklar
 * `flightKey`, turnaround'lar `turnaroundId`, standlar `standId`, atamalar
 * `flightKey`. Sıralama farkı bulgu üretmez; bulgular kritik → uyarı sırasıyla
 * döner.
 */
export function diffSnapshots(reference: AodbSnapshot, candidate: AodbSnapshot): ShadowReport {
  const findings: ShadowFinding[] = [];
  let missing = 0;
  let extra = 0;

  const referenceLegs = byKey(reference.legs, (leg) => leg.flightKey);
  const candidateLegs = byKey(candidate.legs, (leg) => leg.flightKey);
  for (const [key, leg] of referenceLegs) {
    const other = candidateLegs.get(key);
    if (!other) {
      missing += 1;
      findings.push({
        entity: "leg",
        key,
        field: "varlık",
        reference: "var",
        candidate: MISSING,
        severity: "critical",
      });
      continue;
    }
    compareLeg(findings, key, leg, other);
  }
  for (const key of candidateLegs.keys()) {
    if (referenceLegs.has(key)) continue;
    extra += 1;
    findings.push({
      entity: "leg",
      key,
      field: "varlık",
      reference: MISSING,
      candidate: "var",
      severity: "critical",
    });
  }

  const referenceTurnarounds = byKey(
    reference.turnarounds,
    (turnaround) => turnaround.turnaroundId,
  );
  const candidateTurnarounds = byKey(
    candidate.turnarounds,
    (turnaround) => turnaround.turnaroundId,
  );
  for (const [key, turnaround] of referenceTurnarounds) {
    const other = candidateTurnarounds.get(key);
    if (!other) {
      missing += 1;
      findings.push({
        entity: "turnaround",
        key,
        field: "varlık",
        reference: "var",
        candidate: MISSING,
        severity: "critical",
      });
      continue;
    }
    compareTurnaround(findings, key, turnaround, other);
  }
  for (const key of candidateTurnarounds.keys()) {
    if (referenceTurnarounds.has(key)) continue;
    extra += 1;
    findings.push({
      entity: "turnaround",
      key,
      field: "varlık",
      reference: MISSING,
      candidate: "var",
      severity: "critical",
    });
  }

  const referenceStands = byKey(reference.stands, (stand) => stand.standId);
  const candidateStands = byKey(candidate.stands, (stand) => stand.standId);
  for (const key of referenceStands.keys()) {
    if (candidateStands.has(key)) continue;
    missing += 1;
    findings.push({
      entity: "stand",
      key,
      field: "varlık",
      reference: "var",
      candidate: MISSING,
      severity: "critical",
    });
  }
  for (const key of candidateStands.keys()) {
    if (referenceStands.has(key)) continue;
    extra += 1;
    findings.push({
      entity: "stand",
      key,
      field: "varlık",
      reference: MISSING,
      candidate: "var",
      severity: "warning",
    });
  }

  const referenceAssignments = byKey(reference.assignments, (assignment) => assignment.flightKey);
  const candidateAssignments = byKey(candidate.assignments, (assignment) => assignment.flightKey);
  for (const [key, assignment] of referenceAssignments) {
    const other = candidateAssignments.get(key);
    if (!other) {
      missing += 1;
      findings.push({
        entity: "assignment",
        key,
        field: "varlık",
        reference: "var",
        candidate: MISSING,
        severity: "critical",
      });
      continue;
    }
    if (assignment.standId !== other.standId) {
      findings.push({
        entity: "assignment",
        key,
        field: "standId",
        reference: assignment.standId,
        candidate: other.standId,
        severity: "critical",
      });
    }
    if (assignment.gate !== other.gate) {
      findings.push({
        entity: "assignment",
        key,
        field: "gate",
        reference: assignment.gate,
        candidate: other.gate,
        severity: "warning",
      });
    }
  }
  for (const key of candidateAssignments.keys()) {
    if (referenceAssignments.has(key)) continue;
    extra += 1;
    findings.push({
      entity: "assignment",
      key,
      field: "varlık",
      reference: MISSING,
      candidate: "var",
      severity: "warning",
    });
  }

  findings.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1));

  const critical = findings.filter((finding) => finding.severity === "critical").length;
  const warning = findings.length - critical;

  return {
    generatedAt: new Date().toISOString(),
    reference: {
      airport: reference.airport,
      generatedAt: reference.generatedAt,
      counts: countsOf(reference),
    },
    candidate: {
      airport: candidate.airport,
      generatedAt: candidate.generatedAt,
      counts: countsOf(candidate),
    },
    findings,
    summary: { critical, warning, missing, extra, total: findings.length },
    hasDrift: findings.length > 0,
  };
}

function formatCounts(counts: ShadowCounts): string {
  return `${counts.stands} stand / ${counts.legs} bacak / ${counts.turnarounds} turnaround / ${counts.assignments} atama`;
}

/** Raporu konsol/CI çıktısı için metne çevirir. */
export function formatShadowReport(report: ShadowReport, maxFindings = 40): string {
  const lines: string[] = [];
  lines.push("Shadow mode · referans ↔ aday AODB snapshot");
  lines.push(`Referans: ${report.reference.airport} · ${formatCounts(report.reference.counts)}`);
  lines.push(`Aday:     ${report.candidate.airport} · ${formatCounts(report.candidate.counts)}`);
  lines.push(
    `Bulgular: ${report.summary.critical} kritik, ${report.summary.warning} uyarı` +
      ` (${report.summary.missing} eksik, ${report.summary.extra} fazla)`,
  );

  if (!report.hasDrift) {
    lines.push("Fark yok: iki snapshot kanonik alanlarda aynı.");
    return lines.join("\n");
  }

  for (const finding of report.findings.slice(0, maxFindings)) {
    lines.push(
      `- [${finding.severity}] ${finding.entity} ${finding.key} · ${finding.field}: ` +
        `${finding.reference} → ${finding.candidate}`,
    );
  }
  if (report.findings.length > maxFindings) {
    lines.push(`… ${report.findings.length - maxFindings} bulgu daha`);
  }
  return lines.join("\n");
}
