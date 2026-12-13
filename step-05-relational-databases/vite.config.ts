import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  // cf dev and cf deploy build the Worker with Vite and Cloudflare's Vite plugin 2.0,
  // which reads cloudflare.config.ts.
  plugins: [cloudflare()],
  // Serve cf dev on port 8787, the address BETTER_AUTH_URL in .dev.vars points to. OAuth
  // issuer and token audience are built from that URL, so the port must not drift.
  server: { port: 8787, strictPort: true },
  resolve: {
    // One copy of Zod, please. Some packages import "zod" and others import "zod/v4". Both are
    // the same Zod 4, but the bundler treats them as two separate modules, so the Worker ends up
    // with two copies of Zod's classes. Better Auth's schemas then mix classes from both copies
    // and the Worker crashes at startup with "ZodLazy is not a constructor". Pointing "zod/v4"
    // at "zod" makes every import share one copy.
    alias: [{ find: /^zod\/v4$/, replacement: "zod" }],
  },
});
