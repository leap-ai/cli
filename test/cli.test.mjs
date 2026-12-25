import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  buildModelInput,
  downloadOutputToFile,
  formatNanoUsd,
  parseUsdToNano,
  resolveBaseUrl,
  runCli,
  sumNanoUsd,
} from "../dist/index.js";

function createCaptureIo(overrides = {}) {
  let out = "";
  let err = "";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "leap-cli-test-"));
  const { env: overrideEnv, ...restOverrides } = overrides;
  const io = {
    stdout: (chunk) => {
      out += chunk;
    },
    stderr: (chunk) => {
      err += chunk;
    },
    isInteractive: false,
    promptConfirm: async () => false,
    readSecret: async () => "",
    readStdin: async () => "",
    ...restOverrides,
    env: { LEAP_CONFIG_DIR: path.join(tmpDir, "cfg"), ...overrideEnv },
  };
  return {
    io,
    tmpDir,
    getStdout: () => out,
    getStderr: () => err,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

function createMockLeapFetch(handlers = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = (init.method || "GET").toUpperCase();
    const headers = Object.fromEntries(
      Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    calls.push({ url: String(url), pathname: u.pathname, method, headers, body: init.body });

    if (handlers.onCall) {
      const custom = await handlers.onCall({ url: String(url), u, method, headers, body: init.body });
      if (custom) return custom;
    }

    if (u.pathname === "/v1/public/models" && method === "GET") {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "google/nano-banana-3",
              name: "Nano Banana 3",
              modality: "image",
              pricing: { usd: "0.15", unit: "image" },
            },
            {
              id: "kling/kling-4.0",
              name: "Kling 4.0",
              modality: "video",
              pricing: { usd: "0.46", unit: "second" },
            },
            {
              id: "legacy/old-model",
              name: "Old Model",
              modality: "image",
              pricing: { usd: "0.02", unit: "image" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (u.pathname === "/v1/public/models/google/nano-banana-3" && method === "GET") {
      return new Response(
        JSON.stringify({
          id: "google/nano-banana-3",
          name: "Nano Banana 3",
          modality: "image",
          pricing: { usd: "0.15", unit: "image" },
          input_schema: {
            required: ["prompt"],
            properties: {
              prompt: { type: "string" },
              aspect_ratio: { type: "string", enum: ["1:1", "16:9"], default: "1:1" },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (u.pathname === "/v1/quotes" && method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      const cost =
        handlers.quoteCost?.(body) ??
        (body.model === "kling/kling-4.0" ? "2.30" : body.model === "black-forest-labs/flux-3.1-image" ? "0.06" : "0.15");
      const hold = handlers.quoteHold?.(body) ?? cost;
      return new Response(
        JSON.stringify({ object: "quote", model: body.model, revision: "2026-12-01", input: body.input, cost_usd: cost, hold_usd: hold }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }

    if (u.pathname === "/v1/generations" && method === "POST") {
      return new Response(
        JSON.stringify({
          id: "gen_cli_1",
          status: "succeeded",
          usage: { cost_usd: "0.15" },
          output: [{ url: "https://api.tryleap.ai/files/gen_cli_1.png" }],
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }

    if (u.pathname === "/v1/batches" && method === "POST") {
      return new Response(
        JSON.stringify({
          id: "batch_cli_1",
          object: "batch",
          data: [
            { id: "gen_b1", status: "queued", output: [] },
            { id: "gen_b2", status: "queued", output: [] },
            { id: "gen_b3", status: "queued", output: [] },
          ],
        }),
        {
          status: 201,
          headers: { "content-type": "application/json" },
        },
      );
    }

    if (u.pathname === "/v1/credits" && method === "GET") {
      return new Response(JSON.stringify({ object: "credits", available_usd: "12.50", held_usd: "0.00" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (u.pathname === "/files/gen_cli_1.png" && method === "GET") {
      assert.equal(headers["x-api-key"], undefined, "download must never send x-api-key");
      assert.equal(headers["authorization"], undefined, "download must never send Authorization");
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }

    return new Response(JSON.stringify({ error: { message: `Unhandled ${method} ${u.pathname}` } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

test("exact fixed-point nano-dollar arithmetic has zero float drift and rejects invalid values", () => {
  const sum = sumNanoUsd([parseUsdToNano("0.10"), parseUsdToNano("0.20")]);
  assert.equal(sum, parseUsdToNano("0.30"));
  assert.equal(formatNanoUsd(sum), "0.30");
  assert.equal(formatNanoUsd(parseUsdToNano("0.00016")), "0.00016");

  for (const bad of ["-0.01", "NaN", "Infinity", "1e2", "0.15usd", "", "   ", ".5"]) {
    assert.throws(() => parseUsdToNano(bad), /Invalid/);
  }
});

test("spend safety matrix enforces quote-first, --max-usd, non-TTY refusal, and interactive prompt", async () => {
  // 1. Non-interactive without --yes -> exit 2, zero POST /v1/generations
  {
    const { fetchImpl, calls } = createMockLeapFetch();
    const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, isInteractive: false, fetchImpl });
    try {
      const res = await runCli(["generate", "google/nano-banana-3", "--prompt", "Lake"], cap.io);
      assert.equal(res.exitCode, 2);
      assert.match(cap.getStderr(), /non-interactive run requires --yes --max-usd/);
      assert.equal(calls.filter((c) => c.pathname === "/v1/generations").length, 0);
      assert.equal(calls.filter((c) => c.pathname === "/v1/quotes").length, 1);
    } finally {
      cap.cleanup();
    }
  }

  // 2. --yes WITHOUT --max-usd (even on interactive TTY) -> exit 2, zero spend
  {
    const { fetchImpl, calls } = createMockLeapFetch();
    const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, isInteractive: true, fetchImpl });
    try {
      const res = await runCli(["generate", "google/nano-banana-3", "--prompt", "Lake", "--yes"], cap.io);
      assert.equal(res.exitCode, 2);
      assert.match(cap.getStderr(), /--yes requires --max-usd/);
      assert.equal(calls.filter((c) => c.pathname === "/v1/generations").length, 0);
    } finally {
      cap.cleanup();
    }
  }

  // 3. --max-usd exceeded (0.14 < 0.15) -> exit 2, zero spend, never prompts
  {
    const { fetchImpl, calls } = createMockLeapFetch();
    let prompted = false;
    const cap = createCaptureIo({
      env: { LEAP_API_KEY: "leap_test_secret_123456" },
      isInteractive: true,
      promptConfirm: async () => {
        prompted = true;
        return true;
      },
      fetchImpl,
    });
    try {
      const res = await runCli(
        ["generate", "google/nano-banana-3", "--prompt", "Lake", "--yes", "--max-usd", "0.14"],
        cap.io,
      );
      assert.equal(res.exitCode, 2);
      assert.equal(prompted, false);
      assert.match(cap.getStderr(), /exceeds --max-usd \$0\.14/);
      assert.equal(calls.filter((c) => c.pathname === "/v1/generations").length, 0);
    } finally {
      cap.cleanup();
    }
  }

  // 4. --yes --max-usd 0.15 (exact match) -> proceeds, sends idempotency-key, downloads output
  {
    const { fetchImpl, calls } = createMockLeapFetch();
    const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, isInteractive: false, fetchImpl });
    try {
      const outPath = path.join(cap.tmpDir, "lake.png");
      const res = await runCli(
        ["generate", "google/nano-banana-3", "--prompt", "Lake", "--yes", "--max-usd", "0.15", "--out", outPath, "--json"],
        cap.io,
      );
      assert.equal(res.exitCode, 0);
      const parsed = JSON.parse(cap.getStdout());
      assert.equal(parsed.generation.id, "gen_cli_1");
      assert.equal(parsed.files.length, 1);
      assert.equal(fs.readFileSync(outPath).length, 6);
      const genCall = calls.find((c) => c.pathname === "/v1/generations");
      assert.ok(genCall?.headers["idempotency-key"]);
    } finally {
      cap.cleanup();
    }
  }

  // 5. Interactive declined -> exit 1, zero spend; interactive confirmed -> exit 0
  {
    const { fetchImpl, calls } = createMockLeapFetch();
    const cap = createCaptureIo({
      env: { LEAP_API_KEY: "leap_test_secret_123456" },
      isInteractive: true,
      promptConfirm: async () => false,
      fetchImpl,
    });
    try {
      const res = await runCli(["generate", "google/nano-banana-3", "--prompt", "Lake"], cap.io);
      assert.equal(res.exitCode, 1);
      assert.match(cap.getStderr(), /Quoted price: \$0\.15 USD/);
      assert.equal(calls.filter((c) => c.pathname === "/v1/generations").length, 0);
    } finally {
      cap.cleanup();
    }
  }

  // 6. --dry-run -> exit 0, zero spend
  {
    const { fetchImpl, calls } = createMockLeapFetch();
    const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, isInteractive: false, fetchImpl });
    try {
      const res = await runCli(["generate", "google/nano-banana-3", "--prompt", "Lake", "--dry-run", "--json"], cap.io);
      assert.equal(res.exitCode, 0);
      assert.equal(JSON.parse(cap.getStdout()).dryRun, true);
      assert.equal(calls.filter((c) => c.pathname === "/v1/generations").length, 0);
    } finally {
      cap.cleanup();
    }
  }
  // 7. Variable-length run where hold_usd > cost_usd enforces --max-usd against hold_usd
  {
    const { fetchImpl, calls } = createMockLeapFetch({
      quoteCost: () => "0.20",
      quoteHold: () => "1.50",
    });
    const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, isInteractive: false, fetchImpl });
    try {
      const res = await runCli(
        ["generate", "kling/kling-4.0", "--prompt", "Clip", "--yes", "--max-usd", "1.00"],
        cap.io,
      );
      assert.equal(res.exitCode, 2);
      assert.match(cap.getStderr(), /temporary hold \$1\.50 USD exceeds --max-usd \$1\.00/);
      assert.equal(calls.filter((c) => c.pathname === "/v1/generations").length, 0);
    } finally {
      cap.cleanup();
    }
  }

  // 8. --prompt --dry-run AND mistyped --prompt --dryrun must NOT swallow flags as prompt strings!
  {
    const { fetchImpl, calls } = createMockLeapFetch();
    for (const badFlag of ["--dry-run", "--dryrun"]) {
      const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, isInteractive: false, fetchImpl });
      try {
        const res = await runCli(
          ["generate", "google/nano-banana-3", "--yes", "--max-usd", "5", "--prompt", badFlag],
          cap.io,
        );
        assert.equal(res.exitCode, 1);
        assert.match(cap.getStderr(), /received flag/);
        assert.equal(calls.length, 0);
      } finally {
        cap.cleanup();
      }
    }
  }

  // 9. Duplicate --max-usd flags must be rejected (never silently pick the second larger cap!)
  {
    const { fetchImpl, calls } = createMockLeapFetch();
    const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, isInteractive: false, fetchImpl });
    try {
      const res = await runCli(
        ["generate", "google/nano-banana-3", "--prompt", "Lake", "--yes", "--max-usd", "0.01", "--max-usd", "100"],
        cap.io,
      );
      assert.equal(res.exitCode, 1);
      assert.match(cap.getStderr(), /Duplicate flag "--max-usd"/);
      assert.equal(calls.length, 0);
    } finally {
      cap.cleanup();
    }
  }

  // 10. --no-wait omits Prefer: wait=60 and exits 1 when generation status is failed
  {
    const { fetchImpl, calls } = createMockLeapFetch({
      onCall: async ({ u, method, headers }) => {
        if (u.pathname === "/v1/generations" && method === "POST") {
          assert.equal(headers["prefer"], undefined, "--no-wait must not send Prefer wait header");
          return new Response(JSON.stringify({ id: "gen_fail_nw", status: "failed", output: [] }), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }
        return null;
      },
    });
    const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, isInteractive: false, fetchImpl });
    try {
      const res = await runCli(
        ["generate", "google/nano-banana-3", "--prompt", "Lake", "--no-wait", "--yes", "--max-usd", "0.50"],
        cap.io,
      );
      assert.equal(res.exitCode, 1);
      assert.equal(calls.filter((c) => c.pathname === "/v1/generations").length, 1);
    } finally {
      cap.cleanup();
    }
  }
});

test("batch create quotes every item and enforces total spend limit before submitting", async () => {
  const { fetchImpl, calls } = createMockLeapFetch();
  const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, isInteractive: false, fetchImpl });
  try {
    const batchFile = path.join(cap.tmpDir, "batch.json");
    fs.writeFileSync(
      batchFile,
      JSON.stringify([
        { model: "google/nano-banana-3", input: { prompt: "One" } },
        { model: "black-forest-labs/flux-3.1-image", input: { prompt: "Two" } },
        { model: "google/nano-banana-3", input: { prompt: "Three" } },
      ]),
    );

    // Total is 0.15 + 0.06 + 0.15 = 0.36; --max-usd 0.35 must refuse
    const denied = await runCli(["batch", "create", "--file", batchFile, "--yes", "--max-usd", "0.35"], cap.io);
    assert.equal(denied.exitCode, 2);
    assert.equal(calls.filter((c) => c.pathname === "/v1/batches").length, 0);

    // --max-usd 0.36 must succeed
    const ok = await runCli(["batch", "create", "--file", batchFile, "--yes", "--max-usd", "0.36", "--json"], cap.io);
    assert.equal(ok.exitCode, 0);
    assert.equal(JSON.parse(cap.getStdout()).batch.id, "batch_cli_1");

    // Empty --idempotency-key "" must be rejected on batch create too
    const emptyKey = await runCli(
      ["batch", "create", "--file", batchFile, "--yes", "--max-usd", "1.00", "--idempotency-key", ""],
      cap.io,
    );
    assert.equal(emptyKey.exitCode, 1);
    assert.match(cap.getStderr(), /Invalid --idempotency-key/);

    // Batch > 50 items is rejected before any quotes
    const bigFile = path.join(cap.tmpDir, "big-batch.json");
    fs.writeFileSync(
      bigFile,
      JSON.stringify(Array.from({ length: 51 }, (_, i) => ({ model: "google/nano-banana-3", input: { prompt: `P${i}` } }))),
    );
    const tooBig = await runCli(["batch", "create", "--file", bigFile, "--dry-run"], cap.io);
    assert.equal(tooBig.exitCode, 1);
    assert.match(cap.getStderr(), /limit of 50/);
  } finally {
    cap.cleanup();
  }
});

test("credential security: refuses key flags, enforces 0600, rejects symlinks, masks & redacts secrets", async () => {
  const cap = createCaptureIo({
    env: {},
    readStdin: async () => "leap_super_secret_token_987654\n",
  });
  try {
    // Reject CLI key flags anywhere in argv without ever echoing the secret back
    const secretCases = [
      ["--api-key=leap_LEAK_TEST_111", "credits"],
      ["credits", "--key", "leap_LEAK_TEST_222"],
      ["models", "--token=leap_LEAK_TEST_333"],
      ["credits", "-kleap_LEAK_TEST_444"],
      ["models", "list", "-xleap_LEAK_TEST_445"],
      ["models", "list", "-xnon_leap_secret_446"],
      ["auth", "leap_LEAK_TEST_555"],
      ["credits", "leap_LEAK_TEST_666"],
      ["auth", "status", "leap_LEAK_TEST_777"],
      ["auth", "logout", "leap_LEAK_TEST_888"],
    ];
    for (const argv of secretCases) {
      const capLeak = createCaptureIo({ env: {} });
      try {
        const bad = await runCli(argv, capLeak.io);
        assert.equal(bad.exitCode, 1, `expected failure for ${argv.join(" ")}`);
        assert.doesNotMatch(capLeak.getStderr(), /leap_LEAK_TEST_|non_leap_secret_446/, `secret echoed for ${argv.join(" ")}`);
        assert.doesNotMatch(capLeak.getStdout(), /leap_LEAK_TEST_|non_leap_secret_446/, `secret echoed to stdout for ${argv.join(" ")}`);
      } finally {
        capLeak.cleanup();
      }
    }

    // auth status --verify redacts API key if server echoes it in error
    {
      const capVerify = createCaptureIo({
        env: { LEAP_API_KEY: "leap_VERIFY_SECRET_999" },
        fetchImpl: async () => {
          throw new Error("Server echoed leap_VERIFY_SECRET_999 back");
        },
      });
      try {
        const res = await runCli(["auth", "status", "--verify"], capVerify.io);
        assert.equal(res.exitCode, 1);
        assert.doesNotMatch(capVerify.getStderr(), /leap_VERIFY_SECRET_999/);
        assert.match(capVerify.getStderr(), /\[REDACTED_API_KEY\]/);
      } finally {
        capVerify.cleanup();
      }
    }

    // Login via --stdin writes 0700 dir and 0600 file
    const login = await runCli(["auth", "login", "--stdin"], cap.io);
    assert.equal(login.exitCode, 0);
    assert.doesNotMatch(cap.getStdout(), /leap_super_secret_token_987654/);

    const cfgDir = cap.io.env.LEAP_CONFIG_DIR;
    const credPath = path.join(cfgDir, "credentials.json");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(cfgDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(credPath).mode & 0o777, 0o600);

      // Loose permissions (0644) must be refused
      fs.chmodSync(credPath, 0o644);
      const loose = await runCli(["auth", "status"], cap.io);
      assert.equal(loose.exitCode, 1);
      assert.match(cap.getStderr(), /permissions are too open/);
      fs.chmodSync(credPath, 0o600);
    }

    // Error messages redact active API key
    const leakFetch = async () => {
      throw new Error("Upstream echoed leap_super_secret_token_987654 in trace");
    };
    const cap2 = createCaptureIo({ env: { LEAP_CONFIG_DIR: cfgDir }, fetchImpl: leakFetch });
    try {
      const errRes = await runCli(["credits"], cap2.io);
      assert.equal(errRes.exitCode, 1);
      assert.doesNotMatch(cap2.getStderr(), /leap_super_secret_token_987654/);
      assert.match(cap2.getStderr(), /\[REDACTED_API_KEY\]/);
    } finally {
      cap2.cleanup();
    }

    // Symlinked credentials file must be refused
    const targetFile = path.join(cap.tmpDir, "real-creds.json");
    fs.writeFileSync(targetFile, '{"apiKey":"leap_sym_key"}', { mode: 0o600 });
    fs.unlinkSync(credPath);
    fs.symlinkSync(targetFile, credPath);
    const sym = await runCli(["auth", "status"], cap.io);
    assert.equal(sym.exitCode, 1);
    assert.match(cap.getStderr(), /symlinked credentials file/);
  } finally {
    cap.cleanup();
  }

  // Base URL rejects remote plaintext http:// and embedded credentials
  assert.throws(() => resolveBaseUrl("http://api.tryleap.ai"), /insecure LEAP_API_BASE_URL/);
  assert.throws(() => resolveBaseUrl("https://user:pass@api.tryleap.ai"), /embedded credentials/);
  assert.equal(resolveBaseUrl("http://127.0.0.1:4123/"), "http://127.0.0.1:4123");
});

test("input builder blocks prototype pollution and unknown flags are rejected", () => {
  assert.throws(() => buildModelInput({ setEntries: ["__proto__.polluted=1"] }), /Forbidden key/);
  assert.throws(() => buildModelInput({ setEntries: ["settings.constructor.x=1"] }), /Forbidden key/);
  assert.throws(() => buildModelInput({ inputJson: '{"__proto__":{"a":1}}' }), /Forbidden key/);

  const built = buildModelInput({
    prompt: "Calm lake",
    aspectRatio: "16:9",
    setEntries: ["settings.resolution=2K", "n=2", "audio=true", "seed=12345678901234567890"],
  });
  assert.deepEqual(built, {
    prompt: "Calm lake",
    aspect_ratio: "16:9",
    settings: { resolution: "2K" },
    n: 2,
    audio: true,
    seed: "12345678901234567890",
  });
});

test("download enforces overwrite preflight, single verified HTTPS redirect, and byte cap", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "leap-cli-dl-"));
  try {
    // Preflight refuses overwriting existing file BEFORE quoting or spending
    const existingFile = path.join(tmpDir, "existing.png");
    fs.writeFileSync(existingFile, "keep-me");
    const { fetchImpl, calls } = createMockLeapFetch();
    const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, fetchImpl });
    try {
      const blocked = await runCli(
        ["generate", "google/nano-banana-3", "--prompt", "Test", "--yes", "--max-usd", "0.50", "--out", existingFile],
        cap.io,
      );
      assert.equal(blocked.exitCode, 1);
      assert.match(cap.getStderr(), /Refusing to overwrite existing path/);
      assert.equal(calls.length, 0, "preflight must fail before quoting or spending");
      assert.equal(fs.readFileSync(existingFile, "utf8"), "keep-me");

      // Dangling symlink is also rejected before quoting or spending
      const dangling = path.join(tmpDir, "dangling.png");
      fs.symlinkSync(path.join(tmpDir, "does-not-exist.png"), dangling);
      const capSym = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, fetchImpl });
      try {
        const blockedSym = await runCli(
          ["generate", "google/nano-banana-3", "--prompt", "Test", "--yes", "--max-usd", "0.50", "--out", dangling],
          capSym.io,
        );
        assert.equal(blockedSym.exitCode, 1);
        assert.match(capSym.getStderr(), /Refusing to overwrite existing path/);
        assert.equal(calls.length, 0);
      } finally {
        capSym.cleanup();
      }
    } finally {
      cap.cleanup();
    }

    // Valid 1-hop HTTPS redirect to Leap blob storage succeeds without credentials
    const hopOut = path.join(tmpDir, "hop.png");
    const hopFetch = async (url, init) => {
      assert.equal(init.redirect, "manual");
      if (url === "https://api.tryleap.ai/files/big") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://abc.public.blob.vercel-storage.com/big.png" },
        });
      }
      if (url === "https://abc.public.blob.vercel-storage.com/big.png") {
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("unexpected", { status: 404 });
    };
    const res = await downloadOutputToFile({
      url: "https://api.tryleap.ai/files/big",
      outPath: hopOut,
      baseUrl: "https://api.tryleap.ai",
      generationId: "gen_big",
      index: 0,
      multiple: false,
      force: false,
      fetchImpl: hopFetch,
    });
    assert.equal(res.bytes, 4);

    // Untrusted redirect host is refused
    await assert.rejects(
      () =>
        downloadOutputToFile({
          url: "https://api.tryleap.ai/files/evil",
          outPath: path.join(tmpDir, "evil.png"),
          baseUrl: "https://api.tryleap.ai",
          generationId: "gen_evil",
          index: 0,
          multiple: false,
          force: false,
          fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/x" } }),
        }),
      /untrusted host/,
    );

    // Non-HTTPS redirect downgrade is refused
    await assert.rejects(
      () =>
        downloadOutputToFile({
          url: "https://api.tryleap.ai/files/downgrade",
          outPath: path.join(tmpDir, "down.png"),
          baseUrl: "https://api.tryleap.ai",
          generationId: "gen_down",
          index: 0,
          multiple: false,
          force: false,
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: "http://abc.public.blob.vercel-storage.com/x.png" },
            }),
        }),
      /non-HTTPS redirect/,
    );

    // Streaming byte cap aborts and cleans up partial file
    const capPath = path.join(tmpDir, "oversized.png");
    await assert.rejects(
      () =>
        downloadOutputToFile({
          url: "https://api.tryleap.ai/files/oversized",
          outPath: capPath,
          baseUrl: "https://api.tryleap.ai",
          generationId: "gen_over",
          index: 0,
          multiple: false,
          force: false,
          maxBytes: 10,
          fetchImpl: async () =>
            new Response(new Uint8Array(25), { status: 200, headers: { "content-type": "image/png" } }),
        }),
      /exceeded download limit/,
    );
    assert.equal(fs.existsSync(capPath), false, "partial file must be removed when byte cap trips");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("upload routes images to /v1/files and video/audio to 3-step /v1/uploads without sending API key on PUT", async () => {
  const { fetchImpl, calls } = createMockLeapFetch({
    onCall: async ({ url, u, method, headers }) => {
      if (u.pathname === "/v1/files" && method === "POST") {
        return new Response(JSON.stringify({ id: "file_img_1", content_type: "image/png", bytes: 4 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.pathname === "/v1/uploads" && method === "POST") {
        return new Response(
          JSON.stringify({
            id: "upl_vid_1",
            upload_url: "https://abc.public.blob.vercel-storage.com/put-slot",
            upload_headers: { "x-content-type": "video/mp4" },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://abc.public.blob.vercel-storage.com/put-slot" && method === "PUT") {
        assert.equal(headers["x-api-key"], undefined, "PUT to blob storage must never send x-api-key");
        assert.equal(headers["x-content-type"], "video/mp4");
        return new Response(null, { status: 200 });
      }
      if (u.pathname === "/v1/uploads/upl_vid_1/complete" && method === "POST") {
        return new Response(JSON.stringify({ id: "file_vid_1", content_type: "video/mp4", bytes: 8 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return null;
    },
  });

  const cap = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, fetchImpl });
  try {
    const imgFile = path.join(cap.tmpDir, "sample.png");
    const vidFile = path.join(cap.tmpDir, "clip.mp4");
    fs.writeFileSync(imgFile, new Uint8Array([1, 2, 3, 4]));
    fs.writeFileSync(vidFile, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));

    const r1 = await runCli(["upload", imgFile, "--json"], cap.io);
    assert.equal(r1.exitCode, 0);
    assert.equal(JSON.parse(cap.getStdout()).id, "file_img_1");

    const cap2 = createCaptureIo({ env: { LEAP_API_KEY: "leap_test_secret_123456" }, fetchImpl });
    try {
      const r2 = await runCli(["upload", vidFile, "--json"], cap2.io);
      assert.equal(r2.exitCode, 0);
      assert.equal(JSON.parse(cap2.getStdout()).id, "file_vid_1");
    } finally {
      cap2.cleanup();
    }
    assert.ok(calls.some((c) => c.method === "PUT"));
  } finally {
    cap.cleanup();
  }
});

test("compiled CLI binary executes end-to-end against a real local HTTP server", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/public/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "google/nano-banana-3", name: "Nano Banana 3", modality: "image", pricing: { usd: "0.15", unit: "image" } },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const cliBin = path.resolve(import.meta.dirname, "../dist/cli.js");
    const { stdout: versionOut } = await execFileAsync(process.execPath, [cliBin, "--version"], { encoding: "utf8" });
    assert.equal(versionOut.trim(), "1.0.0");

    const { stdout: listOut } = await execFileAsync(process.execPath, [cliBin, "models", "list", "--flagship"], {
      encoding: "utf8",
      env: { ...process.env, LEAP_API_BASE_URL: `http://127.0.0.1:${port}` },
    });
    assert.match(listOut, /google\/nano-banana-3/);
    assert.match(listOut, /\[flagship\]/);

    // Subcommand --help works cleanly
    const { stdout: genHelp } = await execFileAsync(process.execPath, [cliBin, "generate", "--help"], {
      encoding: "utf8",
    });
    assert.match(genHelp, /leap generate/);
  } finally {
    server.close();
  }
});
