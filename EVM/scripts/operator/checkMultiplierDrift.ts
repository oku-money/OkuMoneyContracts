/**
 * Cross-chain multiplier drift monitor (read-only).
 *
 * Nothing on-chain enforces that every chain carries the same yield schedule;
 * each OkuMoney deployment is independent, with no messaging between them, so
 * agreement rests entirely on the operator pushing identical schedule state
 * everywhere. This script is the detection layer.
 *
 * `okuMMultiplier()` is a pure function of (schedule state, block.timestamp),
 * and block.timestamp is wall-clock on every EVM chain, so identical schedules
 * MUST return the same integer at the same instant. Any divergence is an
 * operator fault, and it is one-way: the multiplier is monotonic, so a chain
 * that ran hot can only be met by running the laggards hot to catch up.
 *
 * Checks per chain:
 *   - okuMMultiplier()        cross-chain equality is the single catch-all check
 *   - rate / rateEnd / pending / pendingRateEnd   config drift and expiry
 *   - collateralization       should be exactly 1.0 under the single-multiplier design
 *   - epoch-grid alignment    (optional) rateEnd falls on the declared epoch grid
 *   - accrual gap             ERROR (not just a warning) once a window has
 *                             actually expired — under a fixed-epoch operating
 *                             model this is a deadline every single epoch, on
 *                             every chain, and missing it silently halts yield
 *
 * Usage:
 *   npx hardhat run scripts/operator/checkMultiplierDrift.ts
 *   TOLERANCE_BPS=1 npx hardhat run scripts/operator/checkMultiplierDrift.ts
 *
 * Coverage: the EXPECTED fleet is resolved first (`CHAINS`, else
 * `participatingChains()`; SVM per `expectedValueChains()` — included when
 * configured or SVM_EXPECTED=true). Any expected chain that has no address, no
 * RPC, or fails to read makes the run fail with "INCOMPLETE COVERAGE"
 * (exit 2; exit 1 is reserved for detected drift/misconfiguration) — agreement
 * among a readable subset is never reported as fleet agreement.
 *
 * Env:
 *   CHAINS=sepolia,baseSepolia,...  the expected fleet (default: participatingChains()).
 *                              Validated against known chain names; mainnets are
 *                              allowed without YES_MAINNET since this is read-only.
 *                              List a non-participating chain (e.g. a stale
 *                              pre-streaming deployment) here to check it too.
 *   TOLERANCE_BPS=<n>          max tolerated multiplier spread, basis points (default 1)
 *   LAG_ALARM_HOURS=<n>        FAIL when a chain's accrual stops within this many
 *                              hours while the rest of the fleet keeps accruing
 *                              (default 6). That chain is about to price PSM mints
 *                              below the fleet: close its PSM (warm pause) before
 *                              then and zero its minter allowance (README § Chain
 *                              lagging the fleet). Off-chain only; tune freely.
 *   EXPIRY_WARN_HOURS=<n>      warn when rateEnd is nearer than this (default 4).
 *                              Keep this well below one epoch length, or it
 *                              fires on every chain on every run.
 *   EPOCH_ANCHOR_UNIX=<n>      Override epoch 0's start. Defaults to the committed
 *                              grid in scripts/config/epoch.ts, so the alignment
 *                              check runs by default rather than being skipped.
 *   EPOCH_LENGTH_SECONDS=<n>   Override the epoch length (default: 24 hours).
 *   EPOCH_GRID_TOLERANCE_SECONDS=<n>  Slack allowed off the exact grid; defaults
 *                              to one tenth of the epoch, which clears the BASE
 *                              boundary (where a rate window legitimately ends,
 *                              one settlement window before the epoch boundary)
 *                              with room to spare.
 */

