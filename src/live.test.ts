import { describe, expect, it } from "vitest";
import { MIN } from "./aodb/reference";
import { aodbFlightNo, airlineIata, matchLiveToFlights } from "./live";
import { makeAircraft, makeFlight, makeMilestones, NOW } from "./test/fixtures";

const start = NOW - 60 * MIN;

describe("matchLiveToFlights · eşleştirme kuralları", () => {
  it("uçuş numarası tutan uçak 'flightNo' ile eşleşir", () => {
    const flight = makeFlight({ flightNo: "TK 1985" });
    const matches = matchLiveToFlights([flight], [makeAircraft({ callsign: "THY1985" })]);

    expect(matches).toHaveLength(1);
    expect(matches[0].flight.id).toBe(flight.id);
    expect(matches[0].reason).toBe("flightNo");
  });

  it("yalnızca havayolu kodu tutan uçak 'airline' ile eşleşir", () => {
    const flight = makeFlight({ flightNo: "TK 1985" });
    const matches = matchLiveToFlights([flight], [makeAircraft({ callsign: "THY4321" })]);

    expect(matches).toHaveLength(1);
    expect(matches[0].reason).toBe("airline");
  });

  it("ne numara ne havayolu tutuyorsa keyfî eşleşme yapmaz", () => {
    const flight = makeFlight({ flightNo: "TK 1985" });
    expect(matchLiveToFlights([flight], [makeAircraft({ callsign: "PGT4321" })])).toHaveLength(0);
  });

  it("bir uçak yalnızca bir uçuşa, bir uçuş yalnızca bir uçağa bağlanır", () => {
    const first = makeFlight({ id: "F-1", flightNo: "TK 1985" });
    const second = makeFlight({ id: "F-2", flightNo: "TK 1986" });

    const onePlane = matchLiveToFlights([first, second], [makeAircraft({ callsign: "THY4321" })]);
    expect(onePlane).toHaveLength(1);

    const oneFlight = matchLiveToFlights(
      [first],
      [
        makeAircraft({ hex: "aaa111", callsign: "THY4321", distKm: 20 }),
        makeAircraft({ hex: "bbb222", callsign: "THY9999", distKm: 80 }),
      ],
    );
    expect(oneFlight).toHaveLength(1);
    // aynı havayolunda en yakın uçak tercih edilir
    expect(oneFlight[0].aircraft.hex).toBe("aaa111");
  });

  it("eşleşmiş uçak (sticky) daha uzak olsa da bağlantıyı korur", () => {
    const flight = makeFlight({ flightNo: "TK 1985", liveHex: "bbb222" });
    const matches = matchLiveToFlights(
      [flight],
      [
        makeAircraft({ hex: "aaa111", callsign: "THY4321", distKm: 20 }),
        makeAircraft({ hex: "bbb222", callsign: "THY9999", distKm: 80 }),
      ],
    );

    expect(matches).toHaveLength(1);
    expect(matches[0].aircraft.hex).toBe("bbb222");
  });

  it("yalnızca yaklaşan uçakları eşleştirir", () => {
    const flight = makeFlight({ flightNo: "TK 1985" });
    const cases = [
      makeAircraft({ callsign: "THY1985", onGround: true }),
      makeAircraft({ callsign: "THY1985", distKm: 160 }),
      makeAircraft({ callsign: "THY1985", altFt: 20_000, vertFpm: 600 }),
    ];
    for (const aircraft of cases) {
      expect(matchLiveToFlights([flight], [aircraft])).toHaveLength(0);
    }
    // alçalan uçak yüksek irtifada da adaydır
    expect(
      matchLiveToFlights(
        [flight],
        [makeAircraft({ callsign: "THY1985", altFt: 20_000, vertFpm: -800 })],
      ),
    ).toHaveLength(1);
  });

  it("park etmiş (on-block gerçekleşmiş) uçuşa eşleşme aramaz", () => {
    const parked = makeFlight({
      milestones: makeMilestones({ start, actuals: [start] }),
    });
    expect(matchLiveToFlights([parked], [makeAircraft({ callsign: "THY1985" })])).toHaveLength(0);
  });

  it("canlı trafik yoksa boş döner", () => {
    expect(matchLiveToFlights([makeFlight()], [])).toEqual([]);
  });
});

describe("çağrı adı yardımcıları", () => {
  it("ICAO önekini IATA koduna çevirir", () => {
    expect(airlineIata("THY1985")).toBe("TK");
    expect(airlineIata("PGT 4321")).toBe("PC");
    expect(airlineIata("XXX1234")).toBeNull();
  });

  it("çağrı adından AODB uçuş numarası üretir", () => {
    expect(aodbFlightNo("THY6302")).toBe("TK 6302");
    expect(aodbFlightNo("THY 6302")).toBe("TK 6302");
    expect(aodbFlightNo("THY")).toBeNull();
    expect(aodbFlightNo("ZZZ6302")).toBeNull();
  });
});
