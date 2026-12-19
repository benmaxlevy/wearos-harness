import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    environment: "node",
    // Each D1 suite runs a Miniflare workerd instance; cap concurrency to avoid CPU spikes.
    maxWorkers: 2,
  },
});