import { ethers } from "ethers";
import { loadAddress } from "../utils/addressBook";
import { logger } from "../utils/logger";
import { describeRate } from "../utils/yieldRate";
import { summarizeLedger } from "../utils/carryLedger";
import { CHAIN_METADATA } from "../config/chains";
import { readSvmSchedule } from "../utils/svmValue";
import { SVM_CHAIN_KEY } from "../utils/globalValue";
import { parseChainsEnv, participatingChains, expectedValueChains } from "../config/epochChains";
import { distanceToGrid, classifyAccrual, isExpiringSoon, assessCoverage, findLagRisks } from "../utils/driftChecks";
import { effectiveRate as mirrorEffectiveRate, PRECISION } from "@okumoney/yield-tooling";
import {
  EPOCH_ANCHOR_UNIX as DEFAULT_EPOCH_ANCHOR_UNIX,
  EPOCH_LENGTH_SECONDS as DEFAULT_EPOCH_LENGTH_SECONDS,
  EPOCH_GRID_TOLERANCE_SECONDS as DEFAULT_EPOCH_GRID_TOLERANCE_SECONDS,
} from "../config/epoch";
import { instanceBookKey } from "../config/instance";

const TOLERANCE_BPS = BigInt(process.env.TOLERANCE_BPS ?? "1");
// Must be well under one epoch, or `rateEnd - now` is ALWAYS inside the warn
// window and every chain warns on every run. 4h sits inside the 22.4h base
// window and fires only once the settlement window is genuinely approaching.
const EXPIRY_WARN_HOURS = Number(process.env.EXPIRY_WARN_HOURS ?? "4");
const LAG_ALARM_HOURS = Number(process.env.LAG_ALARM_HOURS ?? "6");
// Defaults come from the committed grid (scripts/config/epoch.ts) so the check
// is ON by default rather than silently skipped. Env vars still override, for
// testing against a non-standard grid.
const EPOCH_ANCHOR_UNIX = process.env.EPOCH_ANCHOR_UNIX
  ? Number(process.env.EPOCH_ANCHOR_UNIX)
  : DEFAULT_EPOCH_ANCHOR_UNIX;
const EPOCH_LENGTH_SECONDS = process.env.EPOCH_LENGTH_SECONDS
  ? Number(process.env.EPOCH_LENGTH_SECONDS)
  : DEFAULT_EPOCH_LENGTH_SECONDS;
const EPOCH_GRID_TOLERANCE_SECONDS = process.env.EPOCH_GRID_TOLERANCE_SECONDS
  ? Number(process.env.EPOCH_GRID_TOLERANCE_SECONDS)
  : DEFAULT_EPOCH_GRID_TOLERANCE_SECONDS;

const ABI = [
  "function okuMMultiplier() view returns (uint256)",
  "function okuMRatePerSecond() view returns (uint256)",
  "function okuMEffectiveRatePerSecond() view returns (uint256)",
  "function okuMRateEnd() view returns (uint256)",
  "function okuMPendingRatePerSecond() view returns (uint256)",
  "function okuMPendingRateEnd() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
];

type Reading = {
  chain: string;
  multiplier: bigint;
  rate: bigint;
  effectiveRate: bigint;
  rateEnd: bigint;
  pending: bigint;
  pendingRateEnd: bigint;
  totalSupply: bigint;
  /**
   * The chain's OWN clock at the instant the multiplier was evaluated.
   *
   * On EVM this equals wall clock for practical purposes. On SVM it does NOT:
   * `Clock::unix_timestamp` is derived from validator vote timestamps and can
   * trail. Since the multiplier is a pure function of that timestamp, a lagging
   * clock produces a lagging multiplier — a SELF-CORRECTING lag, not a drift.
   * Comparing SVM's multiplier against EVM's at the same WALL-CLOCK instant
   * would therefore report a divergence that does not exist.
   */
  evaluatedAtSec: number;
  /** SVM has no view functions, so its multiplier is recomputed client-side. */
  computedOffChain?: boolean;
};

/** Read one EVM chain; throws with the reason (no RPC, no address, read error). */
async function readChain(name: string): Promise<Reading> {
  const rpcUrl = CHAIN_METADATA[name]?.rpcUrl;
  if (!rpcUrl) throw new Error("no rpcUrl configured");
  const addr = loadAddress(instanceBookKey(name), "OkuMoney");
  if (!addr) throw new Error("no OkuMoney address in the address book");
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const c = new ethers.Contract(addr, ABI, provider);
  const [multiplier, rate, effectiveRate, rateEnd, pending, pendingRateEnd, totalSupply] =
    await Promise.all([
      c.okuMMultiplier(),
      c.okuMRatePerSecond(),
      c.okuMEffectiveRatePerSecond(),
      c.okuMRateEnd(),
      c.okuMPendingRatePerSecond(),
      c.okuMPendingRateEnd(),
      c.totalSupply(),
    ]);
  return {
    chain: name,
    multiplier,
    rate,
    effectiveRate,
    rateEnd,
    pending,
    pendingRateEnd,
    totalSupply,
    evaluatedAtSec: Math.floor(Date.now() / 1000),
  };
}

