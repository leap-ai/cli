import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  Leap,
  LeapError,
  LeapGenerationError,
  LeapTimeoutError,
  type BatchCreateRequest,
  type Generation,
  type ImageContentType,
  type MediaContentType,
} from "@leap-ai/sdk";
import {
  maskApiKey,
  redactSecret,
  removeApiKey,
  resolveBaseUrl,
  resolveCredentials,
  saveApiKey,
} from "./credentials.js";
import { downloadOutputToFile, preflightOutputPath } from "./download.js";
import { buildModelInput, readJsonFileBounded } from "./input.js";
import { formatNanoUsd, parseUsdToNano, sumNanoUsd } from "./money.js";
import { authorizeSpend, SpendPolicyError } from "./spend.js";

export const CLI_VERSION = "1.0.1";

export const FLAGSHIP_MODELS = new Set([
  "google/nano-banana-3",
  "black-forest-labs/flux-3.1-image",
  "black-forest-labs/flux-3.1-fast",
  "openai/gpt-image-2.5-sunburst",
  "kling/kling-4.0",
  "alibaba/happy-wan-prime",
  "black-forest-labs/flux-3-max-video",
  "google/veo-3.1-fast",
  "elevenlabs/eleven-v4",
  "elevenlabs/eleven-v4-turbo",
  "elevenlabs/eleven-music-v2.5",
  "elevenlabs/sound-effects-v3",
  "meshy/meshy-7.5-text",
  "meshy/meshy-7.5",
  "tencent/hunyuan3d-3.6-text",
  "tencent/hunyuan3d-3.6",
]);

const FORBIDDEN_SECRET_LONG_FLAGS = new Set(["--api-key", "--key", "--token"]);
const IMAGE_CONTENT_TYPES = new Set<ImageContentType>(["image/png", "image/jpeg", "image/webp"]);
const MEDIA_CONTENT_TYPES = new Set<MediaContentType>([
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/mp4",
  "audio/x-m4a",
]);
const EXT_TO_CONTENT_TYPE: Record<string, ImageContentType | MediaContentType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/x-m4a",
};

const MAX_IMAGE_UPLOAD_BYTES = 4 * 1024 * 1024; // 4 MiB
const MAX_AUDIO_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MiB
const MAX_VIDEO_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB
const MAX_BATCH_ITEMS = 50;

const ANSI_ESCAPE_RE = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/g;

export interface CliIo {
  env?: NodeJS.ProcessEnv;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  isInteractive?: boolean;
  promptConfirm?: (question: string) => Promise<boolean>;
  readSecret?: (prompt: string) => Promise<string>;
  readStdin?: () => Promise<string>;
  fetchImpl?: typeof globalThis.fetch;
}

interface FlagSpec {
  type: "boolean" | "string" | "string[]";
  short?: string;
}

interface ParsedArgs {
  positionals: string[];
  booleans: Record<string, boolean>;
  strings: Record<string, string>;
  arrays: Record<string, string[]>;
}

/**
 * Scan every argument before dispatching so API key flags are rejected immediately across all
 * commands without ever echoing their values back into logs.
 */
function assertNoSecretFlagsInArgv(argv: string[]): void {
  for (const token of argv) {
    if (token === "--") break;
    if (!token.startsWith("-") || token === "-") continue;
    const eqIndex = token.indexOf("=");
    const flagPart = eqIndex === -1 ? token : token.slice(0, eqIndex);
    if (
      FORBIDDEN_SECRET_LONG_FLAGS.has(flagPart) ||
      flagPart === "-k" ||
      (flagPart.startsWith("-k") && !flagPart.startsWith("--"))
    ) {
      throw new Error(
        'Refused API key flag: never pass API keys on the command line (they leak in process lists and shell history). Set LEAP_API_KEY or run "leap auth login".',
      );
    }
  }
}

function parseCommandArgs(args: string[], baseSpecs: Record<string, FlagSpec>): ParsedArgs {
  const specs: Record<string, FlagSpec> = {
    "--help": { type: "boolean", short: "-h" },
    ...baseSpecs,
  };
  const shortToLong = new Map<string, string>();
  const allFlagNames = new Set<string>();
  for (const [longName, spec] of Object.entries(specs)) {
    allFlagNames.add(longName);
    if (spec.short) {
      shortToLong.set(spec.short, longName);
      allFlagNames.add(spec.short);
    }
  }

  const out: ParsedArgs = {
    positionals: [],
    booleans: {},
    strings: {},
    arrays: {},
  };
  const seenSingleStrings = new Set<string>();

  let positionalOnly = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (positionalOnly) {
      out.positionals.push(token);
      continue;
    }
    if (token === "--") {
      positionalOnly = true;
      continue;
    }
    if (!token.startsWith("-") || token === "-") {
      out.positionals.push(token);
      continue;
    }

    let flagName = token;
    let inlineValue: string | undefined;
    const eqIndex = token.indexOf("=");
    if (eqIndex !== -1) {
      flagName = token.slice(0, eqIndex);
      inlineValue = token.slice(eqIndex + 1);
    }

    const canonical = shortToLong.get(flagName) ?? flagName;
    const spec = specs[canonical];
    if (!spec) {
      const safeName =
        !flagName.startsWith("--") && flagName.length > 2
          ? flagName.slice(0, 2)
          : flagName.length <= 32
            ? flagName
            : `${flagName.slice(0, 29)}...`;
      throw new Error(`Unknown flag "${safeName}". Run with --help to see supported flags.`);
    }

    if (spec.type === "boolean") {
      if (inlineValue !== undefined) {
        throw new Error(`Flag "${canonical}" does not take a value.`);
      }
      out.booleans[canonical] = true;
      continue;
    }

    let val: string;
    if (inlineValue !== undefined) {
      val = inlineValue;
    } else {
      const next = args[i + 1];
      if (next === undefined) {
        throw new Error(`Flag "${canonical}" requires a value.`);
      }
      const nextFlagPart = next.includes("=") ? next.slice(0, next.indexOf("=")) : next;
      if (next.startsWith("--") || allFlagNames.has(nextFlagPart)) {
        const displayNext = nextFlagPart.length <= 32 ? nextFlagPart : `${nextFlagPart.slice(0, 29)}...`;
        throw new Error(
          `Flag "${canonical}" requires a value, but received flag "${displayNext}". Pass ${canonical}="..." if you intended a literal value starting with "-".`,
        );
      }
      i += 1;
      val = next;
    }

    if (spec.type === "string[]") {
      out.arrays[canonical] = out.arrays[canonical] ?? [];
      out.arrays[canonical]!.push(val);
    } else {
      if (seenSingleStrings.has(canonical)) {
        throw new Error(`Duplicate flag "${canonical}" is not allowed.`);
      }
      seenSingleStrings.add(canonical);
      out.strings[canonical] = val;
    }
  }

  return out;
}

