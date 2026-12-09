import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "tools/**/*.test.ts"],
    setupFiles: ["./vitest.setup.ts"],
  },
});