/**
 * Read SVM's schedule and recompute its multiplier. Only called when SVM is in
 * the expected fleet (configured, or `SVM_EXPECTED=true`), so every failure
 * throws and is reported as incomplete coverage — never as agreement.
 */
async function readSvm(): Promise<Reading> {
  const rpcUrl = process.env.SVM_RPC_URL;
  const programId = process.env.SVM_LITE_PSM_PROGRAM_ID;
  const okuMMint = process.env.SVM_OKU_M_MINT;

  if (!rpcUrl || !programId || !okuMMint) {
    throw new Error(
      "SVM_EXPECTED=true but SVM is not configured (need SVM_RPC_URL, SVM_LITE_PSM_PROGRAM_ID, SVM_OKU_M_MINT)"
    );
  }

  const reading = await readSvmSchedule(rpcUrl, programId, okuMMint);
  if (!reading) throw new Error("schedule read returned nothing (PsmConfig missing or layout changed)");
  return {
    chain: SVM_CHAIN_KEY,
    multiplier: reading.multiplier,
    rate: reading.schedule.ratePerSecond,
    effectiveRate: mirrorEffectiveRate(reading.schedule, BigInt(reading.chainTimeSec)),
    rateEnd: reading.schedule.rateEnd,
    pending: reading.schedule.pendingRatePerSecond,
    pendingRateEnd: reading.schedule.pendingRateEnd,
    totalSupply: reading.rawSupply,
    evaluatedAtSec: reading.chainTimeSec,
    computedOffChain: true,
  };
}

