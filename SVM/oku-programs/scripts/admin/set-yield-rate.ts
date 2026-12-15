/**
 * Publish the OkuM rate schedule (rateManager-only): the normal operator path for
 * yield. The operator publishes a per-second RATE and a bounded window; the
 * multiplier follows from elapsed time. (`set-multiplier.ts` is an emergency
 * override, not part of this flow.)
 *
 *   --mode=active      set_okum_yield_rate(rate, end)
 *   --mode=successor   set_next_okum_yield_rate(rate, pendingEnd)
 *   --mode=atomic      set_okum_yield_rate_with_successor(rate, end, next, nextEnd)
 *
 * CROSS-CHAIN: these integers MUST be byte-identical to those sent to every
 * EVM deployment; nothing on-chain detects divergence. `atomic` re-anchors the
 * active rate and arms the next epoch in one tx.
 *
 * Usage:
 *   NETWORK=devnet tsx scripts/admin/set-yield-rate.ts --mode=active --apy=0.05 --days=30
 *   NETWORK=devnet tsx scripts/admin/set-yield-rate.ts --mode=active --rate=<wad> --end=<unix>
 *   NETWORK=devnet tsx scripts/admin/set-yield-rate.ts --mode=atomic \
 *       --rate=<wad> --end=<unix> --next-rate=<wad> --next-end=<unix>
 *   --dry-run | --yes-i-mean-it-on-mainnet
 *
 * CATCH-UP (this chain lags the others; `active` / `atomic` only): replace
 * --rate/--apy with `--target-multiplier=<wad>` and the minimal rate that reaches it
 * at `--end` is derived. Must be sent while the PSM is UNPAUSED (cold key); a paused
 * yielding write reverts `Paused`.
 *   NETWORK=devnet tsx scripts/admin/set-yield-rate.ts --mode=active \
 *       --target-multiplier=<wad> --end=<unix>
 * "Now" for the window is the chain's Clock, which is what the program anchors at, never
 * wall clock (it can lag by tens of seconds).
 *
 * Rates are WAD (1e18); `1e18` means "no yield". Rates below PRECISION are
 * rejected on-chain (no representation of a loss).
 */

import * as anchor from '@anchor-lang/core';
import { BN, Program } from '@anchor-lang/core';
import { PublicKey } from '@solana/web3.js';
import { LitePsm } from '../../target/types/lite_psm';
import { createProvider, detectNetwork } from '../utils/network';
import { loadDeploymentStrict } from '../utils/addressBook';
import { litePsmProgram } from '../utils/program';
import { logger } from '../utils/logger';
import { derivePsmConfigPDA } from '../utils/pdaHelpers';
import { resolveRoleSigner, describeRoleSigner } from '../utils/roleSigner';
import { chainNowSec } from '../utils/chainClock';
import { assertRearmWindow } from './_lib/rearm-window';
import { confirmIfMainnet, isDryRun, summaryBlock } from './_lib/confirm';
import {
  PRECISION,
  MAX_RATE,
  computeMultiplier,
  scheduleFromConfig,
  ratePerSecondForApy,
  catchUpRate,
} from "@okumoney/yield-tooling";

function parseArg(name: string): string | undefined {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.split('=')[1] : undefined;
}

/** Resolve a rate from either an explicit WAD integer or a declared APY. */
function resolveRate(rateArg?: string, apyArg?: string, label = 'rate'): bigint {
  if (rateArg && apyArg) {
    throw new Error(`Pass either --${label} or --apy for ${label}, not both.`);
  }
  if (rateArg) {
    const r = BigInt(rateArg);
    if (r < PRECISION) {
      throw new Error(
        `--${label}=${r} is below PRECISION (${PRECISION}). The multiplier is ` +
          `monotonic; a sub-unity rate has no on-chain representation. To stop ` +
          `paying, pass exactly ${PRECISION} with --end=0.`,
      );
    }
    if (r > MAX_RATE) throw new Error(`--${label}=${r} exceeds MAX_RATE (${MAX_RATE}).`);
    return r;
  }
  if (apyArg) return ratePerSecondForApy(Number(apyArg));
  throw new Error(`Required: --${label}=<wad> or --apy=<decimal, e.g. 0.05>`);
}

