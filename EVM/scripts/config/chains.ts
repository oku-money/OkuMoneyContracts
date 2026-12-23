/**
 * Centralized configuration for all chain addresses and metadata
 *
 * This is the single source of truth for:
 * - External contract addresses (USDC, WETH, etc.) across all chains
 * - Whale addresses for fork testing
 * - Protocol addresses (Uniswap, Aave)
 * - Chain metadata (chain IDs, names, RPC URLs, explorers)
 */

// ============================================================================
// Chain Addresses
// ============================================================================

import { getAddress } from "ethers";
import { networkById } from "@gfxlabs/oku-chains";
import { rpcUrl } from "./rpc";
import { deployInstance } from "./instance";

/**
 * Native USDC for a mainnet chain, read from `@gfxlabs/oku-chains` (chain-config).
 *
 * Selection rule: the chain's `tokenList` entry whose symbol is EXACTLY "USDC".
 * Do NOT use `chain.token.usdcAddress`: on Arbitrum One it is the bridged USDC.e
 * (0xFF97...), while native USDC (0xaf88...) is only in `tokenList`. Bridged
 * variants are listed as "USDC.e", so the exact-symbol match excludes them.
 *
 * `override` is the in-repo escape hatch for a chain where chain-config is
 * missing the token or lists something other than the token we want as reserve;
 * it wins over chain-config. Nothing currently needs one. Throws rather than
 * guessing when there is no unique match and no override, because the PSM takes
 * this token as its one-time reserve.
 *
 * Testnets are not resolved here: chain-config does not define Base/Arbitrum
 * Sepolia, BSC testnet or OP Sepolia, and its Sepolia USDC differs from the
 * Circle token used below.
 */
export function resolveNativeUsdc(chainId: number, override?: string): string {
  if (override) return getAddress(override);
  const matches = networkById(chainId).tokenList.filter((t) => t.symbol === "USDC");
  if (matches.length !== 1) {
    throw new Error(
      `chain-config has ${matches.length} "USDC" entries for chainId ${chainId}; expected exactly 1. ` +
        `Pass an explicit override in scripts/config/chains.ts.`
    );
  }
  return getAddress(matches[0].address);
}

export interface ChainAddresses {
  tokens: {
    usdc: string;
    weth: string;
    dai?: string;
    usdt?: string;
  };
  whales?: {
    usdc?: string;
    weth?: string;
    dai?: string;
  };
  protocols?: {
    uniswapV3Factory?: string;
    uniswapV3Router?: string;
    aaveV3Pool?: string;
  };
}

/**
 * Canonical addresses for each supported chain
 */