async function main() {
  logger.header("Cross-chain multiplier drift check");

  // Resolve the EXPECTED fleet first: `CHAINS` if set (names validated; the
  // mainnet scope gate is waived because this is read-only), else the
  // participating set the sampler and broadcaster use. Every chain in it must
  // produce a reading or the run reports INCOMPLETE COVERAGE — previously
  // unreadable chains were filtered out and one readable chain sufficed for
  // "All chains in agreement". To also check a non-participating deployment
  // (e.g. a stale pre-streaming mainnet), list it in CHAINS explicitly.
  // `parseChainsEnv` treats an empty `CHAINS=` as "unset".
  const requested = parseChainsEnv(process.env.CHAINS);
  const fleet = participatingChains({ requested, yesMainnet: true });

  // `SVM_EXPECTED=true` means "SVM carries supply; never report agreement
  // without checking it". A CHAINS filter that omits SVM would silently
  // bypass that guard. CHAINS is a scope knob, not an override for a declared
  // invariant, so this is a hard error rather than a warning.
  if (!fleet.includes(SVM_CHAIN_KEY) && process.env.SVM_EXPECTED === "true") {
    throw new Error(
      `SVM_EXPECTED=true but CHAINS=${process.env.CHAINS} excludes ` +
        `"${SVM_CHAIN_KEY}", so SVM would not be checked at all. Either add ` +
        `"${SVM_CHAIN_KEY}" to CHAINS, drop the CHAINS filter, or unset ` +
        `SVM_EXPECTED if you genuinely intend an EVM-only scan.`
    );
  }

  // SVM is expected when configured or SVM_EXPECTED=true (same rule as V̄).
  const expected = expectedValueChains({ requested: fleet, yesMainnet: true });
  if (fleet.includes(SVM_CHAIN_KEY) && !expected.includes(SVM_CHAIN_KEY)) {
    logger.warning(
      "SVM not configured (need SVM_RPC_URL, SVM_LITE_PSM_PROGRAM_ID, SVM_OKU_M_MINT) and " +
        "SVM_EXPECTED is unset — SVM is NOT being checked for drift. Set SVM_EXPECTED=true once SVM carries supply."
    );
  }
  logger.info(`Expected fleet: ${expected.join(", ")}`);

  const problems: Record<string, string> = {};
  const readings = (
    await Promise.all(
      expected.map(async (name) => {
        try {
          return name === SVM_CHAIN_KEY ? await readSvm() : await readChain(name);
        } catch (e: any) {
          problems[name] = e.message ?? String(e);
          logger.error(`${name}: UNREADABLE — ${problems[name]}`);
          return null;
        }
      })
    )
  ).filter((r): r is Reading => r !== null);

  const coverage = assessCoverage(expected, readings.map((r) => r.chain), problems);
  const reportIncomplete = () => {
    logger.error(
      `INCOMPLETE COVERAGE: ${coverage.missing.length}/${expected.length} expected chain(s) unreadable — ` +
        `${coverage.missing.join("; ")}. Agreement among the rest is NOT fleet agreement.`
    );
    process.exit(2);
  };

  if (readings.length === 0) reportIncomplete();

  for (const r of readings) {
    logger.info(
      `${r.chain.padEnd(14)}${r.computedOffChain ? "*" : " "}mult=${ethers.formatEther(r.multiplier)} ` +
        `rate=${describeRate(r.rate)} effective=${describeRate(r.effectiveRate)} ` +
        `end=${r.rateEnd === 0n ? "open" : new Date(Number(r.rateEnd) * 1000).toISOString()} ` +
        `pendingEnd=${r.pendingRateEnd === 0n ? "none" : new Date(Number(r.pendingRateEnd) * 1000).toISOString()}`
    );
  }

  let failed = false;

  // --- Multiplier spread ---
  //
  // Compared at each chain's own evaluation timestamp. That is exact for EVM
  // chains (block.timestamp tracks wall clock) but NOT for SVM, whose clock can
  // trail. The schedule-equality check below is the timestamp-independent one
  // and is the real catch-all; this spread check is reported with the skew made
  // explicit so a clock lag is not mistaken for a divergence.
  const evaluatedAt = readings.map((r) => r.evaluatedAtSec);
  const skewSec = Math.max(...evaluatedAt) - Math.min(...evaluatedAt);

  const mults = readings.map((r) => r.multiplier);
  const min = mults.reduce((a, b) => (a < b ? a : b));
  const max = mults.reduce((a, b) => (a > b ? a : b));
  const spreadBps = min === 0n ? 0n : ((max - min) * 10_000n) / min;

  if (spreadBps > TOLERANCE_BPS) {
    const skewNote =
      skewSec > 0
        ? ` Readings span ${skewSec}s of clock skew; on SVM a lagging ` +
          "Clock::unix_timestamp produces a LAGGING (self-correcting) multiplier, " +
          "not a permanent drift — check the schedule equality below before acting."
        : "";
    logger.error(
      `MULTIPLIER DRIFT: spread ${spreadBps} bps exceeds tolerance ${TOLERANCE_BPS} bps ` +
        `(min ${ethers.formatEther(min)} / max ${ethers.formatEther(max)}).` +
        ` Divergence is one-way — the multiplier is monotonic, so laggards must be run hot to catch up.${skewNote}`
    );
    failed = true;
  } else {
    logger.success(
      `Multiplier spread ${spreadBps} bps (within ${TOLERANCE_BPS} bps, ${skewSec}s read skew)`
    );
  }

  // --- Rate config equality ---
  const ref = readings[0];
  for (const r of readings.slice(1)) {
    if (r.rate !== ref.rate) {
      logger.error(`RATE MISMATCH: ${r.chain} rate=${r.rate} vs ${ref.chain} rate=${ref.rate}`);
      failed = true;
    }
    if (r.rateEnd !== ref.rateEnd) {
      logger.error(`RATE-END MISMATCH: ${r.chain} end=${r.rateEnd} vs ${ref.chain} end=${ref.rateEnd}`);
      failed = true;
    }
    if (r.pending !== ref.pending) {
      logger.error(`PENDING MISMATCH: ${r.chain} pending=${r.pending} vs ${ref.chain} pending=${ref.pending}`);
      failed = true;
    }
    if (r.pendingRateEnd !== ref.pendingRateEnd) {
      logger.error(
        `PENDING-END MISMATCH: ${r.chain} pendingEnd=${r.pendingRateEnd} vs ${ref.chain} pendingEnd=${ref.pendingRateEnd}`
      );
      failed = true;
    }
  }

  // --- Accrual liveness + upcoming expiry ---
  //
  // "Has accrual stopped?" is answered by the EFFECTIVE rate, not by whether
  // `rateEnd` has passed. `computeMultiplier` only falls back to PRECISION
  // once the active AND pending windows have BOTH elapsed — the active window
  // expiring merely hands accrual over to the staged successor, which is the
  // normal, designed transition at every epoch boundary.
  //
  // Do NOT test `now >= rateEnd` here: that reports HALTED the moment the
  // active window ends, while the staged successor is still accruing.
  //
  // `effectiveRate` is the contract's own answer (`okuMEffectiveRatePerSecond`
  // on EVM, the TS mirror for SVM, which has no view functions), so it stays
  // correct for both stacks without duplicating the overhang logic here.
  const now = BigInt(Math.floor(Date.now() / 1000));
  const warnWindow = BigInt(EXPIRY_WARN_HOURS * 3600);
  for (const r of readings) {
    const state = classifyAccrual({
      effectiveRate: r.effectiveRate,
      rateEnd: r.rateEnd,
      pendingRateEnd: r.pendingRateEnd,
      now,
      precision: PRECISION,
    });

    if (state.halted) {
      logger.error(
        `${r.chain}: accrual HALTED — effective rate is PRECISION (no yield). ` +
          `Recover with setOkuMYieldRate / setOkuMYieldRateWithSuccessor; note ` +
          `setNextOkuMYieldRate reverts RateAlreadyExpired once rateEnd has passed.`
      );
      failed = true;
      continue;
    }

    // Still yielding. Report which segment is carrying it, and when accrual
    // actually runs out — that is the successor's end if the active window has
    // already handed over, otherwise the active window's own end.
    const { handedOver, runsOutAt } = state;

    if (handedOver) {
      const until =
        r.pendingRateEnd === 0n
          ? "an unbounded window"
          : new Date(Number(r.pendingRateEnd) * 1000).toISOString();
      logger.info(`${r.chain}: active window ended — running on staged successor until ${until}`);
    }

    if (isExpiringSoon(runsOutAt, now, warnWindow)) {
      const hrs = Number(runsOutAt - now) / 3600;
      logger.warning(
        `${r.chain}: accrual stops in ${hrs.toFixed(1)}h — ` +
          `${handedOver ? "re-anchor and stage the next window" : "stage the successor"}`
      );
    }
  }

  // --- Lag alarm (Cyfrin audit finding #2) ---
  //
  // A chain whose accrual stops before the fleet's sells OkuM below the fleet's
  // multiplier from that moment. Fire while there is still time to close its
  // PSM: the warm pauser pauses it before `stopsAt`, the cold allowance manager
  // zeroes its minter allowance, and only then is it unpaused and caught up.
  const lagRisks = findLagRisks(
    readings.map((r) => ({
      chain: r.chain,
      state: classifyAccrual({
        effectiveRate: r.effectiveRate,
        rateEnd: r.rateEnd,
        pendingRateEnd: r.pendingRateEnd,
        now,
        precision: PRECISION,
      }),
    })),
    now,
    BigInt(Math.round(LAG_ALARM_HOURS * 3600))
  );
  for (const risk of lagRisks) {
    const fleetUntil =
      risk.fleetStopsAt === 0n ? "an unbounded window" : new Date(Number(risk.fleetStopsAt) * 1000).toISOString();
    if (risk.kind === "lagging") {
      logger.error(
        `${risk.chain}: LAGGING THE FLEET — accrual halted while the fleet accrues until ${fleetUntil}. ` +
          `Its PSM mints are priced below the fleet: pause its PSM now (warm), zero its minter ` +
          `allowance (cold), then catch up (README § Chain lagging the fleet).`
      );
    } else {
      const hrs = Number(risk.stopsAt - now) / 3600;
      logger.error(
        `${risk.chain}: LAG IMMINENT — accrual stops in ${hrs.toFixed(1)}h ` +
          `(${new Date(Number(risk.stopsAt) * 1000).toISOString()}) while the fleet accrues until ${fleetUntil}. ` +
          `Stage its successor now; if it cannot land in time, pause its PSM (warm) before then and ` +
          `zero its minter allowance (README § Chain lagging the fleet).`
      );
    }
    failed = true;
  }

  // --- Epoch-grid alignment (optional — skipped unless EPOCH_ANCHOR_UNIX is set) ---
  // Catches a fat-fingered rateEnd on a single chain (the schedule is pushed
  // per chain and nothing on-chain enforces alignment) before it silently
  // desynchronises that chain's grid from every other chain's.
  if (EPOCH_ANCHOR_UNIX !== undefined && EPOCH_LENGTH_SECONDS !== undefined) {
    for (const r of readings) {
      if (r.rateEnd === 0n) continue; // halted — no window to check
      const offGrid = distanceToGrid(Number(r.rateEnd), EPOCH_ANCHOR_UNIX, EPOCH_LENGTH_SECONDS);
      if (offGrid > EPOCH_GRID_TOLERANCE_SECONDS) {
        logger.error(
          `${r.chain}: EPOCH-GRID MISALIGNMENT — rateEnd=${r.rateEnd} is ${offGrid}s off the ` +
            `declared grid (anchor=${EPOCH_ANCHOR_UNIX}, length=${EPOCH_LENGTH_SECONDS}s, ` +
            `tolerance=${EPOCH_GRID_TOLERANCE_SECONDS}s). This chain's epoch boundary has drifted ` +
            `from the rest of the fleet.`
        );
        failed = true;
      }
    }
  } else {
    logger.info("Epoch-grid alignment check skipped (set EPOCH_ANCHOR_UNIX + EPOCH_LENGTH_SECONDS to enable)");
  }

  // --- Cumulative distributed-vs-realized reporting (diagnostic only, does not fail the check) ---
  // Reads the LOCAL reference-implementation carry ledger (see carryLedger.ts —
  // this is not yet a durable/shared store; see EVM/docs/epoch-accounting.md
  // § Reference implementation status). Reports the
  // cumulative-conservation identity: cumulativeAchieved = cumulativeRealised -
  // outstandingCarry. This is internal bookkeeping against each entry's
  // measurement basis, not a guarantee about literal on-chain dollars paid —
  // see "Two V's" in yieldRate.ts.
  const ledgerSummary = summarizeLedger();
  if (ledgerSummary.epochCount > 0) {
    logger.info(
      `Carry ledger: ${ledgerSummary.epochCount} epoch(s) recorded, ` +
        `cumulative realised $${ledgerSummary.cumulativeRealisedYieldUsd.toLocaleString(undefined, { maximumFractionDigits: 2 })}, ` +
        `cumulative achieved (bookkeeping) $${ledgerSummary.cumulativeAchievedUsd.toLocaleString(undefined, { maximumFractionDigits: 2 })}, ` +
        `outstanding carry $${ledgerSummary.outstandingCarryUsd.toLocaleString(undefined, { maximumFractionDigits: 2 })}`
    );
  } else {
    logger.info("Carry ledger: no entries recorded yet");
  }

  if (failed) {
    logger.error(`Drift check FAILED${coverage.complete ? "" : " (and coverage is INCOMPLETE — see below)"}`);
    if (!coverage.complete) logger.error(`Unreadable: ${coverage.missing.join("; ")}`);
    process.exit(1);
  }
  if (!coverage.complete) reportIncomplete();
  logger.success(`All ${expected.length} expected chains in agreement (${expected.join(", ")})`);
}

if (require.main === module) {
  main().catch((e) => {
    logger.error(e.message ?? String(e));
    process.exit(1);
  });
}

// NOTE: not exercised by the operator drill (test/hardhat/drill/operatorDrill.test.ts).
// This script is inherently multi-chain (reads via `new ethers.JsonRpcProvider(rpcUrl)`
// per configured chain name) — a single local in-process hardhat network has no
// cross-chain drift to detect and no second chain to compare against.
