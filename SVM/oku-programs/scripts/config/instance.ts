/**
 * Deployment instances: independent lite_psm deployments on the SAME cluster,
 * e.g. one the staging backend uses and another for the dev backend. Mirror
 * of `EVM/scripts/config/instance.ts`; selected with the same `OKU_INSTANCE`
 * env var.
 *
 * `PsmConfig` is a singleton PDA (`["psm_config"]`), so each instance is its
 * own PROGRAM with its own program ID. Unset `OKU_INSTANCE` means the default
 * instance, `staging`: the deployment that predates instances, whose files,
 * keypair and Anchor.toml section are unchanged.
 *
 * Any other instance:
 *   - deployment file   deployments/<instance>/<network>.json
 *   - program keypair   target/deploy-<instance>/lite_psm-keypair.json
 *                       (the build swaps it in, syncs ids, builds, restores;
 *                       see deploy/lib/build.ts)
 *   - IDL snapshots     deployments/idl/<instance>-<network>-…
 *   - registry          testnet-addresses.json → instances.<instance>.svm
 *   - Anchor.toml       no section (it only describes the default instance)
 */

import * as path from 'path';

export const INSTANCE_ENV = 'OKU_INSTANCE';
export const DEFAULT_INSTANCE = 'staging';

const INSTANCE_RE = /^[a-z][a-z0-9-]{0,31}$/;

export function assertInstanceName(name: string): string {
  if (!INSTANCE_RE.test(name)) {
    throw new Error(
      `${INSTANCE_ENV}="${name}" is not a valid instance name ` +
        `(lowercase letters, digits and '-', starting with a letter, at most 32 chars)`
    );
  }
  return name;
}

/** The selected instance: `OKU_INSTANCE`, else {@link DEFAULT_INSTANCE}. */
export function deployInstance(): string {
  const raw = (process.env[INSTANCE_ENV] || '').trim();
  return raw ? assertInstanceName(raw) : DEFAULT_INSTANCE;
}

export function isDefaultInstance(instance: string = deployInstance()): boolean {
  return instance === DEFAULT_INSTANCE;
}

/** `deployments/` sub-path holding `instance`'s files ('' for the default instance). */
export function instanceDeploymentsSubdir(instance: string = deployInstance()): string {
  return isDefaultInstance(instance) ? '' : assertInstanceName(instance);
}

/**
 * Directory of the program keypair a LIVE build of `instance` uses:
 * `target/deploy` for the default instance, `target/deploy-<instance>` otherwise.
 */
export function instanceKeypairDir(root: string, instance: string = deployInstance()): string {
  return isDefaultInstance(instance)
    ? path.join(root, 'target', 'deploy')
    : path.join(root, 'target', `deploy-${assertInstanceName(instance)}`);
}

/**
 * Treasury key of each instance: the backend's reserve vault that operates
 * the instance's direct mint/burn and buffer deposits (`authorities.ts`).
 * Must differ from the deployer (role_admin): the init guard rejects any
 * granular role equal to role_admin.
 */
export const INSTANCE_SVM_TREASURIES: Readonly<Record<string, string>> = {
  // Fordefi Solana vault.
  staging: '5Miw5ZQ4vT8MBSFcp8vtwearNpZiXZVa43WrRZDpXbzT',
  // local-treasury-sol.
  dev: 'yCZWys1d4tBn8MmZPwG1MmCRt9R6MNb7o9g4Hd1WGRH',
};