export const CHAIN_ADDRESSES: Record<string, ChainAddresses> = {
  // Ethereum Mainnet
  mainnet: {
    tokens: {
      usdc: resolveNativeUsdc(1),
      weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
      dai: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
      usdt: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    },
    whales: {
      usdc: "0x37305B1cD40574E4C5Ce33f8e8306Be057fD7341", // ~$250M USDC
      weth: "0x8EB8a3b98659Cce290402893d0123abb75E3ab28", // Avalanche Bridge
      dai: "0x5d3a536E4D6DbD6114cc1Ead35777bAB948E3643", // Compound cDAI
    },
    protocols: {
      uniswapV3Factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      uniswapV3Router: "0xE592427A0AEce92De3Edee1F18E0157C05861564",
      aaveV3Pool: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
    },
  },

  // Optimism Mainnet
  optimism: {
    tokens: {
      usdc: resolveNativeUsdc(10),
      weth: "0x4200000000000000000000000000000000000006",
      dai: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
      usdt: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
    },
    whales: {
      usdc: "0xf89d7b9c864f589bbF53a82105107622B35EaA40", // ~$40M USDC
      weth: "0x85149247691df622eaF1a8Bd0CaFd40BC45154a9", // Op Bridge
    },
    protocols: {
      uniswapV3Factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      uniswapV3Router: "0xE592427A0AEce92De3Edee1F18E0157C05861564",
      aaveV3Pool: "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
    },
  },

  // Arbitrum One
  arbitrum: {
    tokens: {
      usdc: resolveNativeUsdc(42161), // native USDC (not USDC.e); see resolveNativeUsdc
      weth: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
      dai: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
      usdt: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
    },
    whales: {
      usdc: "0x47c031236e19d024b42f8AE6780E44A573170703", // ~$100M USDC
      weth: "0x30B8C1c41d7652D57fC2DdAe0A27d6a4E906B13F", // Arb Bridge
    },
    protocols: {
      uniswapV3Factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      uniswapV3Router: "0xE592427A0AEce92De3Edee1F18E0157C05861564",
      aaveV3Pool: "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
    },
  },

  // Base
  base: {
    tokens: {
      usdc: resolveNativeUsdc(8453), // Native USDC (6 decimals)
      weth: "0x4200000000000000000000000000000000000006",
      dai: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb",
    },
    whales: {
      usdc: "0xcdac0d6c6c59727a65f871236188350531885c43", // ~$20M USDC
      weth: "0x49048044D57e1C92A77f79988d21Fa8fAF74E97e", // Base Bridge
    },
    protocols: {
      uniswapV3Factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
      uniswapV3Router: "0x2626664c2603336E57B271c5C0b26F421741e481",
      aaveV3Pool: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5",
    },
  },

  // BNB Smart Chain (BSC) Mainnet
  // NOTE: deploy script uses MockUSDC by default. The native Binance-Peg USDC
  // listed below has 18 decimals (NOT 6 like Ethereum/Base USDC), so
  // IERC20Metadata.decimals() returns 18 and `usdcDecimalMultiplier` resolves
  // to 1 rather than 1e12 in LitePSM.initialize.
  // Mint/redeem math at 18 decimals is covered by `test_MultiDecimal_18Dec_*`
  // in test/psm/LitePSM.t.sol; SKIP_MOCK_USDC=true on BSC is unblocked.
  bsc: {
    tokens: {
      usdc: resolveNativeUsdc(56), // Binance-Peg USDC (18 decimals)
      weth: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", // WBNB
    },
    whales: {
      usdc: "0xF977814e90dA44bFA03b6295A0616a897441aceC", // Binance hot wallet
    },
    protocols: {
      // PancakeSwap V3 (used in lieu of Uniswap V3 on BSC)
      uniswapV3Factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
      uniswapV3Router: "0x13f4EA83D0bd40E75C8222255bc855a974568Dd4",
      aaveV3Pool: "0x6807dc923806fE8Fd134338EABCA509979a7e0cB",
    },
  },

  // OP Sepolia (testnet) - uses MockUSDC via address book for deployments
  opSepolia: {
    tokens: {
      usdc: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7", // Circle's official OP Sepolia USDC (faucet)
      weth: "0x4200000000000000000000000000000000000006",
    },
    // No whales — testnet; MockUSDC is deployed and used instead via address book
  },

  // Eth Sepolia (testnet)
  sepolia: {
    tokens: {
      usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", // Circle's official Sepolia USDC
      weth: "0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9", // Sepolia WETH
    },
    // No whales — testnet; use MockUSDC for testing
  },

  // Base Sepolia (testnet)
  baseSepolia: {
    tokens: {
      usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", // Circle's official Base Sepolia USDC (6 decimals)
      weth: "0x4200000000000000000000000000000000000006", // Canonical Base Sepolia WETH (mirrors mainnet predeploy)
    },
    // No whales — testnet; deploy script defaults to MockUSDC.
  },

  // Arbitrum Sepolia (testnet)
  arbSepolia: {
    tokens: {
      usdc: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", // Circle's official Arbitrum Sepolia USDC (6 decimals)
      weth: "0x980B62Da83eFf3D4576C647993b0c1D7faf17c73", // Canonical Arbitrum Sepolia WETH
    },
    // No whales — testnet; deploy script defaults to MockUSDC.
  },

  // BNB Smart Chain Testnet (Chapel)
  // NOTE: like mainnet BSC, the canonical Binance-Peg USDC carries 18 decimals (NOT 6).
  // Live deploys here default to MockUSDC. See the `bsc` entry above for the current
  // status of the 18-decimal path (mint/redeem math is covered).
  bscTestnet: {
    tokens: {
      usdc: "0x64544969ed7EBf5f083679233325356EbE738930", // Binance-Peg USDC (testnet, 18 decimals)
      weth: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd", // WBNB testnet
    },
    // No whales — testnet; deploy script defaults to MockUSDC.
  },

  // Localhost (fork) - defaults to Sepolia fork
  // Uses Sepolia addresses since we fork Sepolia by default
  localhost: {
    tokens: {
      usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", // Sepolia USDC (Circle)
      weth: "0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9", // Sepolia WETH
    },
    // No whales on Sepolia fork — deploy MockUSDC for testing
  },
};

