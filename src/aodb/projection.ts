/**
 * AeroOps · kanonik AODB → arayüz projeksiyonu.
 *
 * Bu katman tek yönlüdür: kanonik kayıtlar değişmez, arayüz için epoch
 * milisaniye, hazır etiketler ve 3D sahne koordinatları üretilir. Gerçek bir
 * entegrasyonda API/WebSocket katmanı da aynı projeksiyonu kullanır.
 */

import type { AcdmTargets, AodbSnapshot, FlightLeg, TurnaroundRecord } from "./contract";
import { AIRCRAFT, AIRLINES, MILESTONE_DEFS, MIN } from "./reference";
import type { AcdmView, AcType, Flight, Milestone, Stand } from "../viewModel";

function projectAcdm(targets?: AcdmTargets): AcdmView | null {
  if (!targets) return null;
  return {
    tobt: Date.parse(targets.tobt),
    tsat: Date.parse(targets.tsat),
    ctot: targets.ctot ? Date.parse(targets.ctot) : null,
    ttot: Date.parse(targets.ttot),
    tobtSource: targets.tobtSource,
    tsatSource: targets.tsatSource,
    ctotSource: targets.ctotSource ?? null,
    tobtUpdates: targets.tobtUpdates,
    taxiOutMin: targets.taxiOutMin,
    slotStatus: targets.slotStatus,
    deicing: targets.deicing,
    lastUpdated: Date.parse(targets.lastUpdated),
  };
}

function projectMilestones(leg: FlightLeg, turnaround: TurnaroundRecord): Milestone[] {
  const byCode = new Map(turnaround.milestones.map((m) => [m.code, m]));
  const anchor = Date.parse(leg.scheduled);

  return MILESTONE_DEFS.map((def) => {
    const record = byCode.get(def.code);
    return {
      key: def.key,
      label: def.label,
      short: def.short,
      planned: record ? Date.parse(record.planned) : anchor,
      actual: record?.actual ? Date.parse(record.actual) : null,
    };
  });
}

export function projectAodb(snapshot: AodbSnapshot): { flights: Flight[]; stands: Stand[] } {
  const turnaroundByFlightKey = new Map(
    snapshot.turnarounds.map((turnaround) => [turnaround.flightKey, turnaround]),
  );
  const assignmentByFlightKey = new Map(
    snapshot.assignments.map((assignment) => [assignment.flightKey, assignment]),
  );

  const flights: Flight[] = [];

  for (const leg of snapshot.legs) {
    const turnaround = turnaroundByFlightKey.get(leg.flightKey);
    if (!turnaround) continue;
    const assignment = assignmentByFlightKey.get(leg.flightKey);

    const milestones = projectMilestones(leg, turnaround);
    const onBlock = milestones[0].planned;
    const lastPlanned = milestones[milestones.length - 1].planned;

    const airline = AIRLINES.find((a) => a.code === leg.designator.carrier) ?? AIRLINES[0];
    const model = leg.aircraft.model as AcType;
    const acType: AcType = AIRCRAFT[model] ? model : "A320neo";

    flights.push({
      id: leg.legId,
      flightNo: `${leg.designator.carrier} ${leg.designator.number}`,
      airline,
      acType,
      liveType: leg.live?.typeCode,
      liveHex: leg.live?.icao24,
      registration: leg.aircraft.registration,
      direction: leg.direction === "ARRIVAL" ? "arr" : "dep",
      origin: leg.origin.code,
      destination: leg.destination.code,
      originCity: leg.origin.city,
      destinationCity: leg.destination.city,
      sta: onBlock + (leg.direction === "ARRIVAL" ? -2 * MIN : 0),
      etd: lastPlanned,
      gate: assignment?.gate ?? leg.gate ?? "",
      standId: leg.standId ?? assignment?.standId ?? "",
      pax: leg.pax ?? 0,
      seats: leg.seats ?? AIRCRAFT[acType].seats,
      bags: leg.bags ?? 0,
      delayReason: leg.delayReason ?? null,
      milestones,
      acdm: projectAcdm(turnaround.acdm),
    });
  }

  const legByFlightKey = new Map(snapshot.legs.map((leg) => [leg.flightKey, leg]));
  const flightIdByStand = new Map<string, string>();
  for (const assignment of snapshot.assignments) {
    const leg = legByFlightKey.get(assignment.flightKey);
    if (leg) flightIdByStand.set(assignment.standId, leg.legId);
  }

  const stands: Stand[] = snapshot.stands.map((master) => ({
    id: master.standId,
    pier: master.pier,
    x: master.position.x,
    z: master.position.z,
    heading: (master.position.headingDeg * Math.PI) / 180,
    wide: master.wideBody,
    remote: master.remote,
    gate: master.gate,
    flightId: flightIdByStand.get(master.standId) ?? null,
  }));

  return { flights, stands };
}
