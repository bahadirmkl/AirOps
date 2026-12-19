import { defineConfig } from "vitest/config";

// Uygulamanın dev sunucusu eklentileri (adsbProxy / acdmFeed) testlerde
// gerekmediği için ayrı bir config kullanılıyor.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