/**
 * Get addresses for a specific chain.
 *
 * Lookup is case-sensitive because the CHAIN_ADDRESSES keys (and the parallel
 * CHAIN_METADATA keys) use camelCase for multi-word chains (`opSepolia`,
 * `baseSepolia`, `arbSepolia`, `bscTestnet`) to match Hardhat's `network.name`.
 * Callers must pass the canonical name; we don't lower-case the input or the
 * map keys.
 */
export function getChainAddresses(network: string): ChainAddresses {
  const addresses = CHAIN_ADDRESSES[network];
  if (!addresses) {
    throw new Error(
      `No addresses found for network: ${network}. Supported networks: ${Object.keys(CHAIN_ADDRESSES).join(", ")}`
    );
  }
  return addresses;
}

/**
 * Get a specific token address for a chain
 */
export function getTokenAddress(network: string, token: keyof ChainAddresses["tokens"]): string {
  const addresses = getChainAddresses(network);
  const tokenAddress = addresses.tokens[token];
  if (!tokenAddress) {
    throw new Error(`Token ${token} not configured for network ${network}`);
  }
  return tokenAddress;
}

/**
 * Get a whale address for testing (returns undefined if not available)
 */
export function getWhaleAddress(
  network: string,
  token: keyof NonNullable<ChainAddresses["whales"]>
): string | undefined {
  const addresses = getChainAddresses(network);
  return addresses.whales?.[token];
}

// ============================================================================
// Chain Metadata
// ============================================================================

export interface ChainMetadata {
  name: string;
  chainId: number;
  rpcUrl: string;
  explorer: string;
}

export const CHAIN_METADATA: Record<string, ChainMetadata> = {
  mainnet: {
    name: "Ethereum Mainnet",
    chainId: 1,
    rpcUrl: rpcUrl("mainnet"),
    explorer: "https://etherscan.io",
  },
  optimism: {
    name: "Optimism",
    chainId: 10,
    rpcUrl: rpcUrl("optimism"),
    explorer: "https://optimistic.etherscan.io",
  },
  arbitrum: {
    name: "Arbitrum One",
    chainId: 42161,
    rpcUrl: rpcUrl("arbitrum"),
    explorer: "https://arbiscan.io",
  },
  base: {
    name: "Base",
    chainId: 8453,
    rpcUrl: rpcUrl("base"),
    explorer: "https://basescan.org",
  },
  bsc: {
    name: "BNB Smart Chain",
    chainId: 56,
    rpcUrl: rpcUrl("bsc"),
    explorer: "https://bscscan.com",
  },
  opSepolia: {
    name: "OP Sepolia",
    chainId: 11155420,
    rpcUrl: rpcUrl("opSepolia"),
    explorer: "https://sepolia-optimistic.etherscan.io",
  },
  sepolia: {
    name: "Eth Sepolia",
    chainId: 11155111,
    rpcUrl: rpcUrl("sepolia"),
    explorer: "https://sepolia.etherscan.io",
  },
  baseSepolia: {
    name: "Base Sepolia",
    chainId: 84532,
    rpcUrl: rpcUrl("baseSepolia"),
    explorer: "https://sepolia.basescan.org",
  },
  arbSepolia: {
    name: "Arbitrum Sepolia",
    chainId: 421614,
    rpcUrl: rpcUrl("arbSepolia"),
    explorer: "https://sepolia.arbiscan.io",
  },
  bscTestnet: {
    name: "BNB Smart Chain Testnet",
    chainId: 97,
    rpcUrl: rpcUrl("bscTestnet"),
    explorer: "https://testnet.bscscan.com",
  },
  localhost: {
    name: "Localhost (Sepolia Fork)",
    chainId: 11155111, // Matches forked Sepolia chain ID
    rpcUrl: "http://127.0.0.1:8545",
    explorer: "https://sepolia.etherscan.io", // Use Sepolia explorer for reference
  },
};

