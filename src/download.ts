import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ALLOWED_REDIRECT_SUFFIXES = [
  ".public.blob.vercel-storage.com",
  ".private.blob.vercel-storage.com",
  ".blob.vercel-storage.com",
  ".r2.cloudflarestorage.com",
  ".tryleap.ai",
];

const DEFAULT_MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024; // 500 MiB (supports 4K video)
const DOWNLOAD_TIMEOUT_MS = 180_000;

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/mp4": "m4a",
  "model/gltf-binary": "glb",
  "application/octet-stream": "bin",
};

function isAllowedInitialUrl(rawUrl: string, apiOrigin: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Refused invalid output URL: "${rawUrl}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Refused output URL with embedded credentials.");
  }
  if (parsed.origin !== apiOrigin) {
    throw new Error(`Refused output URL from unexpected origin "${parsed.origin}" (expected "${apiOrigin}").`);
  }
  return parsed;
}

function isAllowedRedirectTarget(location: string, currentUrl: URL, apiOrigin: string): URL {
  let target: URL;
  try {
    target = new URL(location, currentUrl);
  } catch {
    throw new Error("Refused malformed redirect URL during output download.");
  }
  if (target.username || target.password) {
    throw new Error("Refused redirect URL with embedded credentials.");
  }
  if (target.origin === apiOrigin) {
    return target;
  }
  if (target.protocol !== "https:") {
    throw new Error(`Refused non-HTTPS redirect during output download ("${target.protocol}").`);
  }
  const host = target.hostname.toLowerCase();
  if (!ALLOWED_REDIRECT_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new Error(`Refused redirect to untrusted host "${target.hostname}" during output download.`);
  }
  return target;
}

export function extensionForContentType(contentType: string | null, fallbackUrl?: string): string {
  const normalized = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized && CONTENT_TYPE_EXTENSIONS[normalized]) {
    return CONTENT_TYPE_EXTENSIONS[normalized]!;
  }
  if (fallbackUrl) {
    try {
      const ext = path.extname(new URL(fallbackUrl).pathname).replace(/^\./, "").toLowerCase();
      if (/^[a-z0-9]{2,5}$/.test(ext)) {
        return ext;
      }
    } catch {
      // Ignore fallback URL parse errors
    }
  }
  return "bin";
}

function sanitizeFileSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "").slice(0, 64);
  return cleaned || "output";
}

