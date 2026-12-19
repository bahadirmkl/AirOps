/**
 * AeroOps · shadow mode CLI.
 *
 * Gerçek AODB'ye geçmeden önce iki snapshot'ı karşılaştırır ve fark raporunu
 * yazdırır. Hiçbir kaynağa yazmaz, store oluşturmaz.
 *
 * Kullanım:
 *   bun run shadow                                     # mock vs mock (duman testi)
 *   bun run shadow -- --candidate ./aodb-snapshot.json # mock vs yakalanmış gerçek snapshot
 *   bun run shadow -- --candidate https://aodb.example/snapshot --fail-on-drift
 *   AODB_SNAPSHOT_URL=... AODB_SNAPSHOT_TOKEN=... bun run shadow
 *
 * `--json` ile rapor JSON olarak yazdırılır; `--fail-on-drift` fark varsa
 * çıkış kodunu 1 yapar (CI kapısı).
 */

import { readFile } from "node:fs/promises";
import { AodbHttpAdapter, MockAodbAdapter, normalizeSnapshot } from "../src/aodb/adapter";
import type { AodbSnapshot } from "../src/aodb/contract";
import { diffSnapshots, formatShadowReport } from "../src/aodb/shadow";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

async function load(location: string): Promise<AodbSnapshot> {
  if (/^https?:\/\//.test(location)) {
    return new AodbHttpAdapter({
      url: location,
      token: process.env.AODB_SNAPSHOT_TOKEN || undefined,
    }).loadSnapshot();
  }
  return normalizeSnapshot(JSON.parse(await readFile(location, "utf8")));
}

async function main(): Promise<void> {
  const referenceSource = arg("--reference");
  const candidateSource = arg("--candidate") ?? process.env.AODB_SNAPSHOT_URL ?? undefined;

  const reference = referenceSource
    ? await load(referenceSource)
    : await new MockAodbAdapter().loadSnapshot();

  let candidate = reference;
  if (candidateSource) {
    candidate = await load(candidateSource);
  } else {
    console.log(
      "Gerçek AODB kaynağı verilmedi (--candidate <dosya|url> veya AODB_SNAPSHOT_URL).\n" +
        "Referans kendisiyle karşılaştırılıyor; beklenen sonuç 0 bulgu.\n",
    );
  }

  const report = diffSnapshots(reference, candidate);
  console.log(
    process.argv.includes("--json") ? JSON.stringify(report, null, 2) : formatShadowReport(report),
  );

  if (process.argv.includes("--fail-on-drift") && report.hasDrift) {
    process.exitCode = 1;
  }
}

await main();
