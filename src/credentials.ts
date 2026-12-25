import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_BASE_URL = "https://api.tryleap.ai";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const LEAP_KEY_PATTERN = /leap_[A-Za-z0-9_-]{8,}/g;

export interface ResolvedCredentials {
  apiKey: string | null;
  source: "env" | "file" | "none";
  configPath: string;
}

export function getConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.LEAP_CONFIG_DIR && env.LEAP_CONFIG_DIR.trim()) {
    return path.resolve(env.LEAP_CONFIG_DIR.trim());
  }
  if (process.platform === "win32" && env.APPDATA) {
    return path.join(env.APPDATA, "leap");
  }
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()) {
    return path.join(env.XDG_CONFIG_HOME.trim(), "leap");
  }
  return path.join(os.homedir(), ".config", "leap");
}

export function getCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getConfigDir(env), "credentials.json");
}

function assertNotSymlink(targetPath: string, label: string): fs.Stats | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to use symlinked ${label}: ${targetPath}`);
  }
  return stat;
}

function assertSafeDirPermissions(dirPath: string, stat: fs.Stats): void {
  if (!stat.isDirectory()) {
    throw new Error(`Config path is not a directory: ${dirPath}`);
  }
  if (process.platform !== "win32" && (stat.mode & 0o022) !== 0) {
    throw new Error(
      `Refusing to use config directory ${dirPath} because it is writable by group or others (${(stat.mode & 0o777).toString(8)}). Fix with: chmod 700 "${dirPath}"`,
    );
  }
}

export function readStoredApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = getConfigDir(env);
  const filePath = getCredentialsPath(env);

  const dirStat = assertNotSymlink(dir, "config directory");
  if (dirStat) {
    assertSafeDirPermissions(dir, dirStat);
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to read symlinked credentials file: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Credentials path is not a regular file: ${filePath}`);
  }
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(
      `Refusing to read credentials file ${filePath} because its permissions are too open (${(stat.mode & 0o777).toString(8)}). Fix with: chmod 600 "${filePath}"`,
    );
  }
  if (stat.size > 64 * 1024) {
    throw new Error(`Credentials file is unexpectedly large: ${filePath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    throw new Error(`Credentials file is not valid JSON: ${filePath}`);
  }
  const key =
    parsed && typeof parsed === "object" && "apiKey" in parsed && typeof (parsed as { apiKey: unknown }).apiKey === "string"
      ? (parsed as { apiKey: string }).apiKey.trim()
      : "";
  return key || null;
}

export function saveApiKey(rawKey: string, env: NodeJS.ProcessEnv = process.env): string {
  const apiKey = rawKey.trim();
  if (!apiKey) {
    throw new Error("API key cannot be empty.");
  }
  if (/[\u0000-\u001F\u007F]/.test(apiKey)) {
    throw new Error("API key cannot contain newline or control characters.");
  }

  const dir = getConfigDir(env);
  const filePath = getCredentialsPath(env);

  const existingDir = assertNotSymlink(dir, "config directory");
  if (existingDir) {
    assertSafeDirPermissions(dir, existingDir);
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      fs.chmodSync(dir, 0o700);
    }
  }
  assertNotSymlink(filePath, "credentials file");

  const tempPath = path.join(dir, `.credentials.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const payload = JSON.stringify({ apiKey, updatedAt: new Date().toISOString() }, null, 2) + "\n";

  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);

  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, flags, 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (process.platform !== "win32") {
      fs.chmodSync(tempPath, 0o600);
    }
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during cleanup
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }

  return filePath;
}

export function removeApiKey(env: NodeJS.ProcessEnv = process.env): { removed: boolean; configPath: string } {
  const dir = getConfigDir(env);
  const filePath = getCredentialsPath(env);
  assertNotSymlink(dir, "config directory");
  assertNotSymlink(filePath, "credentials file");
  try {
    fs.unlinkSync(filePath);
    return { removed: true, configPath: filePath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { removed: false, configPath: filePath };
    }
    throw err;
  }
}

export function resolveCredentials(env: NodeJS.ProcessEnv = process.env): ResolvedCredentials {
  const configPath = getCredentialsPath(env);
  const rawEnvKey = typeof env.LEAP_API_KEY === "string" ? env.LEAP_API_KEY.trim() : "";
  if (rawEnvKey) {
    if (/[\u0000-\u001F\u007F]/.test(rawEnvKey)) {
      throw new Error("LEAP_API_KEY contains invalid control characters.");
    }
    return { apiKey: rawEnvKey, source: "env", configPath };
  }
  const fileKey = readStoredApiKey(env);
  if (fileKey) {
    if (/[\u0000-\u001F\u007F]/.test(fileKey)) {
      throw new Error(`Stored API key in ${configPath} contains invalid control characters.`);
    }
    return { apiKey: fileKey, source: "file", configPath };
  }
  return { apiKey: null, source: "none", configPath };
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 10) {
    return "****";
  }
  const prefix = trimmed.slice(0, Math.min(6, trimmed.length - 4));
  const suffix = trimmed.slice(-4);
  return `${prefix}****${suffix}`;
}

export function redactSecret(text: string, apiKey: string | null): string {
  let out = text;
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join("[REDACTED_API_KEY]");
  }
  out = out.replace(LEAP_KEY_PATTERN, "[REDACTED_API_KEY]");
  return out;
}

export function resolveBaseUrl(raw?: string): string {
  const candidate = (raw ?? "").trim() || DEFAULT_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid LEAP_API_BASE_URL: "${candidate}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("LEAP_API_BASE_URL must not contain embedded credentials.");
  }
  if (parsed.protocol === "https:") {
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  }
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  }
  throw new Error(
    `Refusing insecure LEAP_API_BASE_URL "${candidate}". Use https:// (plain http:// is allowed only for localhost/127.0.0.1 testing).`,
  );
}
