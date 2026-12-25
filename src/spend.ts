import { formatNanoUsd, parseUsdToNano } from "./money.js";

export class SpendPolicyError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "SpendPolicyError";
  }
}

export class SpendLimitError extends SpendPolicyError {
  readonly costUsd: string;
  readonly maxUsd: string;
  constructor(guardNano: bigint, maxNano: bigint, isHold: boolean) {
    const guardUsd = formatNanoUsd(guardNano);
    const maxUsd = formatNanoUsd(maxNano);
    const label = isHold ? "temporary hold" : "quoted price";
    super(`Refused: ${label} $${guardUsd} USD exceeds --max-usd $${maxUsd} USD. No credit was spent.`);
    this.name = "SpendLimitError";
    this.costUsd = guardUsd;
    this.maxUsd = maxUsd;
  }
}

export interface SpendCheckParams {
  costNano: bigint;
  holdNano?: bigint;
  summary: string;
  yes: boolean;
  dryRun: boolean;
  maxUsdRaw?: string;
  isInteractive: boolean;
  promptConfirm: (question: string) => Promise<boolean>;
  writeStderr: (line: string) => void;
}

export type SpendDecision =
  | { proceed: true; costUsd: string; holdUsd: string }
  | { proceed: false; reason: "dry_run" | "declined"; costUsd: string; holdUsd: string };

/**
 * Enforce Leap CLI spend safety:
 * 1. Always compare max(cost_usd, hold_usd) against --max-usd in exact integer nano-dollars when supplied.
 * 2. --dry-run prints the exact quote and exits without spending.
 * 3. --yes ALWAYS requires --max-usd <amount> so scripts cannot spend an unbounded amount.
 * 4. Non-interactive terminals ALWAYS require BOTH --yes AND --max-usd <amount>.
 * 5. Interactive terminals without --yes print the exact price (and hold if higher) and ask [y/N].
 */
export async function authorizeSpend(params: SpendCheckParams): Promise<SpendDecision> {
  const holdNano = params.holdNano !== undefined && params.holdNano > params.costNano ? params.holdNano : params.costNano;
  const guardNano = holdNano > params.costNano ? holdNano : params.costNano;
  const hasHigherHold = holdNano > params.costNano;
  const costUsd = formatNanoUsd(params.costNano);
  const holdUsd = formatNanoUsd(holdNano);

  if (params.dryRun) {
    if (params.maxUsdRaw !== undefined) {
      const maxNano = parseUsdToNano(params.maxUsdRaw, "--max-usd");
      if (guardNano > maxNano) {
        throw new SpendLimitError(guardNano, maxNano, hasHigherHold);
      }
    }
    return { proceed: false, reason: "dry_run", costUsd, holdUsd };
  }

  let maxNano: bigint | null = null;
  if (params.maxUsdRaw !== undefined) {
    maxNano = parseUsdToNano(params.maxUsdRaw, "--max-usd");
    if (guardNano > maxNano) {
      throw new SpendLimitError(guardNano, maxNano, hasHigherHold);
    }
  }

  if (params.yes) {
    if (maxNano === null) {
      throw new SpendPolicyError(
        "Refused: --yes requires --max-usd <amount> (for example --yes --max-usd 0.50) so scripts cannot spend an unbounded amount.",
      );
    }
    return { proceed: true, costUsd, holdUsd };
  }

  if (!params.isInteractive) {
    const priceDetail = hasHigherHold
      ? `quoted price is $${costUsd} USD, temporary hold up to $${holdUsd} USD`
      : `quoted price is $${costUsd} USD`;
    throw new SpendPolicyError(
      `Refused: non-interactive run requires --yes --max-usd <amount> (${priceDetail}). No credit was spent.`,
    );
  }

  params.writeStderr(params.summary);
  const question = hasHigherHold
    ? `Proceed? (estimated price $${costUsd} USD, temporary hold up to $${holdUsd} USD) [y/N] `
    : `Proceed and spend $${costUsd} USD? [y/N] `;
  const confirmed = await params.promptConfirm(question);
  if (!confirmed) {
    return { proceed: false, reason: "declined", costUsd, holdUsd };
  }
  return { proceed: true, costUsd, holdUsd };
}
