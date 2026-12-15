/**
 * Grant ONLY `OKUM_RATE_MANAGER` on OkuMoney to an additional address.
 *
 * Additive and idempotent: it never revokes anything, never touches any other
 * role or contract, and skips the tx when the grantee already holds the role.
 * Use this instead of `grantRoles.ts` when you want one extra rate-setter:
 * `grantRoles.ts` hands MASTER_EOA the whole operational set (mint/burn, caps,
 * PSM buffer, ...) and is not parameterised per role.
 *
 * `OKUM_RATE_MANAGER` governs the OkuMoney multiplier / yield-rate schedule,
 * and through OkuDollar's delegation, OkuDollar's too. It includes
 * `setOkuMMultiplier` (override up to MAX_MULTIPLIER), so treat the grantee as
 * highly privileged. See ../../../AUTHORITY-MATRIX.md (E1-E4).
 *
 * Usage (env vars, not `--flags`; see scripts/utils/cli.ts):
 *   GRANTEE=0x... DRY_RUN=1 npx hardhat run scripts/operator/grantRateManager.ts --network sepolia
 *   GRANTEE=0x...           npx hardhat run scripts/operator/grantRateManager.ts --network sepolia
 *
 *   # bsc / arbitrum (internal test deployments only):
 *   GRANTEE=0x... YES_MAINNET=true INTERNAL_TESTING_MAINNET=true \
 *     npx hardhat run scripts/operator/grantRateManager.ts --network arbitrum
 *
 * Environment:
 *   GRANTEE                    Required. Address to receive the role.
 *   ROLE                       Optional. OKUM_RATE_MANAGER (default) or OKUM_ALLOWANCE_MANAGER.
 *   DRY_RUN=1                  Read-only preview (no PRIVATE_KEY needed).
 *   YES_MAINNET=true           Required to broadcast on a mainnet network.
 *   INTERNAL_TESTING_MAINNET=true
 *                              Required (with YES_MAINNET) on bsc/arbitrum; any
 *                              other mainnet is refused outright.
 *   CONFIRMATIONS=N            Confirmations to wait per tx (default 2).
 */

import { ethers } from "hardhat";
import { getAddress, isAddress } from "ethers";
import { resolveNetworkContext } from "../utils/networkContext";
import { hasAddress, loadAddress } from "../utils/addressBook";
import { getDeployedContract } from "../utils/deploy";
import { ROLES } from "../config/roles";
import { logger } from "../utils/logger";
import { DEV_WALLET_ADDRESS } from "../config/chains";
import {
  isMainnetNetwork,
  isInternalTestingMainnet,
  isInternalTestingMainnetConfirmed,
} from "../utils/mainnetGuard";
import { recordRoleGrant, buildAddressLabels, labelFor } from "../utils/roleRegistry";
import { isDryRun, runMain } from "../utils/cli";

// ROLE env selects which OkuMoney role to grant; defaults to OKUM_RATE_MANAGER.
const ALLOWED_ROLES = ["OKUM_RATE_MANAGER", "OKUM_ALLOWANCE_MANAGER"] as const;
type AllowedRole = (typeof ALLOWED_ROLES)[number];
const ROLE_NAME: AllowedRole = (() => {
  const r = process.env.ROLE ?? "OKUM_RATE_MANAGER";
  if (!(ALLOWED_ROLES as readonly string[]).includes(r)) {
    throw new Error(`ROLE must be one of ${ALLOWED_ROLES.join(", ")} (got "${r}")`);
  }
  return r as AllowedRole;
})();
const CONTRACT_NAME = "OkuMoney";

function assertMayBroadcast(networkName: string, dryRun: boolean) {
  if (!isMainnetNetwork(networkName) || dryRun) return;
  if (isInternalTestingMainnetConfirmed(networkName)) {
    logger.warning(`INTERNAL_TESTING_MAINNET: granting ${ROLE_NAME} on ${networkName}.`);
    return;
  }
  if (isInternalTestingMainnet(networkName)) {
    throw new Error(`INTERNAL_TESTING_MAINNET is set for ${networkName} but YES_MAINNET=true is not.`);
  }
  throw new Error(
    `Refusing to broadcast on ${networkName}: only bsc/arbitrum internal test deployments ` +
      `(INTERNAL_TESTING_MAINNET=true + YES_MAINNET=true) may be granted directly. ` +
      `Use grantRolesMainnet.ts for any network carrying real funds.`
  );
}

