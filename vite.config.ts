import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { adsbProxy } from "./server/adsbProxy.ts";
import { acdmFeed } from "./server/acdmFeed.ts";

export default defineConfig(({ mode }) => {
  // A-CDM upstream kimlik bilgileri yalnızca sunucu tarafında kalır; VITE_ öneki yok.
  const env = loadEnv(mode, process.cwd(), "");
  const interval = Number(env.ACDM_SIM_INTERVAL_MS);

  return {
    // adsbProxy yalnızca dev/preview sunucusunda /api/adsb ucunu açar;
    // acdmFeed aynı sunucuda /api/acdm/stream SSE köprüsünü açar.
    plugins: [
      react(),
      adsbProxy(),
      acdmFeed({
        mode: env.ACDM_FEED_MODE === "upstream" ? "upstream" : "sim",
        upstreamUrl: env.ACDM_UPSTREAM_URL || undefined,
        upstreamToken: env.ACDM_UPSTREAM_TOKEN || undefined,
        intervalMs: Number.isFinite(interval) ? interval : undefined,
      }),
    ],
    server: { port: 5199, strictPort: false },
  };
});
