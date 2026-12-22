import dotenv from "dotenv";
// Load `.env.local` (Neon credentials) so `drizzle-kit push` resolves
// DATABASE_URL outside of Next.js' automatic `.env.local` loading.
dotenv.config({ path: ".env.local" });

import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
