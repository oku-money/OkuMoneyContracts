# Authority Matrix — EVM + SVM

Every on-chain path that **moves value** or **changes authority**, with its guard, blast
radius, and reversibility. Rows describe the code, not other docs; where they disagree,
the code wins. Function names are unique within their contract — grep the symbol rather
than trusting a line number.

Reversibility means *can the effect be undone on-chain* — not whether the role can be
revoked afterwards.

Constants: `PRECISION = 1e18` · `MAX_MULTIPLIER = 1e24` (1,000,000× ceiling) ·
`MAX_RATE = 1e18 + 1e11` (≈ +0.8677 %/day, ≈ 2.18× over one 90-day window) ·
`MAX_RATE_WINDOW = 90 days`. Source: `EVM/src/lib/Constants.sol` and
`SVM/oku-programs/crates/oku-shared/src/constants.rs`; the two must agree.

---

## 0. Why these levers are on-chain at all

The protocol's default is that business policy lives in the backend. A control
is kept on-chain only if it satisfies one of three rules: **(a)** it bounds the
blast radius of a key compromise, **(b)** it enforces a maths invariant the
model rests on, or **(c)** it must execute atomically inside a user's own
transaction. Listed explicitly so each is read as a decision rather than an
omission — none of them is there for decentralisation.

| Control | Rule | Why it survives |
|---|---|---|
| Rate rails (`rate >= PRECISION`, `<= MAX_RATE`) | (b) | Monotonicity is the invariant the entire multiplier model rests on. A backend bug writing a sub-unity rate would corrupt accounting, not merely misbehave. Cost ≈ 0 |
| Bounded-window requirement on yielding rates | (b) | An open-ended rate ends at a transaction-dependent, per-chain moment — reintroducing the cross-chain divergence the design eliminates |
| Pause gate on rate *increases*, against the **effective** rate | (b) | Prevents inflating the multiplier while users cannot exit. Subtle and load-bearing: comparing against the raw stored rate instead of the effective one lets a stale higher rate through |
| `max_supply` / `minter_allowance` caps | (a) | Bound the blast radius of a compromised minter key. `minter_allowance` bounds net outstanding issuance (redeems restore it), so permissionless mint/redeem cycling cannot exhaust it |
| Role separation on `PsmConfig` / EVM `AccessControl` | (a) | Separating cold, automated and treasury keys (`README.md` § Key policy) is key-compromise defence |
| `set_okum_multiplier` emergency override | (c) | The backend needs an atomic re-anchor lever |
| Sandwich lock on the override | (c) | The override is the one remaining discrete jump |
| Computed multiplier (`rpow` on the hot path) | (c) | The PSM must price atomically inside the user's transaction; a Solana instruction cannot call out mid-execution. See `SVM/README.md` § Compute budget |

**The distinction to apply generally:** maths invariants and key-compromise
bounds stay on-chain; business policy moves to the backend.

---

## 1. EVM — role-gated paths