/**
 * Get chain metadata by network name.
 *
 * Case-sensitive — same rationale as {@link getChainAddresses}.
 */
export function getChainMetadata(network: string): ChainMetadata {
  const metadata = CHAIN_METADATA[network];
  if (!metadata) {
    throw new Error(
      `No metadata found for network: ${network}. Supported networks: ${Object.keys(CHAIN_METADATA).join(", ")}`
    );
  }
  return metadata;
}

/**
 * Reverse-lookup: find the canonical network name for a given chainId.
 *
 * Skips the "localhost" entry (which is itself just an alias for Sepolia fork)
 * so callers always resolve to the real chain (sepolia, base, bsc, etc.).
 * Returns undefined if no match.
 *
 * Used by deploy/test scripts to auto-detect the targeted chain from a running
 * `hh node` when NETWORK= env var isn't explicitly set.
 */
export function getNetworkNameByChainId(chainId: number): string | undefined {
  for (const [name, metadata] of Object.entries(CHAIN_METADATA)) {
    if (name === "localhost") continue;
    if (metadata.chainId === chainId) return name;
  }
  return undefined;
}

/**
 * Testnets where the deploy may create a permissionless MockUSDC as the PSM reserve
 * (`MockUSDC.mint` has no access control). A positive list on purpose: a chain added to
 * CHAIN_METADATA later gets a real USDC address, or an entry here if it is a testnet; it
 * never falls into the mock path by omission from a mainnet list (Cyfrin audit #17).
 */
export const MOCK_USDC_NETWORKS = [
  "sepolia",
  "opSepolia",
  "baseSepolia",
  "arbSepolia",
  "bscTestnet",
] as const;

/** Whether a MockUSDC reserve may be deployed on the live chain with this chainId. */
export function isMockUsdcChainId(chainId: number): boolean {
  return MOCK_USDC_NETWORKS.some((n) => CHAIN_METADATA[n].chainId === chainId);
}

/**
 * Throws unless a MockUSDC reserve may be deployed here. Forks are exempt (throwaway
 * chains that reuse the real chain's name); a live chain must be a listed testnet,
 * judged by the CONNECTED chainId, not by a network name that may be stale.
 */
export function assertMockUsdcAllowed(p: {
  isFork: boolean;
  liveChainId: number;
  networkName: string;
}): void {
  if (p.isFork || isMockUsdcChainId(p.liveChainId)) return;
  throw new Error(
    `Refusing to deploy MockUSDC on chainId ${p.liveChainId} (${p.networkName}): not a listed ` +
      `testnet (${MOCK_USDC_NETWORKS.join(", ")}). Its mint() is permissionless, and the PSM ` +
      `takes the token as its one-time reserve. Configure the chain's real USDC in ` +
      `scripts/config/chains.ts, or add it to MOCK_USDC_NETWORKS if it is a testnet.`
  );
}

// ============================================================================
// Fork Testing Configuration
// ============================================================================

/**
 * Dev wallet address — overridable via the DEV_WALLET_ADDRESS env var. Default
 * is the deployer address used for testnet; impersonated and funded with ETH
 * when running on forks. Mainnet RBAC is handled separately via
 * grantRolesMainnet.ts using MAINNET_COLD_MULTISIG / MAINNET_WARM_MULTISIG /
 * MAINNET_ORCHESTRATOR.
 */
export const DEV_WALLET_ADDRESS =
  process.env.DEV_WALLET_ADDRESS ?? "0x3CB68a6762041aA05E762814A8791CA9d98E79A0";

/**
 * Per-deployment-instance default for {@link MASTER_OPERATOR_EOA}: the treasury
 * (operator) address each backend environment operates its instance with.
 * See `config/instance.ts`.
 */