/**
 * Catch-up: derive the active rate from `--target-multiplier=<wad>` so this chain
 * reaches that multiplier at `end` (see `catchUpRate`). For a chain that lags the
 * others, e.g. after a pause outlasted the armed window. Mutually exclusive with
 * `--rate` / `--apy`. The write must land while UNPAUSED; a late landing leaves the
 * chain marginally below target, never above, PROVIDED the window starts from the chain's
 * own clock (`nowSec` here is the Clock sysvar, not `Date.now()`; see `chainClock.ts`).
 */
function resolveCatchUpRate(
  targetArg: string,
  currentMultiplier: bigint,
  end: number,
  nowSec: number,
): bigint {
  if (parseArg('rate') || parseArg('apy')) {
    throw new Error('--target-multiplier is mutually exclusive with --rate / --apy.');
  }
  const rate = catchUpRate({
    currentMultiplier,
    targetMultiplier: BigInt(targetArg),
    windowSeconds: BigInt(end - nowSec),
  });
  logger.info(`catch-up rate (wad): ${rate} (target ${targetArg} at ${end}, from ${currentMultiplier})`);
  return rate;
}

/** Resolve an absolute unix expiry from `--end` or a relative `--days`. */
function resolveEnd(endArg: string | undefined, daysArg: string | undefined, nowSec: number): number {
  if (endArg !== undefined) return Number(endArg);
  if (daysArg !== undefined) return nowSec + Math.round(Number(daysArg) * 86_400);
  throw new Error('Required: --end=<unix seconds> or --days=<n>');
}

