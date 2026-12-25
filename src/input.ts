import fs from "node:fs";

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_JSON_FILE_BYTES = 1024 * 1024; // 1 MiB

function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function sanitizeDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeDeep);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`Forbidden key "${key}" in input JSON.`);
      }
      out[key] = sanitizeDeep(val);
    }
    return out;
  }
  return value;
}

export function readJsonFileBounded(filePath: string, maxBytes = MAX_JSON_FILE_BYTES): unknown {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${filePath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(`File "${filePath}" exceeds maximum allowed size of ${maxBytes} bytes.`);
  }
  const raw = fs.readFileSync(filePath, "utf8");
  try {
    return sanitizeDeep(JSON.parse(raw));
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Forbidden key")) {
      throw err;
    }
    throw new Error(`Invalid JSON in file "${filePath}".`);
  }
}

function parseScalarValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?(?:0|[1-9]\d*)$/.test(raw)) {
    const num = Number(raw);
    if (Number.isSafeInteger(num) && String(num) === raw) {
      return num;
    }
    return raw;
  }
  if (/^-?(?:0|[1-9]\d*)\.\d+$/.test(raw)) {
    const num = Number(raw);
    if (Number.isFinite(num)) {
      return num;
    }
  }
  return raw;
}

export function setNestedValue(
  target: Record<string, unknown>,
  dottedPath: string,
  value: unknown,
): void {
  const parts = dottedPath.split(".").map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => !p)) {
    throw new Error(`Invalid --set key path: "${dottedPath}".`);
  }
  for (const part of parts) {
    if (FORBIDDEN_KEYS.has(part)) {
      throw new Error(`Forbidden key segment "${part}" in "${dottedPath}".`);
    }
  }

  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i]!;
    const existing = cursor[seg];
    if (existing === undefined) {
      const next: Record<string, unknown> = {};
      cursor[seg] = next;
      cursor = next;
    } else if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      cursor = existing as Record<string, unknown>;
    } else {
      throw new Error(`Cannot set nested key "${dottedPath}": "${seg}" is not an object.`);
    }
  }
  cursor[parts[parts.length - 1]!] = sanitizeDeep(value);
}

export function buildModelInput(options: {
  inputJson?: string;
  inputFile?: string;
  prompt?: string;
  aspectRatio?: string;
  duration?: string;
  resolution?: string;
  setEntries?: string[];
  setJsonEntries?: string[];
}): Record<string, unknown> {
  const input: Record<string, unknown> = {};

  if (options.inputFile) {
    const parsed = assertPlainObject(readJsonFileBounded(options.inputFile), "--input-file");
    Object.assign(input, parsed);
  }
  if (options.inputJson) {
    let parsed: unknown;
    try {
      parsed = sanitizeDeep(JSON.parse(options.inputJson));
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Forbidden key")) {
        throw err;
      }
      throw new Error("Invalid JSON passed to --input.");
    }
    Object.assign(input, assertPlainObject(parsed, "--input"));
  }

  if (options.prompt !== undefined) {
    input.prompt = options.prompt;
  }
  if (options.aspectRatio !== undefined) {
    input.aspect_ratio = options.aspectRatio;
  }
  if (options.duration !== undefined) {
    const parsedDuration = Number(options.duration);
    if (!Number.isFinite(parsedDuration) || parsedDuration <= 0) {
      throw new Error(`Invalid --duration value: "${options.duration}".`);
    }
    input.duration = parsedDuration;
  }
  if (options.resolution !== undefined) {
    input.resolution = options.resolution;
  }

  for (const entry of options.setEntries ?? []) {
    const eq = entry.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid --set entry "${entry}". Expected key=value.`);
    }
    const key = entry.slice(0, eq).trim();
    const val = entry.slice(eq + 1);
    setNestedValue(input, key, parseScalarValue(val));
  }

  for (const entry of options.setJsonEntries ?? []) {
    const eq = entry.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid --set-json entry "${entry}". Expected key=<json>.`);
    }
    const key = entry.slice(0, eq).trim();
    const rawVal = entry.slice(eq + 1);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawVal);
    } catch {
      throw new Error(`Invalid JSON value in --set-json "${entry}".`);
    }
    setNestedValue(input, key, parsed);
  }

  return input;
}