export const INSTANCE_MASTER_EOAS: Readonly<Record<string, { address: string; label: string }>> = {
  staging: {
    address: "0x971A3e2b0031dE23715Fa1ce53843B5B045dae00",
    label: "MASTER_EOA (testnet operator)",
  },
  dev: {
    address: "0xa0bFC347C469A8CfD2b767466539488fE4273c19",
    label: "MASTER_EOA (dev operator: local-treasury-evm reserve vault)",
  },
};

/**
 * Other known role holders, so the role ledger (utils/roleRegistry.ts) labels
 * them instead of reporting UNKNOWN.
 */
export const KNOWN_EOA_LABELS: Readonly<Record<string, string>> = {
  "0x8f8aa58Cf0b9DEA09F49EeB4fB6C6eB38B273283": "dev OKUM_RATE_MANAGER",
  "0xCd55c7fD438b6F30D889e4d063Ce0AC701AFCcC0": "dev OKUM_ALLOWANCE_MANAGER",
  "0xfd576b54295BE28018E4fDF669B4a2C893406007": "dev treasury (monorepo vault profile jb)",
};

/**
 * EOA that `operator/grantRoles.ts` hands the bounded operational role set to
 * on testnets. Overridable via the `MASTER_EOA` env var; otherwise the selected
 * instance's entry in {@link INSTANCE_MASTER_EOAS} ("" for an instance with no
 * entry, which `grantRoles.ts` refuses).
 *
 * Declared HERE rather than inside `grantRoles.ts` because it is the single
 * most security-relevant address in the deployment, and `utils/roleRegistry.ts`
 * labels live role holders from this constant so an audit names it rather than
 * reporting it as UNKNOWN.
 *
 * This is NOT the deployer: it is controlled by the backend engineer operating
 * this deployment, NOT held by this repo/deployer.
 */
export const MASTER_OPERATOR_EOA: string =
  process.env.MASTER_EOA ?? INSTANCE_MASTER_EOAS[deployInstance()]?.address ?? "";

// Re-export for backwards compatibility
export const FORK_IMPERSONATE_ADDRESS = DEV_WALLET_ADDRESS;

// ============================================================================
// Chain ID Constants (EIP-155)
// ============================================================================

export const SEPOLIA_CHAIN_ID = 11155111;
export const OP_SEPOLIA_CHAIN_ID = 11155420;
export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const ARB_SEPOLIA_CHAIN_ID = 421614;
export const BSC_TESTNET_CHAIN_ID = 97;
export const OPTIMISM_CHAIN_ID = 10;
export const ARBITRUM_CHAIN_ID = 42161;
export const BASE_CHAIN_ID = 8453;
export const BSC_CHAIN_ID = 56;
export const ETHEREUM_CHAIN_ID = 1;

// Default fork chain ID (Eth Sepolia)
export const DEFAULT_FORK_CHAIN_ID = SEPOLIA_CHAIN_ID;

// ============================================================================
// Backward Compatibility
// ============================================================================

export interface ChainConfig {
  name: string;
  chainId: number;
  usdc: string;
  rpcUrl: string;
}

/**
 * Get chain configuration by network name
 */
export function getChainConfig(network: string): ChainConfig {
  const metadata = getChainMetadata(network);
  const usdcAddress = getTokenAddress(network, "usdc");

  return {
    name: metadata.name,
    chainId: metadata.chainId,
    usdc: usdcAddress,
    rpcUrl: metadata.rpcUrl,
  };
}

/**
 * Get network name from environment or Hardhat's network.name
 * 
 * Priority:
 * 1. NETWORK env var (allows overriding for forks, e.g., NETWORK=sepolia on localhost fork)
 * 2. Hardhat's network.name
 * 3. "localhost" as fallback
 */
export function getNetworkName(): string {
  // NETWORK env var takes priority - essential for fork testing
  // e.g., when running on localhost but forking sepolia, use NETWORK=sepolia
  if (process.env.NETWORK) {
    return process.env.NETWORK;
  }
  
  // Try to get from Hardhat's network object
  try {
    const hre = require("hardhat");
    return hre.network.name;
  } catch {
    return "localhost";
  }
}
