import { describe, expect, it } from "vitest";
import { AIRCRAFT, MIN, TURNAROUND_BASE } from "./aodb/reference";
import { retimeTurnaround, viewFlight } from "./data";
import { makeAcdm, makeFlight, makeMilestones, NOW } from "./test/fixtures";
import type { Milestone } from "./viewModel";

/** A320neo referans ölçeği: mock/fixture planları bu ölçekle kurulur. */
const A320_SCALE = AIRCRAFT["A320neo"].turnaround / TURNAROUND_BASE;

/**
 * `minutesAgo` öncesinde on-block yapan, ilk `upto` adımı plandaki gibi
 * gerçekleşmiş bir turnaround kurar; 2. adıma isteğe bağlı gecikme ekler.
 */
function plan(minutesAgo: number, upto = -1, lateMin = 0): Milestone[] {
  const start = NOW - minutesAgo * MIN;
  return makeMilestones({ start, scale: A320_SCALE }).map((milestone, i) =>
    i <= upto
      ? { ...milestone, actual: milestone.planned + (i === 2 ? lateMin * MIN : 0) }
      : milestone,
  );
}

const flightOf = (minutesAgo: number, upto = -1, lateMin = 0) =>
  makeFlight({ milestones: plan(minutesAgo, upto, lateMin) });

describe("viewFlight · faz kuralları", () => {
  it("henüz inmemiş uçuşta faz 'expected', aktif adım yok", () => {
    const view = viewFlight(flightOf(-20), NOW);
    expect(view.phase).toBe("expected");
    expect(view.onBlockActual).toBeNull();
    expect(view.active).toBeNull();
    expect(view.progress).toBe(0);
    expect(view.delayMin).toBe(0);
  });

  it("zamanı geçmiş on-block gecikme olarak sayılır", () => {
    const view = viewFlight(flightOf(60), NOW);
    expect(view.phase).toBe("expected");
    expect(view.active?.key).toBe("onblock");
    expect(view.delayMin).toBe(60);
  });

  it("gerçekleşmiş on-block ile faz 'turnaround'", () => {
    const view = viewFlight(flightOf(30, 4), NOW);
    expect(view.phase).toBe("turnaround");
    expect(view.onBlockActual).not.toBeNull();
    expect(view.active?.key).toBe("fuel");
    expect(view.progress).toBeCloseTo(5 / 8);
  });

  it("biniş adımı aktifken faz 'boarding'", () => {
    const view = viewFlight(flightOf(35, 5), NOW);
    expect(view.active?.key).toBe("board");
    expect(view.phase).toBe("boarding");
  });

  it("push-back adımı aktifken faz 'pushback'", () => {
    const view = viewFlight(flightOf(38.5, 6), NOW);
    expect(view.active?.key).toBe("pushback");
    expect(view.phase).toBe("pushback");
  });

  it("5 dakikalık gecikme fazı 'delayed' yapar", () => {
    expect(viewFlight(flightOf(60, 7, 4), NOW).phase).toBe("turnaround");
    const delayed = viewFlight(flightOf(60, 7, 5), NOW);
    expect(delayed.phase).toBe("delayed");
    expect(delayed.delayMin).toBe(5);
  });

  it("tüm adımlar bitince uçuş hazır", () => {
    const view = viewFlight(flightOf(60, 7), NOW);
    expect(view.ready).toBe(true);
    expect(view.progress).toBe(1);
    expect(view.active).toBeNull();
    expect(view.milestones.every((milestone) => milestone.state === "done")).toBe(true);
  });

  it("aktif adım yalnızca bir tanedir ve gerçekleşmiş adımlar 'done'", () => {
    const view = viewFlight(flightOf(30, 2), NOW);
    expect(view.milestones.filter((milestone) => milestone.state === "active")).toHaveLength(1);
    expect(view.milestones.slice(0, 3).every((milestone) => milestone.state === "done")).toBe(true);
    expect(view.milestones.slice(4).every((milestone) => milestone.state === "pending")).toBe(true);
  });
});

