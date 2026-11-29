import { defineConfig } from "vitest/config";

// The failures `failureLeaks.ts` lists, each thrown from its own test, so
// vitest's own reporter prints each as a product test's failure.
export default defineConfig({
  test: {
    include: ["leaks.fixture.ts"],
    reporters: ["default"],
  },
});
