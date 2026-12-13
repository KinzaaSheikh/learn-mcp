import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using the same
// cloudflare.config.ts as `npm run dev` (config: true), so the test exercises the deployed code path.
export default defineConfig(async () => {
  // Read the auth migrations in Node, so test/setup.ts can apply them to the test copy of D1.
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        config: true,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // A test-only secret, so the tests never depend on your .dev.vars or a real secret.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      // The first request in each file loads the whole Worker, which now includes Better Auth,
      // and that cold start can take longer than Vitest's 5-second default on a slower laptop.
      testTimeout: 30_000,
    },
  };
});