function validateIdempotencyKey(raw: string | undefined): string {
  if (raw === undefined) {
    return crypto.randomUUID();
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed) || trimmed.length > 128) {
    throw new Error("Invalid --idempotency-key value: must be a non-empty string up to 128 characters.");
  }
  return trimmed;
}

function defaultPromptConfirm(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    rl.on("SIGINT", () => {
      rl.close();
      finish(false);
    });
    rl.on("close", () => {
      finish(false);
    });
    rl.question(question, (answer) => {
      rl.close();
      const normalized = answer.trim().toLowerCase();
      finish(normalized === "y" || normalized === "yes");
    });
  });
}

function defaultReadSecret(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error("Interactive login requires a TTY. For scripts, pipe the key with: leap auth login --stdin"));
      return;
    }
    process.stderr.write(prompt);
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    let buffer = "";
    let inEscapeSeq = false;

    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    };

    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const ch of text) {
        if (inEscapeSeq) {
          // Consume ANSI CSI sequences (such as arrow keys) until final byte 0x40..0x7E
          const code = ch.charCodeAt(0);
          if (code >= 0x40 && code <= 0x7e) {
            inEscapeSeq = false;
          }
          continue;
        }
        if (ch === "\u001B") {
          inEscapeSeq = true;
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stderr.write("\n");
          resolve(buffer);
          return;
        }
        if (ch === "\u0003" || ch === "\u0004") {
          cleanup();
          process.stderr.write("\n");
          reject(new Error("Canceled."));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          buffer = buffer.slice(0, -1);
          continue;
        }
        if (ch.charCodeAt(0) < 0x20) {
          continue;
        }
        buffer += ch;
      }
    };

    stdin.on("data", onData);
  });
}

function defaultReadStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    const MAX_STDIN_BYTES = 16 * 1024;
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
      if (Buffer.byteLength(data, "utf8") > MAX_STDIN_BYTES) {
        reject(new Error("Stdin input is too large for an API key."));
      }
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

function createSdkClient(params: {
  apiKey: string | null;
  baseUrl: string;
  fetchImpl?: typeof globalThis.fetch;
  maxRetries?: number;
}): Leap {
  return new Leap({
    apiKey: params.apiKey,
    baseUrl: params.baseUrl,
    fetch: params.fetchImpl,
    maxRetries: params.maxRetries,
    userAgent: `@leap-ai/cli/${CLI_VERSION}`,
  });
}

function requireApiKey(env: NodeJS.ProcessEnv): string {
  const creds = resolveCredentials(env);
  if (!creds.apiKey) {
    throw new Error(
      'No Leap API key found. Set LEAP_API_KEY or run "leap auth login". Create a key at https://app.tryleap.ai/go/api',
    );
  }
  return creds.apiKey;
}

function parsePositiveSeconds(raw: string | undefined, fallbackSeconds: number, flagName: string): number {
  if (raw === undefined) return fallbackSeconds;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0 || num > 3600) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected seconds between 1 and 3600.`);
  }
  return Math.floor(num);
}

function formatModelPrice(model: { pricing?: { usd?: string; unit?: string } }): string {
  if (!model.pricing?.usd) return "see schema";
  return model.pricing.unit ? `$${model.pricing.usd}/${model.pricing.unit}` : `$${model.pricing.usd}`;
}

function printMainHelp(writeOut: (s: string) => void): void {
  writeOut(`leap ${CLI_VERSION} — Official CLI for the Leap API

Usage:
  leap <command> [options]

Commands (read-only, no credit spent):
  models list                 List public Leap models (--modality, --search, --flagship)
  models info <creator/name>  Show pricing, required fields, and schema for a model
  quote <model>               Check the exact USD price for an input (free)
  credits                     Show your Leap workspace balance
  status <generation_id>      Check a generation (--wait, --out)
  wait <generation_id>        Wait for a generation to finish (--out)
  cancel <generation_id>      Cancel a queued or running generation
  download <generation_id>    Download output files safely (--out, --index, --all, --force)
  upload <file>               Upload an image, video, or audio file and return its file_... ID
  auth status|login|logout    Manage your local Leap API key (never pass keys as flags)

Commands (paid, quote-first with spend limits):
  generate <model>            Quote, confirm, run a model, and optionally download (--out)
  batch create --file <path>  Quote every request, confirm total cost, and create a batch
  batch status <batch_id>     Check batch progress (--wait)

Spend safety:
  Interactive runs always show the price and ask [y/N] before spending.
  Scripts and non-interactive runs require BOTH --yes AND --max-usd <amount>.
  Use --dry-run to inspect the price without spending. Failed runs cost $0.

Examples:
  leap models list --flagship
  leap models info google/nano-banana-3
  leap quote google/nano-banana-3 --prompt "Swiss alpine lake at dawn" --aspect-ratio 16:9
  leap generate google/nano-banana-3 --prompt "Swiss alpine lake at dawn" --aspect-ratio 16:9 --out lake.png
  leap generate kling/kling-4.0 --prompt "Ocean waves at sunset" --duration 5 --yes --max-usd 2.50 --out clip.mp4

Docs: https://www.tryleap.ai/docs
`);
}

function printSubcommandHelp(command: string, writeOut: (s: string) => void): void {
  const map: Record<string, string> = {
    models: `Usage:
  leap models list [--modality image|video|audio|3d] [--search <text>] [--flagship] [--json]
  leap models info <creator/name> [--json]
`,
    auth: `Usage:
  leap auth status [--verify] [--json]
  leap auth login [--stdin] [--json]
  leap auth logout [--json]
`,
    credits: `Usage:
  leap credits [--json]
`,
    quote: `Usage:
  leap quote <creator/name> [--prompt "..."] [--aspect-ratio 16:9] [--duration 5] [--resolution 1080p]
    [--input '<json>'] [--input-file <path>] [--set key=value] [--set-json key=<json>] [--json]
`,
    generate: `Usage:
  leap generate <creator/name> [--prompt "..."] [--aspect-ratio 16:9] [--duration 5] [--resolution 1080p]
    [--input '<json>'] [--input-file <path>] [--set key=value] [--set-json key=<json>]
    [--out <path>] [--force] [--yes --max-usd <amount>] [--dry-run] [--no-wait]
    [--timeout <seconds>] [--idempotency-key <key>] [--json]
`,
    batch: `Usage:
  leap batch create --file <requests.json> [--yes --max-usd <amount>] [--dry-run] [--idempotency-key <key>] [--json]
  leap batch status <batch_id> [--wait] [--timeout <seconds>] [--json]
