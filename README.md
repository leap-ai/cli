# Leap CLI (`@leap-ai/cli`)

Official command-line tool for the [Leap API](https://www.tryleap.ai/developers?utm_source=github&utm_medium=referral&utm_campaign=cli&utm_content=readme_hero), built on [`@leap-ai/sdk`](https://github.com/leap-ai/leap-js). Discover flagship image, video, audio, and 3D models, check quotes, run generations with built-in spend limits, and download results cleanly from your terminal or scripts.

- **Quote before spend:** Every paid command calls `POST /v1/quotes` first. Interactive terminals show the quoted USD price (plus any temporary hold) and ask `[y/N]`.
- **Safe for scripts and CI:** Non-interactive runs and `--yes` require an explicit `--max-usd <amount>` cap, checked with exact fixed-point integer math.
- **No keys in shell history:** API keys are read from `LEAP_API_KEY` or `leap auth login` (`0600` local file). Passing keys as CLI flags is refused.
- **Zero runtime dependencies:** Ships as a self-contained Node.js 20+ CLI.
- **Failed runs cost `$0`.**

## Install

Requires Node.js 20 or later.

```sh
# Install from npm
npm install -g @leap-ai/cli

# Or install with Homebrew (macOS and Linux)
brew install leap-ai/tap/leap

# Or run without global install
npx @leap-ai/cli models list --flagship

# Or install the prebuilt release tarball
curl -fsSLO https://github.com/leap-ai/cli/releases/download/v1.0.1/leap-ai-cli-1.0.1.tgz
npm install -g ./leap-ai-cli-1.0.1.tgz

# Or build locally from source
git clone https://github.com/leap-ai/cli.git
cd cli && npm ci && npm run build && npm link
```

Verify the install without an API key:

```sh
leap models list --flagship
leap models info google/nano-banana-3
```

## Authenticate

Create an API key at [app.tryleap.ai/go/api](https://app.tryleap.ai/go/api?utm_source=github&utm_medium=referral&utm_campaign=cli&utm_content=readme_auth), then either set `LEAP_API_KEY` or run interactive login:

```sh
export LEAP_API_KEY="leap_..."

# Or save locally in ~/.config/leap/credentials.json (mode 0600)
leap auth login
leap auth status --verify
```

## Quickstart with flagship models

### 1. Check a quote (free)

```sh
leap quote google/nano-banana-3 \
  --prompt "Swiss alpine lake with a wooden boathouse at dawn" \
  --aspect-ratio 16:9
```

### 2. Generate interactively (shows price and asks `[y/N]`)

```sh
# Flagship image (Nano Banana 3, ~$0.15)
leap generate google/nano-banana-3 \
  --prompt "Swiss alpine lake with a wooden boathouse at dawn" \
  --aspect-ratio 16:9 \
  --out lake.png

# Fast flagship image (FLUX 3.1 Image, ~$0.06)
leap generate black-forest-labs/flux-3.1-image \
  --prompt "Minimalist studio packshot of a matte ceramic mug" \
  --aspect-ratio 1:1 \
  --out mug.png
```

### 3. Run in scripts or CI (requires `--yes` and `--max-usd`)

```sh
# Flagship video (Kling 4.0) with a hard spend cap
leap generate kling/kling-4.0 \
  --prompt "Slow aerial pan over misty coastal cliffs at golden hour" \
  --duration 5 \
  --yes --max-usd 2.50 \
  --out cliffs.mp4

# Preview quoted cost in JSON without spending
leap generate alibaba/happy-wan-prime \
  --prompt "Rain falling on a quiet neon alley" \
  --duration 5 \
  --dry-run --json
```

### 4. Voice, music, 3D, batches, and uploads

```sh
# Voice (ElevenLabs v4)
leap generate elevenlabs/eleven-v4 \
  --set text="Welcome to Leap. One API for image, video, audio, and 3D." \
  --yes --max-usd 0.05 \
  --out voice.mp3

# 3D model (Meshy 7.5)
leap generate meshy/meshy-7.5-text \
  --prompt "Minimalist brushed aluminum desk lamp" \
  --yes --max-usd 2.50 \
  --out lamp.glb

# Upload local image (<= 4 MB), audio (<= 500 MB), or video (<= 1 GB)
leap upload clip.mp4

# Batch runs (up to 50 items; quotes every request first and checks total against --max-usd)
leap batch create --file requests.json --yes --max-usd 1.00
leap batch status batch_... --wait
```

## Command reference

| Command | Spend | Purpose |
| --- | --- | --- |
| `leap models list [--modality] [--search] [--flagship]` | Free (no key) | List public Leap models |
| `leap models info <creator/name>` | Free (no key) | Show pricing and live input schema |
| `leap quote <model> [input flags]` | Free | Fetch current USD quote |
| `leap generate <model> [input flags] [--out]` | Paid (quote-first) | Confirm price, run model, download output |
| `leap batch create --file <requests.json>` | Paid (quote-first) | Quote all items (max 50), check total cap, submit batch |
| `leap batch status <batch_id> [--wait]` | Free | Check or wait for a batch |
| `leap status <generation_id> [--wait] [--out]` | Free | Inspect a run and optionally download output |
| `leap cancel <generation_id>` | Free | Cancel a queued or running job |
| `leap download <generation_id> --out <path>` | Free | Safely download output files |
| `leap upload <file>` | Free | Upload image (<= 4 MB), audio (<= 500 MB), or video (<= 1 GB) |
| `leap credits` | Free | Show workspace USD balance |
| `leap auth status\|login\|logout` | Free | Manage local `0600` credentials |

## Exit codes

- `0`: Command succeeded (or `--dry-run` completed cleanly).
- `1`: General error, declined confirmation, or failed generation (`$0` charged).
- `2`: Spend safety policy refused the run (exceeded `--max-usd`, missing `--max-usd` with `--yes`, or non-interactive run without `--yes --max-usd`).

## Development

```sh
npm ci
npm run check
```

## Related Leap repositories

- Packages: [npm `@leap-ai/cli`](https://www.npmjs.com/package/@leap-ai/cli) · [npm `@leap-ai/sdk`](https://www.npmjs.com/package/@leap-ai/sdk) · [PyPI `leap-ai`](https://pypi.org/project/leap-ai/)
- [Leap TypeScript SDK (`@leap-ai/sdk`)](https://github.com/leap-ai/leap-js) · [Leap Python SDK (`leap-ai`)](https://github.com/leap-ai/leap-python)
- [Leap Homebrew tap (`leap-ai/homebrew-tap`)](https://github.com/leap-ai/homebrew-tap)
- [Leap Agent Skills (Claude Code, Codex, Cursor)](https://github.com/leap-ai/skills)
- [App Templates (Next.js studio starter)](https://github.com/leap-ai/app-templates) · [Wallpapers AI](https://github.com/leap-ai/wallpapers-ai) · [Ambience (Chrome MV3)](https://github.com/leap-ai/ambience)
- [All Leap GitHub examples](https://www.tryleap.ai/docs/examples/github?utm_source=github&utm_medium=referral&utm_campaign=cli&utm_content=readme_examples)
- [Leap (tryleap.ai)](https://www.tryleap.ai?utm_source=github&utm_medium=referral&utm_campaign=cli&utm_content=readme_home) · [Leap Developers](https://www.tryleap.ai/developers?utm_source=github&utm_medium=referral&utm_campaign=cli&utm_content=readme_developers) · [Leap CLI documentation](https://www.tryleap.ai/docs/cli?utm_source=github&utm_medium=referral&utm_campaign=cli&utm_content=readme_docs) · [Leap API docs](https://www.tryleap.ai/docs?utm_source=github&utm_medium=referral&utm_campaign=cli&utm_content=readme_docs) · [Security policy](SECURITY.md) · [MIT License](LICENSE)