function lstatSafe(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Validate --out BEFORE quoting or spending so obvious path errors (existing file, dangling symlink,
 * non-directory parent, empty path, or colliding multi-output filename) fail with $0 spent.
 */
export function preflightOutputPath(params: {
  outPath: string;
  force: boolean;
  expectedCount?: number;
}): void {
  const trimmed = params.outPath.trim();
  if (!trimmed) {
    throw new Error("--out path cannot be empty (no credit was spent).");
  }
  const resolvedOut = path.resolve(trimmed);
  const trailingDir = trimmed.endsWith(path.sep) || trimmed.endsWith("/");
  const existing = lstatSafe(resolvedOut);

  if (trailingDir) {
    if (existing && !existing.isDirectory()) {
      throw new Error(`--out "${resolvedOut}" ends with a directory separator but is not a directory (no credit was spent).`);
    }
    return;
  }

  if (existing) {
    if (existing.isDirectory()) {
      return;
    }
    // Catches regular files AND dangling symlinks
    if (!params.force) {
      throw new Error(
        `Refusing to overwrite existing path "${resolvedOut}". Pass --force to overwrite (no credit was spent).`,
      );
    }
  }

  // Verify parent path is not blocked by a regular file
  const parentDir = path.dirname(resolvedOut);
  const parentStat = lstatSafe(parentDir);
  if (parentStat && !parentStat.isDirectory()) {
    throw new Error(`Invalid --out parent "${parentDir}": not a directory (no credit was spent).`);
  }

  const count = params.expectedCount ?? 1;
  if (count > 1 && !params.force) {
    const parsed = path.parse(resolvedOut);
    for (let i = 0; i < count; i += 1) {
      const candidate = path.join(parsed.dir, `${parsed.name}-${i}${parsed.ext}`);
      if (lstatSafe(candidate)) {
        throw new Error(
          `Refusing to overwrite existing path "${candidate}". Pass --force to overwrite (no credit was spent).`,
        );
      }
    }
  }
}

export interface DownloadResult {
  path: string;
  bytes: number;
  contentType: string;
}

/**
 * Download a Leap output URL safely to disk without forwarding any API credentials:
 * - Validates initial URL against Leap's exact API origin.
 * - Uses redirect: "manual" and follows at most 1 validated HTTPS hop.
 * - Always streams into a temporary file first so Ctrl-C or errors never leave a partial target file.
 * - Moves atomically into place without overwriting unless force is true.
 */
export async function downloadOutputToFile(params: {
  url: string;
  outPath: string;
  baseUrl: string;
  generationId: string;
  index: number;
  multiple: boolean;
  force: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<DownloadResult> {
  const apiOrigin = new URL(params.baseUrl).origin;
  const maxBytes = params.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  const timeoutMs = params.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const fetchImpl = params.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const firstUrl = isAllowedInitialUrl(params.url, apiOrigin);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Download timed out after ${timeoutMs} ms`)), timeoutMs);
  timer.unref?.();

  let tempPath: string | null = null;
  let fd: number | null = null;

  try {
    let response = await fetchImpl(firstUrl.toString(), {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      void response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`Output download returned HTTP ${response.status} without a Location header.`);
      }
      const nextUrl = isAllowedRedirectTarget(location, firstUrl, apiOrigin);
      response = await fetchImpl(nextUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        throw new Error("Refused second redirect during output download.");
      }
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Failed to download output: HTTP ${response.status}.`);
    }

    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    if (contentType.toLowerCase().includes("text/html")) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Refused HTML response when downloading media output.");
    }

    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Output size (${declaredLength} bytes) exceeds download limit (${maxBytes} bytes).`);
    }

    const ext = extensionForContentType(contentType, params.url);
    const targetPath = resolveTargetFilePath({
      outPath: params.outPath,
      generationId: params.generationId,
      index: params.index,
      ext,
      multiple: params.multiple,
    });

    const parentDir = path.dirname(targetPath);
    fs.mkdirSync(parentDir, { recursive: true });

    if (!params.force && lstatSafe(targetPath)) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Refusing to overwrite existing path "${targetPath}". Pass --force to overwrite.`);
    }

    // Always stream into a hidden temp file so interruptions/errors never leave a partial file at targetPath.
    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    tempPath = path.join(parentDir, `.leap-dl-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
    fd = fs.openSync(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o644);

    let totalBytes = 0;
    const reader = response.body?.getReader();
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Output stream exceeded download limit (${maxBytes} bytes).`);
          }
          fs.writeSync(fd, value);
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      totalBytes = buf.byteLength;
      if (totalBytes > maxBytes) {
        throw new Error(`Output size (${totalBytes} bytes) exceeds download limit (${maxBytes} bytes).`);
      }
      fs.writeSync(fd, buf);
    }

    fs.closeSync(fd);
    fd = null;

    const activeTempPath = tempPath;
    if (params.force) {
      fs.renameSync(activeTempPath, targetPath);
      tempPath = null;
    } else {
      // Atomic no-overwrite publish: link(temp, target) fails with EEXIST if target appeared concurrently.
      try {
        fs.linkSync(activeTempPath, targetPath);
        fs.unlinkSync(activeTempPath);
        tempPath = null;
      } catch (linkErr) {
        const code = (linkErr as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          throw new Error(`Refusing to overwrite existing path "${targetPath}". Pass --force to overwrite.`);
        }
        if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "ENOSYS") {
          if (lstatSafe(targetPath)) {
            throw new Error(`Refusing to overwrite existing path "${targetPath}". Pass --force to overwrite.`);
          }
          fs.renameSync(activeTempPath, targetPath);
          tempPath = null;
        } else {
          throw linkErr;
        }
      }
    }

    return {
      path: targetPath,
      bytes: totalBytes,
      contentType: contentType.split(";")[0]?.trim() ?? "application/octet-stream",
    };
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore cleanup error
      }
    }
    if (tempPath) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Ignore cleanup error
      }
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function resolveTargetFilePath(params: {
  outPath: string;
  generationId: string;
  index: number;
  ext: string;
  multiple: boolean;
}): string {
  const resolvedOut = path.resolve(params.outPath);
  const safeId = sanitizeFileSegment(params.generationId);
  const safeExt = /^[a-z0-9]{1,8}$/.test(params.ext) ? params.ext : "bin";

  let isDir = params.outPath.endsWith(path.sep) || params.outPath.endsWith("/");
  if (!isDir) {
    try {
      isDir = fs.statSync(resolvedOut).isDirectory();
    } catch {
      isDir = false;
    }
  }

  if (isDir) {
    const fileName = `${safeId}-${params.index}.${safeExt}`;
    const candidate = path.resolve(resolvedOut, fileName);
    if (!candidate.startsWith(resolvedOut + path.sep)) {
      throw new Error("Refused output path outside target directory.");
    }
    return candidate;
  }

  if (params.multiple) {
    const dir = path.dirname(resolvedOut);
    const parsed = path.parse(resolvedOut);
    const ext = parsed.ext || `.${safeExt}`;
    return path.join(dir, `${parsed.name}-${params.index}${ext}`);
  }

  return resolvedOut;
}