async function main() {
  const network = detectNetwork();
  const mode = parseArg('mode') ?? 'active';
  logger.header(`set yield rate — mode=${mode} (${network})`);

  const provider = createProvider(network);
  anchor.setProvider(provider);
  const deployment = loadDeploymentStrict(network);
  if (!deployment?.programs?.litePsm) throw new Error(`No deployment for ${network}.`);

  const litePsmId = new PublicKey(deployment.programs.litePsm);
  const program = litePsmProgram(deployment, provider);
  const [psmConfig] = derivePsmConfigPDA(litePsmId);

  const cfg: any = await program.account.psmConfig.fetch(psmConfig);
  const rateManager = resolveRoleSigner(provider, cfg, 'rateManager');
  const schedule = scheduleFromConfig(cfg);
  // Chain time, the clock the program anchors at. `Date.now()` can run ahead of it, which
  // makes the on-chain window longer than the one a catch-up rate was derived for.
  const nowSec = await chainNowSec(provider.connection);
  const currentMultiplier = computeMultiplier(schedule, BigInt(nowSec));

  const common = {
    'config PDA': psmConfig.toBase58(),
    'signer (rateManager)': describeRoleSigner('rateManager', rateManager),
    'current multiplier (wad)': currentMultiplier.toString(),
    'current rate (wad)': schedule.ratePerSecond.toString(),
    'current rateEnd': schedule.rateEnd.toString(),
    'current pendingRate (wad)': schedule.pendingRatePerSecond.toString(),
    'current pendingRateEnd': schedule.pendingRateEnd.toString(),
  };

  // Loud warning: an expired window means accrual has already HALTED.
  if (schedule.rateEnd !== 0n && BigInt(nowSec) > schedule.rateEnd) {
    const pendingLive = schedule.pendingRateEnd !== 0n && BigInt(nowSec) <= schedule.pendingRateEnd;
    logger.warning(
      pendingLive
        ? 'Active window has expired; the SUCCESSOR is currently accruing.'
        : 'Active window has expired and no successor is live — ACCRUAL IS HALTED on this chain.',
    );
  }

  let method;
  let summary: Record<string, string>;

  if (mode === 'successor') {
    const rate = resolveRate(parseArg('rate'), parseArg('apy'));
    const end = resolveEnd(parseArg('end'), parseArg('days'), nowSec);
    if (schedule.rateEnd === 0n) {
      throw new Error(
        'Cannot stage a successor: no active rate window is set (rateEnd == 0). ' +
          'Publish an active rate first with --mode=active.',
      );
    }
    if (BigInt(end) <= schedule.rateEnd) {
      throw new Error(
        `Successor expiry ${end} must be strictly after the active rateEnd ` +
          `${schedule.rateEnd}.`,
      );
    }
    summary = { ...common, mode, 'successor rate (wad)': rate.toString(), 'successor end': String(end) };
    method = program.methods
      .setNextOkumYieldRate(new BN(rate.toString()), new BN(end))
      .accountsPartial({ rateManager: rateManager.authority, config: psmConfig })
      .signers(rateManager.signers);
  } else if (mode === 'atomic') {
    const end = resolveEnd(parseArg('end'), parseArg('days'), nowSec);
    const target = parseArg('target-multiplier');
    const rate = target
      ? resolveCatchUpRate(target, currentMultiplier, end, nowSec)
      : resolveRate(parseArg('rate'), parseArg('apy'));
    const nextRate = resolveRate(parseArg('next-rate'), parseArg('next-apy'), 'next-rate');
    const nextEnd = Number(
      parseArg('next-end') ?? (() => { throw new Error('Required: --next-end=<unix seconds>'); })(),
    );
    if (nextEnd <= end) throw new Error(`--next-end (${nextEnd}) must be after --end (${end}).`);
    assertRearmWindow(schedule, nowSec, rate, end);
    summary = {
      ...common,
      mode,
      'active rate (wad)': rate.toString(),
      'active end': String(end),
      'successor rate (wad)': nextRate.toString(),
      'successor end': String(nextEnd),
    };
    method = program.methods
      .setOkumYieldRateWithSuccessor(
        new BN(rate.toString()),
        new BN(end),
        new BN(nextRate.toString()),
        new BN(nextEnd),
      )
      .accountsPartial({ rateManager: rateManager.authority, config: psmConfig })
      .signers(rateManager.signers);
  } else if (mode === 'active') {
    const target = parseArg('target-multiplier');
    let rate: bigint;
    let end: number;
    if (target) {
      end = resolveEnd(parseArg('end'), parseArg('days'), nowSec);
      rate = resolveCatchUpRate(target, currentMultiplier, end, nowSec);
    } else {
      rate = resolveRate(parseArg('rate'), parseArg('apy'));
      end = rate === PRECISION ? 0 : resolveEnd(parseArg('end'), parseArg('days'), nowSec);
    }
    // Halting is the one case with no window.
    const halting = rate === PRECISION;
    if (!halting && end <= nowSec) {
      throw new Error(
        `--end=${end} is not in the future. Every yielding rate must carry a ` +
          `bounded window so an unattended schedule halts rather than running on.`,
      );
    }
    assertRearmWindow(schedule, nowSec, rate, end);
    summary = {
      ...common,
      mode: halting ? 'active (HALT)' : 'active',
      'new rate (wad)': rate.toString(),
      'new end': halting ? '0 (halted)' : String(end),
    };
    method = program.methods
      .setOkumYieldRate(new BN(rate.toString()), new BN(end))
      .accountsPartial({ rateManager: rateManager.authority, config: psmConfig })
      .signers(rateManager.signers);
  } else {
    throw new Error(`Unknown --mode=${mode}. Expected one of: active, successor, atomic.`);
  }

  logger.info(summaryBlock('set yield rate', summary));
  logger.warning(
    'Broadcast the IDENTICAL integers to every other chain. Cross-chain ' +
      'multiplier agreement has no on-chain enforcement layer.',
  );

  if (isDryRun()) return logger.success('--dry-run set; not submitting.');
  await confirmIfMainnet(network, `set yield rate (${mode}) on mainnet`, provider.connection);

  const sig = await method.rpc();
  logger.success(`tx: ${sig}`);

  const after = scheduleFromConfig((await program.account.psmConfig.fetch(psmConfig)) as any);
  logger.info(
    summaryBlock('schedule after', {
      'rate (wad)': after.ratePerSecond.toString(),
      rateEnd: after.rateEnd.toString(),
      'pendingRate (wad)': after.pendingRatePerSecond.toString(),
      pendingRateEnd: after.pendingRateEnd.toString(),
      'base (wad)': after.baseMultiplier.toString(),
      'multiplier now (wad)': computeMultiplier(after, BigInt(await chainNowSec(provider.connection))).toString(),
    }),
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    logger.error(`Failed: ${err.message ?? String(err)}`);
    console.error(err);
    process.exit(1);
  });