`,
    status: `Usage:
  leap status <generation_id> [--wait] [--timeout <seconds>] [--out <path>] [--force] [--json]
`,
    wait: `Usage:
  leap wait <generation_id> [--timeout <seconds>] [--out <path>] [--force] [--json]
`,
    cancel: `Usage:
  leap cancel <generation_id> [--json]
`,
    download: `Usage:
  leap download <generation_id> --out <path> [--index <n>] [--all] [--force] [--json]
`,
    upload: `Usage:
  leap upload <file-path> [--content-type <mime>] [--json]
`,
  };
  writeOut(map[command] ?? "");
}

async function handleModels(
  args: string[],
  baseUrl: string,
  writeOut: (s: string) => void,
  fetchImpl?: typeof globalThis.fetch,
): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    printSubcommandHelp("models", writeOut);
    return 0;
  }

  const client = createSdkClient({ apiKey: null, baseUrl, fetchImpl });

  if (sub === "list") {
    const parsed = parseCommandArgs(args.slice(1), {
      "--modality": { type: "string", short: "-m" },
      "--search": { type: "string", short: "-s" },
      "--flagship": { type: "boolean" },
      "--json": { type: "boolean" },
    });
    if (parsed.booleans["--help"]) {
      printSubcommandHelp("models", writeOut);
      return 0;
    }
    if (parsed.positionals.length > 0) {
      throw new Error('Unexpected positional argument for "leap models list".');
    }

    const res = await client.publicModels.list();
    let models = res.data;

    if (parsed.booleans["--flagship"]) {
      models = models.filter((m) => FLAGSHIP_MODELS.has(m.id));
    }
    if (parsed.strings["--modality"]) {
      const want = parsed.strings["--modality"].trim().toLowerCase();
      models = models.filter((m) => String(m.modality).toLowerCase() === want);
    }
    if (parsed.strings["--search"]) {
      const q = parsed.strings["--search"].trim().toLowerCase();
      models = models.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          (m.description ?? "").toLowerCase().includes(q),
      );
    }

    if (parsed.booleans["--json"]) {
      writeOut(JSON.stringify({ data: models, count: models.length }, null, 2) + "\n");
      return 0;
    }

    if (models.length === 0) {
      writeOut("No matching models found.\n");
      return 0;
    }

    for (const m of models) {
      const tag = FLAGSHIP_MODELS.has(m.id) ? " [flagship]" : "";
      writeOut(`${m.id.padEnd(40)} ${String(m.modality).padEnd(8)} ${formatModelPrice(m).padEnd(16)} ${m.name}${tag}\n`);
    }
    writeOut(`\n${models.length} model(s). Run "leap models info <creator/name>" for exact input fields.\n`);
    return 0;
  }

  if (sub === "info") {
    const parsed = parseCommandArgs(args.slice(1), {
      "--json": { type: "boolean" },
    });
    if (parsed.booleans["--help"]) {
      printSubcommandHelp("models", writeOut);
      return 0;
    }
    const modelId = parsed.positionals[0];
    if (!modelId || parsed.positionals.length > 1) {
      throw new Error("Usage: leap models info <creator/name> [--json]");
    }
    const model = await client.publicModels.retrieve(modelId);
    if (parsed.booleans["--json"]) {
      writeOut(JSON.stringify(model, null, 2) + "\n");
      return 0;
    }
    writeOut(`${model.id} — ${model.name}\n`);
    writeOut(`Modality: ${model.modality}\n`);
    writeOut(`Price:    ${formatModelPrice(model)}\n`);
    if (model.description) {
      writeOut(`Summary:  ${model.description}\n`);
    }
    const schema = model.input_schema as {
      required?: string[];
      properties?: Record<string, { type?: string; enum?: unknown[]; default?: unknown; description?: string }>;
    };
    const required = new Set(schema?.required ?? []);
    const props = schema?.properties ?? {};
    const keys = Object.keys(props);
    if (keys.length > 0) {
      writeOut("\nInput fields:\n");
      for (const key of keys) {
        const prop = props[key]!;
        const reqLabel = required.has(key) ? "required" : "optional";
        const typeLabel = prop.type ?? "any";
        const enumLabel = Array.isArray(prop.enum) ? ` [${prop.enum.join(", ")}]` : "";
        const defLabel = prop.default !== undefined && prop.default !== null ? ` (default: ${JSON.stringify(prop.default)})` : "";
        writeOut(`  - ${key} (${typeLabel}, ${reqLabel})${enumLabel}${defLabel}\n`);
      }
    }
    return 0;
  }

  throw new Error('Unknown subcommand for "leap models". Use "list" or "info".');
}

async function handleAuth(
  args: string[],
  env: NodeJS.ProcessEnv,
  baseUrl: string,
  io: {
    writeOut: (s: string) => void;
    writeErr: (s: string) => void;
    isInteractive: boolean;
    readSecret: (prompt: string) => Promise<string>;
    readStdin: () => Promise<string>;
    fetchImpl?: typeof globalThis.fetch;
    onActiveApiKey: (key: string | null) => void;
  },
): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    printSubcommandHelp("auth", io.writeOut);
    return 0;
  }

  if (sub === "status") {
    const parsed = parseCommandArgs(args.slice(1), {
      "--verify": { type: "boolean" },
      "--json": { type: "boolean" },
    });
    if (parsed.booleans["--help"]) {
      printSubcommandHelp("auth", io.writeOut);
      return 0;
    }
    if (parsed.positionals.length > 0) {
      throw new Error('Unexpected positional argument for "leap auth status".');
    }
    const creds = resolveCredentials(env);
    io.onActiveApiKey(creds.apiKey);

    let verified: boolean | null = null;
    let availableUsd: string | null = null;
    let heldUsd: string | null = null;
    if (parsed.booleans["--verify"] && creds.apiKey) {
      const client = createSdkClient({ apiKey: creds.apiKey, baseUrl, fetchImpl: io.fetchImpl });
      const credits = await client.credits.retrieve();
      verified = true;
      availableUsd = credits.available_usd;
      heldUsd = credits.held_usd;
    }

    const payload = {
      authenticated: Boolean(creds.apiKey),
      source: creds.source,
      keyPreview: creds.apiKey ? maskApiKey(creds.apiKey) : null,
      configPath: creds.configPath,
      ...(verified !== null ? { verified, available_usd: availableUsd, held_usd: heldUsd } : {}),
    };

    if (parsed.booleans["--json"]) {
      io.writeOut(JSON.stringify(payload, null, 2) + "\n");
      return 0;
    }
    if (!creds.apiKey) {
      io.writeOut(`Not signed in. Set LEAP_API_KEY or run "leap auth login".\nConfig path: ${creds.configPath}\n`);
      return 0;
    }
    io.writeOut(`Signed in (${creds.source}): ${maskApiKey(creds.apiKey)}\n`);
    if (creds.source === "file") {
      io.writeOut(`Config path: ${creds.configPath}\n`);
    }
    if (verified) {
      io.writeOut(`Verified balance: $${availableUsd} USD available ($${heldUsd} USD held)\n`);
    }
    return 0;
  }

  if (sub === "login") {
    const parsed = parseCommandArgs(args.slice(1), {
      "--stdin": { type: "boolean" },
      "--json": { type: "boolean" },
    });
    if (parsed.booleans["--help"]) {
      printSubcommandHelp("auth", io.writeOut);
      return 0;
    }
    if (parsed.positionals.length > 0) {
      throw new Error(
        'Do not pass API keys as positional arguments (they leak in shell history). Run "leap auth login" or pipe via "leap auth login --stdin".',
      );
    }

    let rawKey: string;
    if (parsed.booleans["--stdin"]) {
      rawKey = await io.readStdin();
    } else if (io.isInteractive) {
      rawKey = await io.readSecret("Paste your Leap API key (input hidden): ");
    } else {
      throw new Error('Non-interactive login requires --stdin (for example: printf "%s" "$KEY" | leap auth login --stdin).');
    }
    io.onActiveApiKey(rawKey.trim() || null);

    const savedPath = saveApiKey(rawKey, env);
    if (parsed.booleans["--json"]) {
      io.writeOut(JSON.stringify({ saved: true, configPath: savedPath, keyPreview: maskApiKey(rawKey) }, null, 2) + "\n");
    } else {
      io.writeOut(`Saved Leap API key (${maskApiKey(rawKey)}) to ${savedPath} (mode 0600).\n`);
    }
    return 0;
  }

  if (sub === "logout") {
    const parsed = parseCommandArgs(args.slice(1), {
      "--json": { type: "boolean" },
    });
    if (parsed.booleans["--help"]) {
      printSubcommandHelp("auth", io.writeOut);
      return 0;
    }
    if (parsed.positionals.length > 0) {
      throw new Error('Unexpected positional argument for "leap auth logout".');
    }
    const result = removeApiKey(env);
    if (parsed.booleans["--json"]) {
      io.writeOut(JSON.stringify(result, null, 2) + "\n");
    } else if (result.removed) {
      io.writeOut(`Removed stored Leap API key at ${result.configPath}.\n`);
    } else {
      io.writeOut(`No stored Leap API key found at ${result.configPath}.\n`);
    }
    return 0;
  }

  throw new Error('Unknown subcommand for "leap auth". Use "status", "login", or "logout".');
}

async function downloadAllOutputs(params: {
  generation: Generation;
  outPath: string;
  baseUrl: string;
  force: boolean;
  index?: number;
  all?: boolean;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<Array<{ path: string; bytes: number; contentType: string }>> {
  const outputs = params.generation.output ?? [];
  if (outputs.length === 0) {
    throw new Error(`Generation ${params.generation.id} has no downloadable outputs (status: ${params.generation.status}).`);
  }

  let selectedIndices: number[];
  if (params.index !== undefined) {
    if (!Number.isInteger(params.index) || params.index < 0 || params.index >= outputs.length) {
      throw new Error(`Output index ${params.index} is out of range (0..${outputs.length - 1}).`);
    }
    selectedIndices = [params.index];
  } else if (params.all || outputs.length > 1) {
    selectedIndices = outputs.map((_, idx) => idx);
  } else {
    selectedIndices = [0];
  }

  const downloaded: Array<{ path: string; bytes: number; contentType: string }> = [];
  for (const idx of selectedIndices) {
    const item = outputs[idx]!;
    const res = await downloadOutputToFile({
      url: item.url,
      outPath: params.outPath,
      baseUrl: params.baseUrl,
      generationId: params.generation.id,
      index: idx,
      multiple: selectedIndices.length > 1,
      force: params.force,
      fetchImpl: params.fetchImpl,
    });
    downloaded.push(res);
  }
  return downloaded;
}

function summarizePrompt(input: Record<string, unknown>): string {
  if (typeof input.prompt === "string" && input.prompt.trim()) {
    const clean = input.prompt
      .replace(ANSI_ESCAPE_RE, "")
      .replace(CONTROL_CHAR_RE, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) return "(structured input)";
    return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
  }
  return "(structured input)";
}

function summarizeBatchStatuses(items: Generation[]): string {
  const counts: Record<string, number> = {};
  for (const item of items) {
    counts[item.status] = (counts[item.status] ?? 0) + 1;
  }
  return Object.entries(counts)
    .map(([status, count]) => `${count} ${status}`)
    .join(", ");
}

export async function runCli(argv: string[], io: CliIo = {}): Promise<{ exitCode: number }> {
  const env = io.env ?? process.env;
  const writeOut = io.stdout ?? ((s: string) => process.stdout.write(s));
  const writeErr = io.stderr ?? ((s: string) => process.stderr.write(s));
  const isInteractive = io.isInteractive ?? Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const promptConfirm = io.promptConfirm ?? defaultPromptConfirm;
  const readSecret = io.readSecret ?? defaultReadSecret;
  const readStdin = io.readStdin ?? defaultReadStdin;
  const fetchImpl = io.fetchImpl;

  let activeApiKey: string | null = null;
  try {
    // Reject API key flags anywhere in argv before dispatching to any subcommand.
    assertNoSecretFlagsInArgv(argv);

    const first = argv[0];
    if (!first || first === "--help" || first === "-h" || first === "help") {
      printMainHelp(writeOut);
      return { exitCode: 0 };
    }
    if (first === "--version" || first === "-v" || first === "version") {
      writeOut(`${CLI_VERSION}\n`);
      return { exitCode: 0 };
    }

    const baseUrl = resolveBaseUrl(env.LEAP_API_BASE_URL);

    if (first === "models") {
      const code = await handleModels(argv.slice(1), baseUrl, writeOut, fetchImpl);
      return { exitCode: code };
    }

    if (first === "auth") {
      const code = await handleAuth(argv.slice(1), env, baseUrl, {
        writeOut,
        writeErr,
        isInteractive,
        readSecret,
        readStdin,
        fetchImpl,
        onActiveApiKey: (key) => {
          activeApiKey = key;
        },
      });
      return { exitCode: code };
    }

    if (first === "credits") {
      const parsed = parseCommandArgs(argv.slice(1), { "--json": { type: "boolean" } });
      if (parsed.booleans["--help"]) {
        printSubcommandHelp("credits", writeOut);
        return { exitCode: 0 };
      }
      if (parsed.positionals.length > 0) {
        throw new Error('Unexpected positional argument for "leap credits".');
      }
      activeApiKey = requireApiKey(env);
      const client = createSdkClient({ apiKey: activeApiKey, baseUrl, fetchImpl });
      const credits = await client.credits.retrieve();
      if (parsed.booleans["--json"]) {
        writeOut(JSON.stringify(credits, null, 2) + "\n");
      } else {
        writeOut(`Available: $${credits.available_usd} USD\nHeld:      $${credits.held_usd} USD\n`);
      }
      return { exitCode: 0 };
    }

    if (first === "quote") {
      const parsed = parseCommandArgs(argv.slice(1), {
        "--prompt": { type: "string", short: "-p" },
        "--aspect-ratio": { type: "string" },
        "--duration": { type: "string" },
        "--resolution": { type: "string" },
        "--input": { type: "string" },
        "--input-file": { type: "string" },
        "--set": { type: "string[]" },
        "--set-json": { type: "string[]" },
        "--json": { type: "boolean" },
      });
      if (parsed.booleans["--help"]) {
        printSubcommandHelp("quote", writeOut);
        return { exitCode: 0 };
      }
      const model = parsed.positionals[0];
      if (!model || parsed.positionals.length > 1) {
        throw new Error('Usage: leap quote <creator/name> [--prompt "..."] [--set key=value] [--json]');
      }
      const input = buildModelInput({
        inputJson: parsed.strings["--input"],
        inputFile: parsed.strings["--input-file"],
        prompt: parsed.strings["--prompt"],
        aspectRatio: parsed.strings["--aspect-ratio"],
        duration: parsed.strings["--duration"],
        resolution: parsed.strings["--resolution"],
        setEntries: parsed.arrays["--set"],
        setJsonEntries: parsed.arrays["--set-json"],
      });

      activeApiKey = requireApiKey(env);
      const client = createSdkClient({ apiKey: activeApiKey, baseUrl, fetchImpl });
      const quote = await client.quotes.create({ model, input });
      const costNano = parseUsdToNano(quote.cost_usd, "API quote cost_usd");
      const holdNano = quote.hold_usd ? parseUsdToNano(quote.hold_usd, "API quote hold_usd") : costNano;

      if (parsed.booleans["--json"]) {
        writeOut(JSON.stringify({ model, input, quote }, null, 2) + "\n");
      } else {
        const holdNote = holdNano > costNano ? ` (temporary hold: $${formatNanoUsd(holdNano)} USD)` : "";
        writeOut(`Quoted price: $${formatNanoUsd(costNano)} USD${holdNote} on ${model} (free quote, $0 spent).\n`);
        if (quote.note) {
          writeOut(`Note: ${quote.note}\n`);
        }
      }
      return { exitCode: 0 };
    }

    if (first === "generate") {
      const parsed = parseCommandArgs(argv.slice(1), {
        "--prompt": { type: "string", short: "-p" },
        "--aspect-ratio": { type: "string" },
        "--duration": { type: "string" },
        "--resolution": { type: "string" },
        "--input": { type: "string" },
        "--input-file": { type: "string" },
        "--set": { type: "string[]" },
        "--set-json": { type: "string[]" },
        "--out": { type: "string", short: "-o" },
        "--force": { type: "boolean" },
        "--yes": { type: "boolean", short: "-y" },
        "--max-usd": { type: "string" },
        "--dry-run": { type: "boolean" },
        "--no-wait": { type: "boolean" },
        "--timeout": { type: "string" },
        "--idempotency-key": { type: "string" },
        "--json": { type: "boolean" },
      });
      if (parsed.booleans["--help"]) {
        printSubcommandHelp("generate", writeOut);
        return { exitCode: 0 };
      }
      const model = parsed.positionals[0];
      if (!model || parsed.positionals.length > 1) {
        throw new Error(
          'Usage: leap generate <creator/name> [--prompt "..."] [--out file.png] [--yes --max-usd 0.50] [--dry-run]',
        );
      }

      // Validate --max-usd, --timeout, --idempotency-key, input, and --out BEFORE any network call or spend
      if (parsed.strings["--max-usd"] !== undefined) {
        parseUsdToNano(parsed.strings["--max-usd"], "--max-usd");
      }
      const timeoutSeconds = parsePositiveSeconds(parsed.strings["--timeout"], 600, "--timeout");
      const idempotencyKey = validateIdempotencyKey(parsed.strings["--idempotency-key"]);

      const input = buildModelInput({
        inputJson: parsed.strings["--input"],
        inputFile: parsed.strings["--input-file"],
        prompt: parsed.strings["--prompt"],
        aspectRatio: parsed.strings["--aspect-ratio"],
        duration: parsed.strings["--duration"],
        resolution: parsed.strings["--resolution"],
        setEntries: parsed.arrays["--set"],
        setJsonEntries: parsed.arrays["--set-json"],
      });

      const genOutPath = parsed.strings["--out"];
      if (genOutPath !== undefined) {
        const expectedCount = typeof input.n === "number" && Number.isInteger(input.n) && input.n > 1 ? input.n : 1;
        preflightOutputPath({
          outPath: genOutPath,
          force: Boolean(parsed.booleans["--force"]),
          expectedCount,
        });
      }

      activeApiKey = requireApiKey(env);
      const client = createSdkClient({ apiKey: activeApiKey, baseUrl, fetchImpl });

      // Always fetch quote FIRST before spending anything
      const quote = await client.quotes.create({ model, input });
      const costNano = parseUsdToNano(quote.cost_usd, "API quote cost_usd");
      const holdNano = quote.hold_usd ? parseUsdToNano(quote.hold_usd, "API quote hold_usd") : costNano;
      const holdLine = holdNano > costNano ? `\nTemporary hold: up to $${formatNanoUsd(holdNano)} USD` : "";
      const noteLine = quote.note ? `\nNote: ${quote.note}` : "";

      const decision = await authorizeSpend({
        costNano,
        holdNano,
        summary: `Model: ${model}\nInput: ${summarizePrompt(input)}\nQuoted price: $${formatNanoUsd(costNano)} USD${holdLine}${noteLine}\nFailed runs cost $0.\n`,
        yes: Boolean(parsed.booleans["--yes"]),
        dryRun: Boolean(parsed.booleans["--dry-run"]),
        maxUsdRaw: parsed.strings["--max-usd"],
        isInteractive,
        promptConfirm,
        writeStderr: writeErr,
      });

      if (!decision.proceed) {
        if (decision.reason === "dry_run") {
          if (parsed.booleans["--json"]) {
            writeOut(JSON.stringify({ dryRun: true, model, input, quote }, null, 2) + "\n");
          } else {
            const holdNote = holdNano > costNano ? ` (temporary hold: $${decision.holdUsd} USD)` : "";
            writeOut(`Dry run: $${decision.costUsd} USD${holdNote} on ${model}. No credit was spent.\n`);
          }
          return { exitCode: 0 };
        }
        writeErr("Canceled. No credit was spent.\n");
        return { exitCode: 1 };
      }

      if (!parsed.booleans["--json"]) {
        writeErr(`Starting ${model} (idempotency-key: ${idempotencyKey})...\n`);
      }

      let generation: Generation;
      if (parsed.booleans["--no-wait"]) {
        // Return immediately without holding a 60s long-poll open.
        generation = await client.generations.create(
          { model, input },
          { idempotencyKey, timeoutMs: timeoutSeconds * 1000 },
        );
      } else {
        generation = await client.generations.run(
          { model, input },
          { idempotencyKey, timeoutMs: timeoutSeconds * 1000, throwOnFailure: true },
        );
      }

      let files: Array<{ path: string; bytes: number; contentType: string }> = [];
      if (genOutPath !== undefined && generation.status === "succeeded") {
        try {
          files = await downloadAllOutputs({
            generation,
            outPath: genOutPath,
            baseUrl,
            force: Boolean(parsed.booleans["--force"]),
            fetchImpl,
          });
        } catch (dlErr) {
          const reason = dlErr instanceof Error ? dlErr.message : String(dlErr);
          throw new Error(
            `Generation ${generation.id} succeeded, but saving output failed: ${reason} Recover with: leap download ${generation.id} --out "${genOutPath}"`,
          );
        }
      }

      if (parsed.booleans["--json"]) {
        writeOut(JSON.stringify({ idempotencyKey, generation, files }, null, 2) + "\n");
      } else {
        writeOut(`Generation: ${generation.id}\nStatus:     ${generation.status}\n`);
        if (generation.usage?.cost_usd) {
          writeOut(`Cost:       $${generation.usage.cost_usd} USD\n`);
        }
        for (const [idx, item] of (generation.output ?? []).entries()) {
          writeOut(`Output[${idx}]:  ${item.url}\n`);
        }
        for (const f of files) {
          writeOut(`Saved:      ${f.path} (${f.bytes} bytes)\n`);
        }
      }
      return { exitCode: generation.status === "failed" ? 1 : 0 };
    }

    if (first === "batch") {
      const sub = argv[1];
      if (!sub || sub === "--help" || sub === "-h") {
        printSubcommandHelp("batch", writeOut);
        return { exitCode: 0 };
      }

      if (sub === "create") {
        const parsed = parseCommandArgs(argv.slice(2), {
          "--file": { type: "string", short: "-f" },
          "--yes": { type: "boolean", short: "-y" },
          "--max-usd": { type: "string" },
          "--dry-run": { type: "boolean" },
          "--idempotency-key": { type: "string" },
          "--json": { type: "boolean" },
        });
        if (parsed.booleans["--help"]) {
          printSubcommandHelp("batch", writeOut);
          return { exitCode: 0 };
        }
        const filePath = parsed.strings["--file"];
        if (!filePath || parsed.positionals.length > 0) {
          throw new Error('Usage: leap batch create --file <requests.json> [--yes --max-usd <amount>] [--dry-run]');
        }
        if (parsed.strings["--max-usd"] !== undefined) {
          parseUsdToNano(parsed.strings["--max-usd"], "--max-usd");
        }
        const idempotencyKey = validateIdempotencyKey(parsed.strings["--idempotency-key"]);

        const rawDoc = readJsonFileBounded(filePath);
        const requests = Array.isArray(rawDoc)
          ? rawDoc
          : rawDoc && typeof rawDoc === "object" && Array.isArray((rawDoc as { requests?: unknown }).requests)
            ? (rawDoc as { requests: unknown[] }).requests
            : null;
        if (!requests || requests.length === 0) {
          throw new Error('Batch file must contain a non-empty JSON array or { "requests": [...] }.');
        }
        if (requests.length > MAX_BATCH_ITEMS) {
          throw new Error(`Batch exceeds API limit of ${MAX_BATCH_ITEMS} items per batch.`);
        }

        const normalizedRequests: Array<{ model: string; input: Record<string, unknown>; webhook?: string }> = requests.map(
          (item, idx) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) {
              throw new Error(`Batch item ${idx} must be a JSON object with "model" and "input".`);
            }
            const rec = item as Record<string, unknown>;
            if (typeof rec.model !== "string" || !rec.model.includes("/")) {
              throw new Error(`Batch item ${idx} has an invalid "model" ID.`);
            }
            if (!rec.input || typeof rec.input !== "object" || Array.isArray(rec.input)) {
              throw new Error(`Batch item ${idx} must include an "input" object.`);
            }
            let webhook: string | undefined;
            if (rec.webhook !== undefined) {
              if (typeof rec.webhook !== "string") {
                throw new Error(`Batch item ${idx} has an invalid "webhook" value.`);
              }
              let parsedHook: URL;
              try {
                parsedHook = new URL(rec.webhook);
              } catch {
                throw new Error(`Batch item ${idx} has a malformed "webhook" URL.`);
              }
              if (parsedHook.protocol !== "https:") {
                throw new Error(`Batch item ${idx} webhook must use https://.`);
              }
              webhook = rec.webhook;
            }
            return {
              model: rec.model,
              input: rec.input as Record<string, unknown>,
              ...(webhook !== undefined ? { webhook } : {}),
            };
          },
        );

        activeApiKey = requireApiKey(env);
        const client = createSdkClient({ apiKey: activeApiKey, baseUrl, fetchImpl });

        // Quote every single request first, keeping estimated cost and temporary hold distinct.
        const itemCosts: bigint[] = [];
        const itemHolds: bigint[] = [];
        for (const req of normalizedRequests) {
          const quote = await client.quotes.create({ model: req.model, input: req.input });
          const c = parseUsdToNano(quote.cost_usd, "API quote cost_usd");
          const h = quote.hold_usd ? parseUsdToNano(quote.hold_usd, "API quote hold_usd") : c;
          itemCosts.push(c);
          itemHolds.push(h > c ? h : c);
        }
        const totalCostNano = sumNanoUsd(itemCosts);
        const totalHoldNano = sumNanoUsd(itemHolds);
        const holdLine =
          totalHoldNano > totalCostNano ? `\nTemporary hold: up to $${formatNanoUsd(totalHoldNano)} USD` : "";

        const decision = await authorizeSpend({
          costNano: totalCostNano,
          holdNano: totalHoldNano,
          summary: `Batch size: ${normalizedRequests.length} request(s)\nTotal quoted price: $${formatNanoUsd(totalCostNano)} USD${holdLine}\nFailed runs cost $0.\n`,
          yes: Boolean(parsed.booleans["--yes"]),
          dryRun: Boolean(parsed.booleans["--dry-run"]),
          maxUsdRaw: parsed.strings["--max-usd"],
          isInteractive,
          promptConfirm,
          writeStderr: writeErr,
        });

        if (!decision.proceed) {
          if (decision.reason === "dry_run") {
            const payload = {
              dryRun: true,
              count: normalizedRequests.length,
              total_cost_usd: decision.costUsd,
              total_hold_usd: decision.holdUsd,
              item_costs_usd: itemCosts.map(formatNanoUsd),
              item_holds_usd: itemHolds.map(formatNanoUsd),
            };
            if (parsed.booleans["--json"]) {
              writeOut(JSON.stringify(payload, null, 2) + "\n");
            } else {
              const holdNote =
                totalHoldNano > totalCostNano ? ` (temporary hold: $${decision.holdUsd} USD)` : "";
              writeOut(
                `Dry run: ${normalizedRequests.length} request(s), total $${decision.costUsd} USD${holdNote}. No credit was spent.\n`,
              );
            }
            return { exitCode: 0 };
          }
          writeErr("Canceled. No credit was spent.\n");
          return { exitCode: 1 };
        }

        const batchBody: BatchCreateRequest = { requests: normalizedRequests };
        const batch = await client.batches.create(batchBody, { idempotencyKey });
        const summary = summarizeBatchStatuses(batch.data);
        if (parsed.booleans["--json"]) {
          writeOut(JSON.stringify({ idempotencyKey, batch }, null, 2) + "\n");
        } else {
          writeOut(`Batch:  ${batch.id}\nItems:  ${batch.data.length} (${summary})\n`);
        }
        return { exitCode: 0 };
      }

      if (sub === "status") {
        const parsed = parseCommandArgs(argv.slice(2), {
          "--wait": { type: "boolean" },
          "--timeout": { type: "string" },
          "--json": { type: "boolean" },
        });
        if (parsed.booleans["--help"]) {
          printSubcommandHelp("batch", writeOut);
          return { exitCode: 0 };
        }
        const batchId = parsed.positionals[0];
        if (!batchId || parsed.positionals.length > 1) {
          throw new Error("Usage: leap batch status <batch_id> [--wait] [--timeout <seconds>] [--json]");
        }
        const timeoutSeconds = parsePositiveSeconds(parsed.strings["--timeout"], 600, "--timeout");
        activeApiKey = requireApiKey(env);
        const client = createSdkClient({ apiKey: activeApiKey, baseUrl, fetchImpl });

        const deadline = Date.now() + timeoutSeconds * 1000;
        const isBatchActive = (items: Generation[]) =>
          items.some((g) => g.status === "queued" || g.status === "running");

        let batch = await client.batches.retrieve(
          batchId,
          parsed.booleans["--wait"] ? { waitSeconds: Math.min(60, timeoutSeconds) } : undefined,
        );
        while (parsed.booleans["--wait"] && isBatchActive(batch.data)) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error(`Timed out waiting for batch ${batchId} after ${timeoutSeconds}s.`);
          }
          const startedAt = Date.now();
          batch = await client.batches.retrieve(batchId, {
            waitSeconds: Math.max(1, Math.min(60, Math.floor(remaining / 1000))),
          });
          const elapsed = Date.now() - startedAt;
          if (elapsed < 200 && isBatchActive(batch.data)) {
            await new Promise((r) => setTimeout(r, Math.min(200 - elapsed, Math.max(0, deadline - Date.now()))));
          }
        }

        if (parsed.booleans["--json"]) {
          writeOut(JSON.stringify(batch, null, 2) + "\n");
        } else {
          writeOut(`Batch:  ${batch.id}\nItems:  ${batch.data.length} (${summarizeBatchStatuses(batch.data)})\n`);
        }
        return { exitCode: 0 };
      }

      throw new Error('Unknown subcommand for "leap batch". Use "create" or "status".');
    }

    if (first === "status" || first === "wait") {
      const parsed = parseCommandArgs(argv.slice(1), {
        "--wait": { type: "boolean" },
        "--timeout": { type: "string" },
        "--out": { type: "string", short: "-o" },
        "--force": { type: "boolean" },
        "--json": { type: "boolean" },
      });
      if (parsed.booleans["--help"]) {
        printSubcommandHelp(first, writeOut);
        return { exitCode: 0 };
      }
      const id = parsed.positionals[0];
      if (!id || parsed.positionals.length > 1) {
        throw new Error(`Usage: leap ${first} <generation_id> [--wait] [--timeout <seconds>] [--out <path>] [--json]`);
      }
      const shouldWait = first === "wait" || Boolean(parsed.booleans["--wait"]);
      const timeoutSeconds = parsePositiveSeconds(parsed.strings["--timeout"], 600, "--timeout");
      const statusOutPath = parsed.strings["--out"];
      if (statusOutPath !== undefined) {
        preflightOutputPath({ outPath: statusOutPath, force: Boolean(parsed.booleans["--force"]) });
      }

      activeApiKey = requireApiKey(env);
      const client = createSdkClient({ apiKey: activeApiKey, baseUrl, fetchImpl });
      const generation = shouldWait
        ? await client.generations.wait(id, { timeoutMs: timeoutSeconds * 1000, throwOnFailure: false })
        : await client.generations.retrieve(id);

      let files: Array<{ path: string; bytes: number; contentType: string }> = [];
      if (statusOutPath !== undefined && generation.status === "succeeded") {
        files = await downloadAllOutputs({
          generation,
          outPath: statusOutPath,
          baseUrl,
          force: Boolean(parsed.booleans["--force"]),
          fetchImpl,
        });
      }

      if (parsed.booleans["--json"]) {
        writeOut(JSON.stringify({ generation, files }, null, 2) + "\n");
      } else {
        writeOut(`Generation: ${generation.id}\nStatus:     ${generation.status}\n`);
        for (const [idx, item] of (generation.output ?? []).entries()) {
          writeOut(`Output[${idx}]:  ${item.url}\n`);
        }
        for (const f of files) {
          writeOut(`Saved:      ${f.path} (${f.bytes} bytes)\n`);
        }
      }
      return { exitCode: generation.status === "failed" ? 1 : 0 };
    }

    if (first === "cancel") {
      const parsed = parseCommandArgs(argv.slice(1), { "--json": { type: "boolean" } });
      if (parsed.booleans["--help"]) {
        printSubcommandHelp("cancel", writeOut);
        return { exitCode: 0 };
      }
      const id = parsed.positionals[0];
      if (!id || parsed.positionals.length > 1) {
        throw new Error("Usage: leap cancel <generation_id> [--json]");
      }
      activeApiKey = requireApiKey(env);
      const client = createSdkClient({ apiKey: activeApiKey, baseUrl, fetchImpl });
      const generation = await client.generations.cancel(id);
      if (parsed.booleans["--json"]) {
        writeOut(JSON.stringify(generation, null, 2) + "\n");
      } else {
        writeOut(`Generation: ${generation.id}\nStatus:     ${generation.status}\n`);
      }
      return { exitCode: 0 };
    }

    if (first === "download") {
      const parsed = parseCommandArgs(argv.slice(1), {
        "--out": { type: "string", short: "-o" },
        "--index": { type: "string" },
        "--all": { type: "boolean" },
        "--force": { type: "boolean" },
        "--json": { type: "boolean" },
      });
      if (parsed.booleans["--help"]) {
        printSubcommandHelp("download", writeOut);
        return { exitCode: 0 };
      }
      const id = parsed.positionals[0];
      const outPath = parsed.strings["--out"];
      if (!id || outPath === undefined || parsed.positionals.length > 1) {
        throw new Error("Usage: leap download <generation_id> --out <path> [--index <n>] [--all] [--force] [--json]");
      }
      preflightOutputPath({ outPath, force: Boolean(parsed.booleans["--force"]) });

      let index: number | undefined;
      if (parsed.strings["--index"] !== undefined) {
        index = Number(parsed.strings["--index"]);
        if (!Number.isInteger(index) || index < 0) {
          throw new Error(`Invalid --index value "${parsed.strings["--index"]}".`);
        }
      }

      activeApiKey = requireApiKey(env);
      const client = createSdkClient({ apiKey: activeApiKey, baseUrl, fetchImpl });
      const generation = await client.generations.retrieve(id);
      if (generation.status !== "succeeded") {
        throw new Error(`Generation ${id} is not succeeded (current status: ${generation.status}).`);
      }

      const files = await downloadAllOutputs({
        generation,
        outPath,
        baseUrl,
        force: Boolean(parsed.booleans["--force"]),
        index,
        all: Boolean(parsed.booleans["--all"]),
        fetchImpl,
      });

      if (parsed.booleans["--json"]) {
        writeOut(JSON.stringify({ generationId: id, files }, null, 2) + "\n");
      } else {
        for (const f of files) {
          writeOut(`Saved: ${f.path} (${f.bytes} bytes, ${f.contentType})\n`);
        }
      }
      return { exitCode: 0 };
    }

    if (first === "upload") {
      const parsed = parseCommandArgs(argv.slice(1), {
        "--content-type": { type: "string" },
        "--json": { type: "boolean" },
      });
      if (parsed.booleans["--help"]) {
        printSubcommandHelp("upload", writeOut);
        return { exitCode: 0 };
      }
      const filePath = parsed.positionals[0];
      if (!filePath || parsed.positionals.length > 1) {
        throw new Error("Usage: leap upload <file-path> [--content-type <mime>] [--json]");
      }
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        throw new Error(`Not a regular file: ${filePath}`);
      }
      const ext = path.extname(filePath).toLowerCase();
      const contentType = (parsed.strings["--content-type"]?.trim().toLowerCase() || EXT_TO_CONTENT_TYPE[ext]) as
        | ImageContentType
        | MediaContentType
        | undefined;
      if (!contentType) {
        throw new Error(
          `Unsupported file extension "${ext}". Supported: png, jpg, webp, mp4, mov, webm, mp3, wav, m4a (or pass --content-type).`,
        );
      }

      activeApiKey = requireApiKey(env);
      const client = createSdkClient({ apiKey: activeApiKey, baseUrl, fetchImpl });
      const filename = path.basename(filePath);

      let uploaded;
      if (IMAGE_CONTENT_TYPES.has(contentType as ImageContentType)) {
        if (stat.size === 0 || stat.size > MAX_IMAGE_UPLOAD_BYTES) {
          throw new Error(`Image upload must be between 1 byte and 4 MiB (got ${stat.size} bytes).`);
        }
        const bytes = new Uint8Array(fs.readFileSync(filePath));
        uploaded = await client.files.uploadImage(bytes, {
          contentType: contentType as ImageContentType,
          filename,
        });
      } else if (MEDIA_CONTENT_TYPES.has(contentType as MediaContentType)) {
        const isAudio = contentType.startsWith("audio/");
        const maxBytes = isAudio ? MAX_AUDIO_UPLOAD_BYTES : MAX_VIDEO_UPLOAD_BYTES;
        const limitLabel = isAudio ? "500 MiB" : "1 GiB";
        if (stat.size === 0 || stat.size > maxBytes) {
          throw new Error(
            `${isAudio ? "Audio" : "Video"} upload must be between 1 byte and ${limitLabel} (got ${stat.size} bytes).`,
          );
        }
        const bytes = new Uint8Array(fs.readFileSync(filePath));
        uploaded = await client.uploads.uploadMedia(bytes, {
          contentType: contentType as MediaContentType,
          filename,
        });
      } else {
        throw new Error(`Unsupported content type "${contentType}".`);
      }

      if (parsed.booleans["--json"]) {
        writeOut(JSON.stringify(uploaded, null, 2) + "\n");
      } else {
        writeOut(`Uploaded: ${uploaded.id} (${uploaded.content_type}, ${uploaded.bytes} bytes)\n`);
      }
      return { exitCode: 0 };
    }

    throw new Error('Unknown command. Run "leap --help" to see available commands.');
  } catch (err) {
    let exitCode = 1;
    let message: string;
    if (err instanceof SpendPolicyError) {
      exitCode = err.exitCode;
      message = err.message;
    } else if (err instanceof LeapTimeoutError) {
      const recovery = err.generationId
        ? ` Check status with: leap status ${err.generationId} --wait`
        : err.idempotencyKey
          ? ` Retry safely without double-charging using: --idempotency-key ${err.idempotencyKey}`
          : "";
      message = `${err.message}.${recovery}`;
    } else if (err instanceof LeapGenerationError) {
      message = `${err.message} (generation ${err.generation.id}, failed runs cost $0).`;
    } else if (err instanceof LeapError) {
      const extra = err.idempotencyKey
        ? ` (retry safely with --idempotency-key ${err.idempotencyKey})`
        : "";
      message = `${err.message}${extra}`;
    } else if (err instanceof Error) {
      message = err.message;
    } else {
      message = String(err);
    }

    writeErr(`Error: ${redactSecret(message, activeApiKey)}\n`);
    return { exitCode };
  }
}
