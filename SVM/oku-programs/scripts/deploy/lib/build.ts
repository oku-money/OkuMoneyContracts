/**
 * Program build utilities.
 *
 * A fork build compiles the programs under the FORK program ids: the fork
 * keypairs are copied over `target/deploy/<prog>-keypair.json` and
 * `anchor keys sync` rewrites `declare_id!` and `Anchor.toml` to match. All of
 * that mutates the live workspace, so it must be undone on every exit path —
 * a leftover fork keypair or fork `declare_id!` is exactly what lets a later
 * live upgrade compile for the wrong id (audit U-04). `withForkBuild` owns
 * that lifecycle: it records each live keypair (or its absence) BEFORE the
 * first mutation and restores in `finally`, including deleting keypairs that
 * did not exist, then re-syncs ids.
 */

import { execSync } from 'child_process';
import { readFileSync, existsSync, writeFileSync, unlinkSync, copyFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { Keypair } from '@solana/web3.js';
import { logger } from '../../utils/logger';
import { deployInstance, instanceKeypairDir } from '../../config/instance';

const PROGRAMS = ['lite_psm'];

/** prog -> original keypair bytes, or null if no live keypair existed. */
export type KeypairBackup = Record<string, Buffer | null>;

function livePath(prog: string): string {
  return join(process.cwd(), 'target/deploy', `${prog}-keypair.json`);
}

/** Snapshot the live keypairs (or their absence). Call before any mutation. */
export function backupLiveKeypairs(): KeypairBackup {
  const backup: KeypairBackup = {};
  for (const prog of PROGRAMS) {
    const p = livePath(prog);
    backup[prog] = existsSync(p) ? readFileSync(p) : null;
  }
  return backup;
}

/** Put the live keypairs back exactly as they were, then re-sync ids. */
export function restoreOriginalKeypairs(backup: KeypairBackup): void {
  logger.info('Restoring live program keypairs and declare_id!...');
  for (const [prog, data] of Object.entries(backup)) {
    const p = livePath(prog);
    if (data === null) {
      if (existsSync(p)) unlinkSync(p);
    } else {
      writeFileSync(p, data);
    }
  }
  // Always re-sync: `anchor keys sync` may have rewritten declare_id! and
  // Anchor.toml even if the build itself failed. With an absent keypair there
  // is nothing to sync from, so the operator is told to check by hand.
  if (Object.values(backup).every((d) => d !== null)) {
    execSync('anchor keys sync', { stdio: 'pipe' });
  } else {
    logger.warning(
      'No live keypair existed before the fork build; check declare_id! and Anchor.toml ' +
        'against deployments/<network>.json (git diff programs/ Anchor.toml).'
    );
  }
}

function anchorBuild(): void {
  logger.info('Running anchor build...');
  execSync('anchor build', { stdio: 'inherit' });
  logger.success('Programs built');
}

/**
 * Directory holding the program keypair(s) a deploy uses: `target/deploy-fork`
 * for a fork, else the selected instance's (`target/deploy` for the default
 * instance, `target/deploy-<instance>` otherwise; config/instance.ts).
 */
export function programKeypairDir(isFork: boolean): string {
  return isFork ? join(process.cwd(), 'target/deploy-fork') : instanceKeypairDir(process.cwd());
}

/**
 * Create a non-default instance's program keypair on first use. Only a fresh
 * instance reaches this (an existing one has its keypair, and after the first
 * deploy the id is in its deployment file, which is what upgrades use).
 */
function ensureInstanceKeypair(dir: string, prog: string): void {
  const p = join(dir, `${prog}-keypair.json`);
  if (existsSync(p)) return;
  mkdirSync(dir, { recursive: true });
  const kp = Keypair.generate();
  writeFileSync(p, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  logger.warning(
    `Generated program keypair for instance "${deployInstance()}": ${p} -> ${kp.publicKey.toBase58()}. ` +
      `Back it up until the program is deployed (it is gitignored under target/).`
  );
}

/**
 * Build the programs under the ids this deploy targets, run `fn` (the deploy),
 * and leave the workspace's ids as they were.
 *
 *   - default instance, live: plain `anchor build` against the live ids.
 *   - fork, or a non-default instance: swap that keypair dir's keypairs into
 *     target/deploy, `anchor keys sync`, build, run `fn`, then restore — on
 *     success AND on any failure.
 *
 * The restore puts back keypairs, declare_id! and Anchor.toml, but NOT
 * target/deploy/*.so or target/idl: they stay built for the swapped-in ids
 * until the next `anchor build`. Admin scripts are unaffected (they bind the
 * program id from the deployment file, utils/program.ts); the upgrade script's
 * identity check refuses such a build for any other program.
 */
export async function withProgramsBuilt<T>(isFork: boolean, fn: () => Promise<T>): Promise<T> {
  logger.nextStep('Building Programs');
  const srcDir = programKeypairDir(isFork);
  const liveDir = join(process.cwd(), 'target/deploy');
  if (!isFork && srcDir === liveDir) {
    anchorBuild();
    return fn();
  }
  if (!isFork) {
    for (const prog of PROGRAMS) ensureInstanceKeypair(srcDir, prog);
  }

  const backup = backupLiveKeypairs();
  try {
    logger.info(`Preparing ${isFork ? 'fork' : `instance "${deployInstance()}"`} build (keypairs from ${srcDir})...`);
    for (const prog of PROGRAMS) {
      const srcPath = join(srcDir, `${prog}-keypair.json`);
      if (!existsSync(srcPath)) {
        throw new Error(`Program keypair not found: ${srcPath}. Run: solana-keygen new -o ${srcPath}`);
      }
      copyFileSync(srcPath, livePath(prog));
    }
    logger.info('Syncing program IDs...');
    execSync('anchor keys sync', { stdio: 'pipe' });
    anchorBuild();
    return await fn();
  } finally {
    restoreOriginalKeypairs(backup);
    logger.warning(
      'target/deploy/*.so and target/idl are still built for the swapped-in program id; ' +
        'run `anchor build` before upgrading the default instance.'
    );
  }
}
