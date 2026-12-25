# Security Policy

## Reporting a vulnerability

Do not open a public GitHub issue for a security vulnerability.

Use GitHub's **Report a vulnerability** button under the **Security** tab of this repository, or email `support@mail.tryleap.ai`.

## Key handling and spend safety

- **No keys in command-line arguments:** `leap` never accepts an API key as a CLI flag (which leaks to `ps` and shell history). Provide keys only through `LEAP_API_KEY` or `leap auth login` (interactive masked prompt or `--stdin`).
- **Restricted local storage:** Credentials saved by `leap auth login` are stored in a `0700` directory with `0600` file permissions, rejecting symlinks and refusing to read group- or world-accessible files on POSIX systems.
- **No silent spend:** Every paid command (`leap generate`, `leap batch create`) fetches an exact price from `POST /v1/quotes` first. Interactive terminals ask for confirmation before spending. Non-interactive scripts and `--yes` require an explicit `--max-usd <amount>` cap, checked with exact fixed-point integer arithmetic.
- **Safe downloads and base URLs:** `LEAP_API_BASE_URL` rejects plaintext `http://` for non-loopback hosts. Output downloads validate Leap's origin, refuse credential forwarding, block non-HTTPS or private/loopback redirects, and refuse to overwrite existing files unless `--force` is passed.
- **Secret redaction:** Active API keys are scrubbed from error messages before printing.
