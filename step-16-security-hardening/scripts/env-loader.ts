import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Reads an environment variable from `process.env` or falls back to `.dev.vars`. */
export function loadVar(name: string): string | undefined {
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  const devVarsPath = path.resolve(import.meta.dirname, "..", ".dev.vars");
  if (!existsSync(devVarsPath)) {
    return undefined;
  }

  const raw = readFileSync(devVarsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim().replace(/^['"]|['"]$/g, "");
    if (key === name && value) {
      return value;
    }
  }

  return undefined;
}

/** Requires a variable from `process.env` or `.dev.vars`, throwing a clear setup message if absent. */
export function requireVar(name: string, hint: string): string {
  const value = loadVar(name);
  if (!value) {
    throw new Error(`${name} is not set. ${hint}`);
  }
  return value;
}

/** Masks the password in a PostgreSQL connection URL for safe terminal output. */
export function maskConnectionString(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    if (url.password) {
      url.password = "****";
    }
    return url.toString();
  } catch {
    return "<invalid-connection-string>";
  }
}
