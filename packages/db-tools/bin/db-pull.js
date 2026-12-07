#!/usr/bin/env node

// qb-db-pull - Pull database schema using drizzle-kit
// Syncs the TypeScript schema from the database state
// Usage: qb-db-pull
//
// drizzle-kit picks the first Postgres driver it can import: pg, postgres,
// @vercel/postgres, then @neondatabase/serverless. This package depends on pg
// so the pull never falls through to the Neon websocket driver, which can hang
// with no output. The pull runs the drizzle-kit bundled with this package, has a
// time limit and keeps its output (see lib/drizzle-pull.js).
// After the pull, schema.ts is repaired so it type-checks (see lib/repair-schema.js).

import { stat } from "fs/promises";
import { join } from "path";
import dotenv from "dotenv";
import { repairPulledSchema } from "./lib/repair-schema.js";
import { runDrizzlePull } from "./lib/drizzle-pull.js";

console.log("Database Schema Pull Tool");
console.log("=========================\n");

// Resolve paths from current working directory (project root)
const projectRoot = process.cwd();
const backendDir = join(projectRoot, "backend");
const envFilePath = join(projectRoot, ".env");
const drizzleConfigPath = join(backendDir, "drizzle.config.ts");

// Load .env file
try {
  await stat(envFilePath);
  dotenv.config({ path: envFilePath, override: false });
} catch {
  dotenv.config({ override: false });
}

// Inherit environment variables from parent process
const env = { ...process.env };

if (!env.DATABASE_URL) {
  console.error("\x1b[31m✗ Error: DATABASE_URL is not present.\x1b[0m");
  process.exit(1);
}

// Check if drizzle config exists
try {
  await stat(drizzleConfigPath);
} catch {
  console.error(`\x1b[31m✗ Error: Drizzle config not found: ${drizzleConfigPath}\x1b[0m`);
  process.exit(1);
}

try {
  await runDrizzlePull({ projectRoot, configPath: drizzleConfigPath, env });
  repairPulledSchema({ projectRoot, configPath: drizzleConfigPath });
  console.log("\n\x1b[32m✓ Schema pull complete!\x1b[0m");
  process.exit(0);
} catch (error) {
  console.error(`\n\x1b[31m✗ Operation failed: ${error.message}\x1b[0m`);
  process.exit(1);
}