| # | Path | Contract | Role | Blast radius | Guards | Rev? |
|---|---|---|---|---|---|---|
| E1 | `setOkuMMultiplier` | `OkuMoney` | `OKUM_RATE_MANAGER` | **Raise multiplier up to 1e24 — a 1,000,000× inflation of every balance, redeemable against the PSM buffer** | `whenNotPaused`, strictly-increasing, ≤ `MAX_MULTIPLIER`, at most one per L2 block (`OverrideInProgress`) | **No** |
| E2 | `setOkuMYieldRate` | `OkuMoney` | `OKUM_RATE_MANAGER` | Stream ≤ `MAX_RATE` for ≤ 90 d (≈ 2.18× per window) | rate + window bounds; pause-gated **only** on increase vs *effective* rate | **No** |
| E3 | `setNextOkuMYieldRate` | `OkuMoney` | `OKUM_RATE_MANAGER` | Arm successor, same bounds | as above, successor window bounded independently | **No** |
| E4 | `setOkuMYieldRateWithSuccessor` | `OkuMoney` | `OKUM_RATE_MANAGER` | E2 + E3 atomically | as above | **No** |
| E5 | `mint` | `OkuMoney` | `OKUM_MINTER` | Mint to `min(maxSupply − supply, minterAllowance)` | `whenNotPaused`, supply cap, per-minter allowance, sender + recipient blacklist | **No** |
| E6 | `burn` | `OkuMoney` | `OKUM_BURNER` | Burn caller's own balance only; restores the caller's `minterAllowance` by the amount, up to its `minterAllowanceLimit` | sender blacklist; **no pause gate — works while paused, deliberately** | No |
| E7 | `configureMinterAllowance` | `OkuMoney` | `OKUM_ALLOWANCE_MANAGER` | Set **any** minter's allowance (and the limit burns restore it to), incl. its own, to `type(uint256).max`. 0 on LitePSM is the PSM-mint off-switch: mainnet deploys leave it there, and it closes a lagging chain (`README.md` § Chain lagging the fleet) | none beyond the role; not pause-gated | Yes |
| E8 | `setMaxSupply` | `OkuMoney` | `OKUM_CAP_MANAGER` | Raise/lower the global cap | `≥ totalSupply` | Yes |
| E9 | `blacklist` | `OkuMoney` | `OKUM_BLACKLISTER` | Freeze an address as sender, recipient, **or approved spender** (incl. non-zero `approve`/`permit`, `transferFrom`, `mint`-as-minter — matched to Circle FiatToken's scope, except that zero-value `approve`/`permit` stay allowed so allowances can be revoked; see `EVM/README.md` Accepted Risk #12) | works while paused; does NOT retroactively revoke allowances already granted | Yes (E10) |
| E10 | `unblacklist` | `OkuMoney` | `OKUM_UNBLACKLISTER` | Unfreeze | — | — |
| E11 | `pause` / `unpause` | `OkuMoney` | `OKUM_PAUSER` / `OKUM_UNPAUSER` | Halt mint + transfers, `setOkuMMultiplier`, and any rate write that would raise the projected multiplier (higher than the effective rate, or extending its window or the successor's) | — | Yes |
| E12 | `_authorizeUpgrade` | `OkuMoney` | `OKUM_UPGRADER` | **Replace all token logic** | **none — no timelock, no two-step** | **No** |
| E13 | `rescueDonation` | `OkuDollar` | `VAULT_RESCUER` | Withdraw OkuM held above `totalUsdShares` | `nonReentrant`, `held > totalUsdShares`; **≈1 wei/unwrap is permanently classifiable as donation** | **No** |
| E14 | `blacklist` / `unblacklist` | `OkuDollar` | `OKUM_(UN)BLACKLISTER` | Freeze on the vault — **same role hash as E9/E10, but a separate grant per contract**; same sender/recipient/spender scope as E9 (incl. non-zero `approve`/`permit`, `transferFrom` and the ERC-4626 `redeem`/`withdraw` spender path; zero-value `approve`/`permit` stay allowed). OkuDollar blocks an address if it is on **either** its own list **or** OkuMoney's (E9); the reverse does not hold | works while paused; does NOT retroactively revoke allowances | Yes |
| E15 | `pause` / `unpause` | `OkuDollar` | `VAULT_PAUSER` / `VAULT_UNPAUSER` | Halt wrap/unwrap/4626 + transfers | — | Yes |
| E16 | `_authorizeUpgrade` | `OkuDollar` | `VAULT_UPGRADER` | **Replace all vault logic** | **none** | **No** |
| E17 | `pause` / `unpause` | `LitePSM` | `PSM_PAUSER` / `PSM_UNPAUSER` | Halt all PSM user paths. On Arbitrum / OP / Base the pause key (an EOA with the same address on L1 and L2) pauses through the rollup's forced path on a sequencer outage (`README.md` § L2 sequencer outage) | — | Yes |
| E18 | `withdrawUsdc` | `LitePSM` | `PSM_BUFFER_WITHDRAWER` | **Drain the entire reserve buffer — no solvency check against circulating OkuM/UsdOku** | `whenNotPaused`, `whenNoOverrideThisBlock`, `amount <= balance`; no solvency check | **No** |
| E19 | `depositBuffer(amount)` | `LitePSM` | `PSM_BUFFER_DEPOSITOR` | Add reserve (USDC or USDT; pull from caller, credits the received amount) | `nonReentrant`, `whenNotPaused`, `whenNoOverrideThisBlock` | No |
| E20 | `_authorizeUpgrade` | `LitePSM` | `PSM_UPGRADER` | **Replace all PSM logic** | **none** | **No** |
| E21 | `grantRole` / `revokeRole` | OZ `AccessControl`, each contract | `DEFAULT_ADMIN_ROLE` | **Grant or revoke every role above, on that contract** | none — immediate, no two-step | Yes |
| E22 | `initialize` | each contract | deployer | Grants **every** role to one `_admin`; protocol is single-key until roles are redistributed **and the deployer's own are revoked** (`README.md` § Mainnet ceremony) | `initializer` | — |

**EVM permissionless (for completeness):** `LitePSM.mintOkuM`/`redeemOkuM`/`mintUsdOku`/
`redeemUsdOku` and `OkuDollar.wrap`/`unwrap`/`redeem`/`withdraw` — all
carry `nonReentrant + whenNotPaused + whenNoOverrideThisBlock`. `OkuDollar.deposit`/`mint`
appear unguarded but delegate to `wrap`, inheriting its guards.

---

## 2. SVM — role-gated instructions

Roles are **pubkeys stored on `PsmConfig`**, enforced by Anchor `has_one`, not a role mapping.

| # | Instruction | Role | Blast radius | Guards | Rev? |
|---|---|---|---|---|---|
| S1 | `set_okum_multiplier` | `rate_manager` | **Same 1,000,000× ceiling as E1** — plus a **mandatory Token-2022 CPI**: the emergency lever aborts if `ScaledUiAmount::update_multiplier` fails | pause, yield-lock, strictly-increasing, ≤ `MAX_MULTIPLIER` | **No** |
| S2 | `set_okum_yield_rate` | `rate_manager` | As E2 | rate + window bounds; while paused may only lower the projected curve (no increase vs effective rate, no extension) | **No** |
| S3 | `set_next_okum_yield_rate` | `rate_manager` | As E3 | as above | **No** |
| S4 | `set_okum_yield_rate_with_successor` | `rate_manager` | As E4 | as above | **No** |
| S5 | `mint_oku_m_direct` | `direct_minter` | **Mint with NO collateral** — bounded only by `max_supply` and `direct_minter_allowance`. No EVM equivalent. | pause, yield-lock, cap, allowance | **No** |
| S6 | `burn_oku_m_direct` | `direct_burner` | Burn from own ATA | pause, yield-lock, allowance | **No** |
| S7 | `withdraw_buffer` | `buffer_withdrawer` | **Drain the vault. Only check is `vault_balance >= amount`** — no solvency test. Same blast radius as E18. | pause **and** yield-lock; destination must be the withdrawer's own USDC account | **No** |
| S8 | `deposit_buffer` | `buffer_depositor` | Add USDC | pause **and** yield-lock (same as E19) | No |
| S9 | `set_max_supply` | `cap_manager` | Raise/lower cap | new cap `>=` current supply (`BelowCurrentSupply`; as E8) | Yes |
| S10 | `set_minter_allowance` | `allowance_manager` | **Single global** PSM mint allowance and `minter_allowance_limit` that `redeem_oku_m` restores it to (EVM's is per-address). 0 is the PSM-mint off-switch: mainnet initializes with it, and it closes a lagging chain (`README.md` § Chain lagging the fleet) | none; works while paused | Yes |
| S11 | `set_direct_minter_allowance` | `allowance_manager` | Bound/starve S5 — **the only off-switch for S5** | — | Yes |
| S12 | `set_direct_burner_allowance` | `allowance_manager` | Bound S6 | — | Yes |
| S13 | `freeze_account` | `freezer` | Freeze **one** OkuM token account (any, not only the ATA) via Token-2022: blocks send **and** receive on that account. The owner's other OkuM accounts are unaffected, and a delegate's own frozen account does not stop it spending a delegation on another account (`SVM/README.md` Accepted Risk #5) | not pause-gated, by design | Yes (S14) |
| S14 | `thaw_account` | `unfreezer` | Unfreeze | — | — |
| S15 | `pause` / `unpause` | `pauser` / `unpauser` | Halt user paths | — | Yes |
| S16 | `set_authority` | `role_admin` | Rotate any other role — **commits immediately**; only `RoleAdmin` is two-step | rejects `Pubkey::default()`; forbids assigning a granular role to `role_admin` | Yes |
| S17 | `accept_role_admin` | `pending_role_admin` | Complete the two-step handover | Ownable2Step-equivalent | — |
| S18 | `cancel_role_admin_transfer` | `role_admin` | Abort a pending handover | — | — |
| S19 | `initialize` | `role_admin` = **BPF upgrade authority** | Creates `PsmConfig`, the single OkuM mint and the USDC vault ATA | ties `role_admin` to `ProgramData` upgrade authority — **good, non-obvious anti-land-grab control** | — |
| S20 | Program upgrade | BPF upgrade authority | **Replace all program logic** | none | **No** |

**SVM permissionless:** `mint_oku_m`, `redeem_oku_m` (pause + yield-lock + slippage
`min_usdc_out`), and `sync_display_multiplier` — correctly permissionless, since its
output is a pure function of existing state.

---

## 3. Findings, ordered by severity

**A. A single `OKUM_RATE_MANAGER` / `rate_manager` key can inflate the multiplier 1,000,000× (E1, S1).**
Only constraints are "strictly greater", the `1e24` ceiling, and `whenNotPaused`. **No
timelock, no rate-of-change limit, no multisig requirement in code.** Any holder can then
redeem the inflated value against the PSM. This is the single largest unguarded lever on
either stack.
Decided remediation: MONEY-763.

**B. Buffer withdrawal has no solvency check on either stack (E18, S7).**
`withdrawUsdc` / `withdraw_buffer` check only that the balance covers `amount`. The
withdrawer can drain the buffer while circulating OkuM/UsdOku remains outstanding, after
which redemptions revert `InsufficientBuffer`.

**C. `direct_minter` / `direct_burner` can never be disabled (S5, S16).**
`set_authority` rejects `Pubkey::default()` unconditionally, but that value *is* the
"disabled" sentinel these two roles use. Once enabled, the uncollateralised mint path can
only be reassigned, never switched off. Its only off-switch is the allowance — which lives
on a **different role** (`allowance_manager`).

**D. Role compounding is unconstrained.**
`OKUM_MINTER` + `OKUM_ALLOWANCE_MANAGER` = mint to `maxSupply` (the allowance is
self-settable). Add `OKUM_CAP_MANAGER` and the cap is self-settable too — **mint is then
unbounded**. Nothing on-chain prevents one key holding all three. SVM `set_authority`
forbids assigning a granular role to `role_admin`, but does **not** prevent collapsing
several granular roles onto one key.
Policy: [`README.md` § Key policy](README.md#key-policy) rule 6.

**E. Three UUPS upgrade paths with no timelock and no two-step (E12, E16, E20).**
SVM is *stronger* here: it has two-step `role_admin` rotation and binds `role_admin`
to the BPF upgrade authority at init.

**F. Pause enforcement on `OkuMoney` is split across three places, by design.**
`OkuMoney._update` calls `_requireNotPaused()` **only when both `from` and `to` are
non-zero** — so it gates *transfers* only. Mint is gated by `whenNotPaused` on the function
itself (E5); **burn is gated nowhere** and works while paused (E6). `blacklist`/`unblacklist`
also work while paused (E9, E14). Each is defensible — confirm all four are intended
together, since the rule is not stated in one place.

**G. The SVM `role_admin` / granular-holder guard is bypassed by the two-step handover (S16, S17, S19).**
`initialize` and `set_authority` reject any granular role equal to the current
`role_admin`. The `role_admin` handover does not check granular holders:
`set_authority(RoleAdmin, new)` checks only `new != role_admin` (and non-zero), and
`accept_role_admin` checks only that the signer is the pending admin. So a mapping with
`role_admin` and granular roles on one address is reachable: initialize with
`role_admin` = deployer and the granular roles on the cold address, then hand `role_admin`
to that same cold address. `SVM/oku-programs/scripts/config/authorities.ts` does this on
mainnet (`MAINNET_COLD_MULTISIG` for `role_admin`, `unpauser`, `unfreezer`, `cap_manager`,
`allowance_manager`, `buffer_withdrawer`). Afterwards none of those roles can be set back
to the `role_admin` address once moved, and the separation the guard intends is gone.
Policy: `role_admin` and the BPF upgrade authority use a cold address distinct from the one
holding the cold granular roles (`README.md` § Key policy). Script alignment: MONEY-764.

---

## 4. Asymmetries a reviewer should not mistake for bugs

| | EVM | SVM |
|---|---|---|
| Compliance freeze | `isBlacklisted` mapping, one per token; OkuDollar also honours OkuMoney's list. `operator/blacklistBoth.ts` is a convenience that writes both. **Address-scoped**: covers everything the address holds | Token-2022 freeze authority. **Account-scoped**: freezes one token account, not the wallet. A frozen owner can still hold and receive OkuM in any other OkuM token account (a new ATA-like account costs nothing to create), and PSM pause does not stop Token-2022 transfers. Immobilising a wallet means freezing every account it owns, found off-chain (`getTokenAccountsByOwner`), and re-checking for new ones; an owner-wide block would need a transfer hook or registry, which v1 does not have |
| Uncollateralised mint | no dedicated path: `OKUM_MINTER` granted to a non-PSM holder (the Fordefi treasury vault on mainnet), bounded by its `minterAllowance` | dedicated `direct_mint` / `direct_burn` roles (the Fordefi Solana treasury vault) |
| Role rotation | OZ `AccessControl`, immediate | every role immediate except `role_admin`, which is two-step |
| Upgrade | UUPS ×3, per-contract role | BPF loader, single authority |
| Minter allowance | per-address mapping; any `burn` by the minter restores it up to the configured limit | single global value; `redeem_oku_m` restores it up to the configured limit (direct allowances are not restored) |
| Redeem slippage | none — monotonic multiplier + zero PSM fee make it structurally unreachable. `LitePSM` contract NatSpec header; invariant in `README.md` § Cross-stack invariants | user-supplied `min_usdc_out`, defence-in-depth; see `SVM/README.md § PSM` |

---

## 5. Who holds what

Role holders are recorded, not enumerable on-chain (the EVM contracts use
`AccessControlUpgradeable`, which has no holder enumeration):

- **EVM:** `EVM/scripts/config/roleGrants.json` — append-only ledger of every grant and revoke
  (tracked in git).
- **SVM:** the `authorities` block of `SVM/oku-programs/deployments/devnet.json`; the live
  source of truth is `PsmConfig` on-chain.

### Mainnet target

Policy: [`README.md` § Key policy](README.md#key-policy). Canonical role → holder mapping:

| Role (EVM / SVM) | Bounded by (set by) | Mainnet holder |
|---|---|---|
| `DEFAULT_ADMIN_ROLE`, `OKUM_UPGRADER` / `VAULT_UPGRADER` / `PSM_UPGRADER` / `role_admin`, BPF upgrade authority | none | Cold multisig (Safe; on SVM the cold admin Squads vault) |
| `OKUM_CAP_MANAGER` / `cap_manager` | none (top bound) | Cold multisig (SVM: cold operations vault, distinct from `role_admin`, §3-G) |
| `OKUM_ALLOWANCE_MANAGER` / `allowance_manager` | effect capped by `maxSupply` (cap manager) | Cold multisig. Decided 2026-12-14 (MONEY-663): mainnet minter allowances are set by hand. The policy would allow a dedicated automated key; mainnet chose cold |
| `PSM_BUFFER_WITHDRAWER` / `buffer_withdrawer` | none | Cold multisig |
| `*_UNPAUSER` / `unpauser`; `OKUM_UNBLACKLISTER` (OkuMoney and OkuDollar) / `unfreezer` | reverse fail-safes | Cold multisig |
| `VAULT_RESCUER` (EVM only) | OkuM above `totalUsdShares` only | Cold multisig (no operational need for an automated holder) |
| `OKUM_RATE_MANAGER` / `rate_manager` | `MAX_RATE`, `MAX_RATE_WINDOW`; today also the 1e24 override (§3-A, MONEY-763) | Rate key (Cloud KMS, automated yield keeper) |
| `OKUM_PAUSER`, `VAULT_PAUSER`, `PSM_PAUSER` / `pauser` | fail-safe, reversed by the cold unpauser | Pause key (Cloud KMS). On Arbitrum / OP / Base also the forced-path L2 pauser: an EOA with the same address on L1 and L2 (`README.md` § L2 sequencer outage) |
| `OKUM_BLACKLISTER` (OkuMoney and OkuDollar) / `freezer` | fail-safe, reversed by the cold unblacklister / unfreezer | Blacklist key (Cloud KMS) |
| `PSM_BUFFER_DEPOSITOR` / `buffer_depositor` | caller's own USDC (`depositBuffer` pulls from the caller) | Fordefi treasury vault (decided 2026-12-14) |
| `OKUM_MINTER`, `OKUM_BURNER` (EVM) | each holder's `minterAllowance` (cold allowance manager) + `maxSupply` | LitePSM (collateralised) and the Fordefi treasury vault (fiat mints and redeems, cross-chain legs; decided 2026-12-15). The vault's allowance is set by hand by the cold multisig |
| `direct_minter`, `direct_burner` (SVM) | `direct_*_allowance` (cold allowance manager) + `max_supply` | Fordefi Solana treasury vault (decided 2026-12-15). Cannot be unset once set (§3-C); allowance 0 disables it |
| LitePSM / `lite_psm` PDA | collateralised mint authority | — |

The grant scripts (`EVM/scripts/operator/grantRolesMainnet.ts`,
`SVM/oku-programs/scripts/config/authorities.ts`) still implement the earlier cold / warm /
orchestrator split: warm multisig = pausers + blacklisters; orchestrator = rate manager +
buffer depositor; no minter/burner pair for the treasury vault; one cold address for
`role_admin` and the SVM cold granular roles.
Aligning them is tracked in MONEY-764. Mainnet must not be handed over with the old mapping.

Mechanics: `grantRolesMainnet.ts` grants the roles; the cold multisig then revokes the
deployer's `DEFAULT_ADMIN_ROLE` itself on each contract (proof it can sign on that chain),
and a second run has the deployer renounce every granular role and asserts it holds nothing
(`README.md` § Mainnet ceremony). On SVM the granular roles are set to their final holders
at `initialize`, while `role_admin` starts on the deployer and moves by the two-step
handover (S16–S18).

### Testnet and internal-test holders

These holders deliberately violate the key policy (testnet waiver), including on the
real-USDC Arbitrum One and BSC internal-test deployments. `grantRoles.ts` gives the
instance's treasury the operational roles, including `OKUM_MINTER` +
`OKUM_ALLOWANCE_MANAGER` + `OKUM_CAP_MANAGER`, so **its mint capability is unbounded**,
and `PSM_BUFFER_WITHDRAWER`. The deployer retains `DEFAULT_ADMIN_ROLE` and all
`*_UPGRADER` roles. `grantRoles.ts` refuses mainnet unless `INTERNAL_TESTING_MAINNET=true`
and `YES_MAINNET=true` are set on `bsc` or `arbitrum`; that opt-in was used for the
internal-test deployments. Cleanup is tracked in MONEY-766.

**Staging** instance (the default; `OKU_INSTANCE` unset), the `v0.5` clean-slate deploy of
2026-11-12:

- **EVM** (sepolia, baseSepolia, arbSepolia, bscTestnet, opSepolia, plus internal-test
  `arbitrum` / `bsc`; OkuMoney `0x1654c8C034ff495b47208aE0D41C02f4a5B5F214`, OkuDollar
  `0xc0Fe8943F88E9966B69225D79A46CCEBD947Fd75` on all; LitePSM
  `0xb26b0dB0ae01438c1eA47CeaeD20F3b733CfA81A` on testnets,
  `0x479565c86452Df65Edb93f2F8a73A8aD42046b42` on arbitrum,
  `0x7b565DF9851faC6503d0cc5Fa54415Dbc56AB2F9` on bsc): deployer
  `0x3CB68a6762041aA05E762814A8791CA9d98E79A0` keeps `DEFAULT_ADMIN_ROLE`, every `*_UPGRADER`
  and every role `initialize` granted; the 18 `grantRoles.ts` roles plus a 1,000,000 OkuM
  minter allowance on the staging Fordefi treasury vault
  `0x971A3e2b0031dE23715Fa1ce53843B5B045dae00`; additionally `OKUM_RATE_MANAGER` on the
  staging yield-rate KMS key `0xeb843491785B805973C65ECAc7947E0e8ec10920` (2026-11-16) and
  `OKUM_ALLOWANCE_MANAGER` on the staging minter-allowance KMS key
  `0x82cDCB71391cB0C4c194AEEec32Ff9b3aED6786F` (2026-11-23).
- **SVM devnet** (`lite_psm` `9PrySZ1PGMANowvAsdigSEBv6JBusfsv7mzwvniWj4nn`, config
  `9zmsz3DiyvBeZXeCPgVEp6uABXmvbLKs2f5DTTF3ZqcQ`): `role_admin` and upgrade authority
  `5WSQGabWxFT8Ge2CohzsD9ks4GtEyn2FbMEn91zDQeej`; `direct_minter`, `direct_burner`,
  `buffer_depositor` on the Fordefi Solana vault `5Miw5ZQ4vT8MBSFcp8vtwearNpZiXZVa43WrRZDpXbzT`;
  `rate_manager` on the yield-rate KMS key `DyTvpa8xv3AwvziTrb6fhXWQ37evLAR4Xi5ZFF2kEgRm`
  (one-off `set_authority`, 2026-11-23); the other granular roles on operator
  `2oYAfHzN1Ubi6kzHCcnoE2jzLNvHPPuUmWtg3o5jwiCz`.

**Dev** instance (`OKU_INSTANCE=dev`, deployed 2026-12-01; addresses under `instances.dev`
in `testnet-addresses.json`):

- **EVM** (the 5 testnets plus internal-test `arbitrum`/`bsc`; OkuMoney
  `0x0bAF9237a2A66D80587D41e3dBe0d35E32378430`, OkuDollar
  `0xE35b21AA960B65ce1E25eE483a1fF939f1eeB4c2`; LitePSM
  `0x7f0fCAFa4860BCCEDceA484F8f913f213C22D4F2` on testnets, `0xA68A0661…a76c` on arbitrum,
  `0x4ca0803A…701e` on bsc): admin/upgraders on the same deployer `0x3CB6…79A0`; the 18
  `grantRoles.ts` roles plus a 1M OkuM minter allowance on the dev Fordefi treasury vault
  `0xa0bFC347C469A8CfD2b767466539488fE4273c19`; additionally `OKUM_RATE_MANAGER` on the KMS
  key `0x8f8aa58Cf0b9DEA09F49EeB4fB6C6eB38B273283` and `OKUM_ALLOWANCE_MANAGER` on the KMS
  key `0xCd55c7fD438b6F30D889e4d063Ce0AC701AFCcC0`. On sepolia and arbSepolia a second dev
  treasury vault, `0xfd576b54295BE28018E4fDF669B4a2C893406007` (monorepo vault profile `jb`),
  holds the same roles except `OKUM_RATE_MANAGER` and `OKUM_ALLOWANCE_MANAGER`, with no
  standing allowance. Testnets share staging's MockUSDC.
- **SVM devnet** (`lite_psm` `7YGH67nRRh55VDs7ES7WU8AYfjj6C8pVmcviPWnXUhxC`, config
  `DRqFX1ip8dgn3RQNGyi2chCEJFf9tVddLdL6CNSgHJuU`, shares staging's mock USDC):
  `role_admin`/upgrade authority `5WSQ…eej`; `direct_minter`, `direct_burner`,
  `buffer_depositor` on the Fordefi Solana vault `yCZWys1d4tBn8MmZPwG1MmCRt9R6MNb7o9g4Hd1WGRH`;
  `rate_manager` on the yield-rate KMS key `FYcVRM1FZH6gUr4RyCQH2QUDVmNcKojTDS6syhe16Nu6`;
  the other granular roles on operator `2oYA…iCz`.

**Legacy `v0.2` proxies** on Base and BSC mainnet (OkuMoney
`0x0696204405505f16bB5a8f5B227327c380e62796`, OkuDollar
`0x7A9948284F985cBC1E2Fdf23BBf763bcBd27A70C`, LitePSM
`0xee5D2cc97252353E50779D93D218057f6Ae93d80`; `EVM/scripts/config/addresses.pre-streaming.json`):
the deployer still holds `DEFAULT_ADMIN_ROLE` and `OKUM_MINTER` there (verified on Base
2026-12-15, supply 0). Not in the ledger. Tracked in MONEY-766.
