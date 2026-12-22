import { existsSync } from "node:fs";
import path from "node:path";

/** Loads `.env` from the repo root when present. Missing file is a no-op. */
export function loadEnv(cwd: string = process.cwd()): void {
  const file = path.resolve(cwd, ".env");
  if (!existsSync(file)) return;
  process.loadEnvFile(file);
}
