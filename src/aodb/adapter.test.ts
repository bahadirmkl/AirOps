import { describe, expect, it } from "vitest";
import { AodbHttpAdapter, MockAodbAdapter, normalizeSnapshot } from "./adapter";
import type { AodbSnapshot } from "./contract";
import { createMockAodb } from "./mockSource";

const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const jsonClone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("normalizeSnapshot", () => {
  it("mock snapshot'ını kanonik şemada kabul eder", () => {
    const source = createMockAodb(NOW);
    const normalized = normalizeSnapshot(jsonClone(source));

    expect(normalized.schemaVersion).toBe(source.schemaVersion);
    expect(normalized.airport).toBe("IST");
    expect(normalized.stands).toHaveLength(30);
    expect(normalized.legs).toHaveLength(22);
    expect(normalized.turnarounds).toHaveLength(22);
    expect(normalized.assignments).toHaveLength(22);
    expect(normalized.messages).toHaveLength(264);
  });

  it("zorunlu kimlik alanı eksikse hata verir", () => {
    const broken = jsonClone(createMockAodb(NOW)) as unknown as Record<string, unknown> & {
      legs: Record<string, unknown>[];
    };
    delete broken.legs[3].flightKey;

    expect(() => normalizeSnapshot(broken)).toThrow(/legs\[3\]\.flightKey/);
  });

  it("dizi eksikse hata verir", () => {
    expect(() => normalizeSnapshot({ legs: [] })).toThrow(/"stands" dizisi yok/);
    expect(() => normalizeSnapshot({ stands: [], legs: [] })).toThrow(/"turnarounds" dizisi yok/);
  });

  it("kök nesne değilse hata verir", () => {
    expect(() => normalizeSnapshot(null)).toThrow(/kök nesne/);
    expect(() => normalizeSnapshot("snapshot")).toThrow(/kök nesne/);
  });

  it("sürüm/havalimanı yoksa güvenli varsayılan doldurur", () => {
    const partial = jsonClone(createMockAodb(NOW)) as unknown as Record<string, unknown>;
    delete partial.schemaVersion;
    delete partial.airport;
    delete partial.generatedAt;
    delete partial.messages;

    const normalized = normalizeSnapshot(partial);
    expect(normalized.schemaVersion).toBe("1.0.0");
    expect(normalized.airport).toBe("UNKNOWN");
    expect(Number.isFinite(Date.parse(normalized.generatedAt))).toBe(true);
    expect(normalized.messages).toEqual([]);
  });
});

describe("MockAodbAdapter", () => {
  it("aynı an için deterministik snapshot üretir", async () => {
    const adapter = new MockAodbAdapter(() => NOW);
    const [first, second] = await Promise.all([adapter.loadSnapshot(), adapter.loadSnapshot()]);

    expect(adapter.name).toBe("mock");
    expect(first.generatedAt).toBe(second.generatedAt);
    expect(first.legs.map((leg) => leg.flightKey)).toEqual(second.legs.map((leg) => leg.flightKey));
    expect(first.turnarounds.map((t) => t.acdm?.tobt)).toEqual(
      second.turnarounds.map((t) => t.acdm?.tobt),
    );
  });
});

describe("AodbHttpAdapter", () => {
  const snapshot: AodbSnapshot = createMockAodb(NOW);

  function stubFetch(respond: () => Response) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return respond();
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  }

  it("JSON snapshot'ı normalize eder ve Bearer token gönderir", async () => {
    const { fetchImpl, calls } = stubFetch(
      () =>
        new Response(JSON.stringify(snapshot), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const adapter = new AodbHttpAdapter({
      url: "https://aodb.example/v1/snapshot",
      token: "test-token",
      fetchImpl,
    });
    const loaded = await adapter.loadSnapshot();

    expect(adapter.name).toBe("aodb-http");
    expect(loaded.legs).toHaveLength(22);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://aodb.example/v1/snapshot");
    const headers = calls[0].init?.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBe("Bearer test-token");
  });

  it("HTTP hatasında snapshot döndürmez", async () => {
    const { fetchImpl } = stubFetch(() => new Response("kapalı", { status: 503 }));
    const adapter = new AodbHttpAdapter({ url: "https://aodb.example/v1/snapshot", fetchImpl });

    await expect(adapter.loadSnapshot()).rejects.toThrow(/HTTP 503/);
  });

  it("şemaya uymayan yanıtı reddeder", async () => {
    const { fetchImpl } = stubFetch(
      () => new Response(JSON.stringify({ legs: [] }), { status: 200 }),
    );
    const adapter = new AodbHttpAdapter({ url: "https://aodb.example/v1/snapshot", fetchImpl });

    await expect(adapter.loadSnapshot()).rejects.toThrow(/"stands" dizisi yok/);
  });
});