runMain(async () => {
  const dryRun = isDryRun();
  const granteeRaw = process.env.GRANTEE;
  if (!granteeRaw || !isAddress(granteeRaw)) {
    throw new Error("Required: GRANTEE=<valid address>");
  }
  const grantee = getAddress(granteeRaw); // also rejects a bad mixed-case checksum

  const ctx = await resolveNetworkContext();
  const { networkName, bookKey, isFork } = ctx;
  assertMayBroadcast(networkName, dryRun);

  logger.header(`Grant ${ROLE_NAME} -> ${grantee} (${networkName}${dryRun ? " — DRY_RUN" : ""})`);

  if (!hasAddress(bookKey, CONTRACT_NAME)) {
    throw new Error(`No ${CONTRACT_NAME} entry in the address book for "${bookKey}"`);
  }
  const addr = loadAddress(bookKey, CONTRACT_NAME);
  const code = await ethers.provider.getCode(addr);
  if (code === "0x" || code === "0x0") {
    throw new Error(`No bytecode at ${CONTRACT_NAME} ${addr} on ${networkName}`);
  }
  logger.info(`${CONTRACT_NAME}: ${addr} (book key "${bookKey}")`);

  const [primary] = await ethers.getSigners();
  const signerAddress = primary?.address ?? DEV_WALLET_ADDRESS;
  const signer = primary ?? new ethers.VoidSigner(DEV_WALLET_ADDRESS, ethers.provider);
  const contract = (await getDeployedContract(CONTRACT_NAME, addr)).connect(signer) as any;
  const roleHash = ROLES[ROLE_NAME];

  if (!(await contract.hasRole(ROLES.DEFAULT_ADMIN_ROLE, signerAddress))) {
    if (!dryRun) {
      throw new Error(`${signerAddress} does not hold DEFAULT_ADMIN_ROLE on ${CONTRACT_NAME} ${addr}`);
    }
    logger.warning(`DRY_RUN: ${signerAddress} lacks DEFAULT_ADMIN_ROLE here; a live run would fail.`);
  }

  if (await contract.hasRole(roleHash, grantee)) {
    logger.info(`${grantee} already holds ${ROLE_NAME} — nothing to do`);
    return;
  }
  if (dryRun) {
    logger.info(`would grant ${ROLE_NAME} to ${grantee} (DRY_RUN)`);
    return;
  }

  const confirmations = isFork ? 1 : Number(process.env.CONFIRMATIONS ?? 2);
  logger.info(`grantRole(${ROLE_NAME}, ${grantee}) from ${signerAddress}...`);
  const tx = await contract.grantRole(roleHash, grantee);
  const receipt = await tx.wait(confirmations);
  logger.success(`granted in block ${receipt.blockNumber} (tx ${receipt.hash})`);

  if (!(await contract.hasRole(roleHash, grantee))) {
    throw new Error(`Post-grant hasRole read is false for ${grantee} (RPC lag? re-run to verify)`);
  }

  if (!isFork) {
    const labels = buildAddressLabels(bookKey);
    const rec = recordRoleGrant({
      at: new Date().toISOString(),
      chain: bookKey,
      contract: CONTRACT_NAME,
      contractAddress: addr,
      role: ROLE_NAME,
      roleHash,
      grantee,
      granteeLabel: labelFor(grantee, labels),
      action: "grant",
      granter: signerAddress,
      txHash: receipt.hash,
      script: "operator/grantRateManager.ts",
    });
    if (!rec.ok) logger.warning(`granted on-chain, but LEDGER WRITE FAILED: ${rec.error}`);
  }
});