describe("viewFlight · A-CDM slot durumu", () => {
  const ctot = NOW + 40 * MIN;

  function slotFor(offBlockActual: number) {
    const milestones = plan(60, 7);
    milestones[0] = { ...milestones[0], actual: milestones[0].planned };
    milestones[7] = { ...milestones[7], actual: offBlockActual };
    return viewFlight(makeFlight({ milestones, acdm: makeAcdm({ ctot, ttot: ctot }) }), NOW).acdm
      ?.slotStatus;
  }

  it("CTOT yoksa slot 'NOT_REGULATED'", () => {
    const view = viewFlight(
      makeFlight({ acdm: makeAcdm({ ctot: null, ctotSource: null, slotStatus: "OK" }) }),
      NOW,
    );
    expect(view.acdm?.slotStatus).toBe("NOT_REGULATED");
  });

  it("off-block CTOT'a ±15 dk içindeyse 'OK'", () => {
    expect(slotFor(ctot + 5 * MIN)).toBe("OK");
    expect(slotFor(ctot - 15 * MIN)).toBe("OK");
  });

  it("off-block 15 dakikadan fazla geçse 'MISSED'", () => {
    expect(slotFor(ctot + 20 * MIN)).toBe("MISSED");
  });

  it("off-block erken ama 15 dakikadan fazlaysa 'AT_RISK'", () => {
    expect(slotFor(ctot - 30 * MIN)).toBe("AT_RISK");
  });
});

describe("retimeTurnaround · adım aralıkları", () => {
  const start = NOW - 60 * MIN;
  const base = makeFlight({ milestones: makeMilestones({ start, scale: A320_SCALE }) });
  const scaleOf = (acType: keyof typeof AIRCRAFT) => AIRCRAFT[acType].turnaround / TURNAROUND_BASE;

  it("aynı tip için aynı kaydı döner", () => {
    expect(retimeTurnaround(base, "A320neo")).toBe(base);
  });

  it("gerçekleşmiş adım varsa planı değiştirmez", () => {
    const touched = makeFlight({ milestones: plan(60, 0) });
    expect(retimeTurnaround(touched, "A330-300")).toBe(touched);
  });

  it("on-block sabit kalır, adımlar yeni tipin süresine ölçeklenir", () => {
    const retimed = retimeTurnaround(base, "A330-300");

    expect(retimed).not.toBe(base);
    expect(retimed.acType).toBe("A330-300");
    expect(retimed.milestones[0].planned).toBe(start);
    expect(retimed.etd).toBe(start + AIRCRAFT["A330-300"].turnaround * MIN);
    expect(retimed.milestones[1].planned).toBe(start + 5 * scaleOf("A330-300") * MIN);
    for (let i = 1; i < retimed.milestones.length; i++) {
      expect(retimed.milestones[i].planned).toBeGreaterThan(retimed.milestones[i - 1].planned);
    }
    // kaynak kayıt değişmez
    expect(base.milestones[7].planned).toBe(start + AIRCRAFT["A320neo"].turnaround * MIN);
  });

  it("mevcut plan kaymasını korur", () => {
    const slipped = makeFlight({
      milestones: makeMilestones({ start, scale: A320_SCALE, slipMin: 10 }),
    });
    const retimed = retimeTurnaround(slipped, "A330-300");

    expect(retimed.milestones[0].planned).toBe(start);
    expect(retimed.milestones[1].planned).toBe(start + 5 * scaleOf("A330-300") * MIN + 10 * MIN);
    expect(retimed.etd).toBe(start + AIRCRAFT["A330-300"].turnaround * MIN + 10 * MIN);
  });

  it("A-CDM hedeflerini plan farkı kadar kaydırır, CTOT'u sabit tutar", () => {
    const acdm = makeAcdm();
    const withAcdm = makeFlight({ milestones: makeMilestones({ start, scale: A320_SCALE }), acdm });
    const retimed = retimeTurnaround(withAcdm, "A330-300");
    const delta = retimed.etd - withAcdm.etd;

    expect(delta).toBe((AIRCRAFT["A330-300"].turnaround - AIRCRAFT["A320neo"].turnaround) * MIN);
    expect(retimed.acdm!.tobt).toBe(acdm.tobt + delta);
    expect(retimed.acdm!.tsat).toBe(acdm.tsat + delta);
    expect(retimed.acdm!.ctot).toBe(acdm.ctot);
    expect(retimed.acdm!.ttot).toBe(acdm.ctot);
  });

  it("A-CDM yoksa null kalır", () => {
    expect(retimeTurnaround(base, "A330-300").acdm).toBeNull();
  });
});
