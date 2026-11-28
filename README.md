# Ronin

**Deposit once. It finds the best yield, protects your money across chains, and pays your bills from what it earns.**

Put USDC in once. Ronin watches lending rates on two test networks and moves your money to the better pool when the
difference is worth it. If a pool turns dangerous it pulls the money out, pauses deposits on every chain until the
danger clears, and can pay a standing order (rent, a subscription) straight out of what the deposit earns.
Your deposit stays in the vault contract on its own chain, and only you can withdraw it. The AI service can only
post verdicts, the vault's automated moves run only on callbacks from the Reactive contract, and the admin can add
pools, unpause, unfreeze and change parameters, but has no way to withdraw user funds.

**Live app:** [ronin-live.vercel.app](https://ronin-live.vercel.app) · **Demo video:** coming, added before submission · **Proof:** [ai-service/PROOF.md](ai-service/PROOF.md) · **Security:** [SECURITY.md](SECURITY.md) · **Deployments:** [DEPLOYMENTS.md](DEPLOYMENTS.md) · **Verified contracts:** [DEPLOYMENTS.md#verification](DEPLOYMENTS.md#verification)

## Why Reactive

Reactive's 2026 outlook article, [*Reactive Network Utility: Looking forward to 2026*](https://blog.reactive.network/reactive-network-utility-looking-forward-to-2026),
describes **Autonomous Yield Optimization** as yield strategies that stop being static: capital flows adapt as
returns, risks and liquidity conditions evolve, without constant tuning or a keeper. Ronin is that build on the
piece of it that is actually deployed: one Reactive contract on Lasna subscribes to rate and vault events on Base
Sepolia and Unichain Sepolia, computes an EMA, deviation, spike and 0-10000 risk score on-chain in `react()`, asks
an off-chain model only when the numbers warrant it, and then acts itself through callbacks — rebalance, pause, exit,
or pay a standing order. The same contract pauses every other chain's vault when one chain trips its breaker, and
heals the pause when the trigger clears. No keeper bot polls anything in that loop.

## Judge's 3-minute path

1. **Open the live app** — <https://ronin-live.vercel.app>. It runs in live mode and reads the deployed contracts.
2. **See real movement on [/app/pools](https://ronin-live.vercel.app/app/pools)** — the *Money moved* panel lists
   on-chain rebalances with receipt links (amount moved, destination pool, and the verdict that allowed it).
3. **Open the Reviewer proof tab** — [/app/reviewer](https://ronin-live.vercel.app/app/reviewer) → *Proof*: six
   receipts from the measured run (rebalance, retry, loop close, breaker trip, payout, cross-chain heal), the
   latency breakdown, and the 683 s retry labelled as recovery.
4. **Run the read-only check** — `npm install --prefix ai-service` once, then `npm run verify` from the repo root.
   No private keys, no writes; every check prints PASS or FAIL against the live deployment. All six checks pass
   on 2026-11-28: no debt, 0.94 lREACT of reserves, subscriptions healthy, feed and cron both off with no active
   plans. It reports live state, so it goes red again if reserves run out.
5. **Read [`SECURITY.md`](SECURITY.md)** — actors, threat model with the test that proves each property, the single
   admin key, and what is not audited.

## Measured, not claimed

From [`ai-service/PROOF.md`](ai-service/PROOF.md): the 2026-11-23 run against the live 2026-11-22 deployment. Every
row is an on-chain receipt; nothing here is an estimate. Stage medians are the ten complete AI loops the app plots
in the Reviewer proof tab.

| Measured | Value | What it is |
|---|---|---|
| Reactive reaction | **2.0 s** median | rate event → request posted by the Reactive contract |
| Request callback | **5.7 s** median | request posted → AI service receives it |
| AI model call | **12.0 s** median | the off-chain inference hop |
| Verdict to rebalance | **2.0 s** median | verdict posted → vault moves the funds |
| End-to-end loop | **22 s** median, 26 s worst | origin tx → destination tx, AI included (10 loops) |
| Standing-order payouts | **10 / 10 executed** | none skipped or expired; due → executed median 50 s, worst 102 s |
| Omnichain breaker | trips, exits, pauses the other chain, then clears | receipts for all six steps in PROOF.md §2; both vaults unpaused |
| Retry that heals | **683 s** | *recovery*, not latency: first callback hit a paused vault, an admin unpaused, the retry landed on attempt 2 of 3 |
| Cost of the measured run | **3.8075081 lREACT** | above the 2.5 lREACT quote; the overrun is documented, not hidden |

## Reactive infrastructure used

| Reactive feature | How Ronin uses it |
|---|---|
| Event subscriptions on origin chains | Rate feeds (a mock pool, and the real Aave `ReserveDataUpdated` filtered to one reserve), vault `Rebalanced` / `EmergencyExit` / `PoolAdded`, registry `VerdictPosted`, `DecisionRequested` |
| Stateful on-chain compute in `react()` | Per-pool EMA, deviation, spike and 0-10000 risk score; the request decision is made on-chain, not by the AI |
| Callbacks as a trigger for off-chain work | Hop 1 calls `DecisionRequester` on the origin chain; the AI only ever answers a request the registry opened |
| Callbacks back to the destination chain | Hop 2 calls the vault: rebalance, pause, unpause, emergency exit, execute a plan, push the omnichain signal |
| Multi-chain subscriptions, one brain | Breaker or exit on any chain pauses every other chain's vault, and heals itself when the trigger clears |
| Subscribing from inside `react()` | `vault.addPool()` emits `PoolAdded`; the contract subscribes to the new pool by itself, no owner call |
| Subscribing to your own outputs | `Rebalanced` / `RebalanceSkipped` / `PlanExecuted` / `PlanSkipped` close the loop, measure request→rebalance time on-chain, and drive the ack/retry backoff |
| `Cron100` subscription | Subscribed only while work exists (plans, pending retries, or the opt-in watchdog) and dropped when idle, so an idle contract burns nothing |
| Reactive economy | Reserves and debt are read on every tick; `depositTo` tops the contract up before reserves run dry, because execution stops while debt > 0 |
| `LogRecord.txHash`, `getCallbacks`, `rnk_getFilters` | `proof.js` joins origin tx → Reactive tx → destination tx; `ops.js` and the evidence run use Reactive MCP (`get_rc_health`, `trace_reactive_tx`, `decode_callback`) |

What is **not** used, and why:

| Not used | Why |
|---|---|
| `AbstractPausableReactive` | Not in `reactive-lib-omni` (it ships `base` and `interfaces` only); it exists only in the legacy repo and is incompatible with Omni. Ronin implements the same pattern itself: `disableFeed()` / `enableFeed()` unsubscribe and re-subscribe, and the vault pauses through callbacks |
| Cron tiers other than `Cron100` | `Cron100` (~2 min) is enough for the payout cadence and the stale-data watchdog, and the subscription is dropped when idle. Finer ticks would only add cost |
| More origin chains or destinations | Deployed on Base Sepolia, Unichain Sepolia and Lasna only. Every other chain is roadmap |
| Wildcard subscriptions | Every subscription names one contract and one topic0, so reactions stay cheap and predictable. Broad filters would wake the contract for noise |
| RSC-to-RSC chaining | One Reactive contract is the whole brain; there is no second RSC to chain to |
| Reactive mainnet | Testnet only (Lasna). Mainnet is roadmap |

## Honest limits

- **Testnet only, unaudited.** No third party has reviewed the code, there is no bug bounty, and it holds no real
  money. Base Sepolia USDC and the mock tokens have no value.
- **Some of the data is mock.** All 16 Unichain Sepolia pools and the `MockUSDC` asset are mocks whose rates the
  owner sets; on Base the vault has one controllable "stress" mock beside the real Aave V3 adapter, which can hold
  the real Aave USDC reserve. The earlier 2026-11-20 build also added a runtime "Boost" mock. Mock pools are
  labelled as demo data in the UI; they are demo levers, not a yield product.
- **One admin address.** A single deployer key is `onlyAdmin` on the vaults and `onlyOwner` on the RSC: it can
  `addPool`, unpause, unfreeze pools and change parameters (confidence, cooldown, move size, min gain, min period,
  max skips, backoff). It cannot withdraw user funds (there is no withdraw-for-admin function) and cannot post
  verdicts. A real deployment needs a multisig plus a timelock.
- **No external audit.** The 103 Foundry tests are evidence of intended behaviour, not proof of safety.
- **Funds never cross chains.** There is no bridge: Reactive coordinates (information in, instructions out), the
  vaults stay local. A compromise of one chain cannot drain the other directly.
- **The AI is a gate, not a custodian.** It can only post a verdict that answers an open request, and the vault
  re-validates everything: action, confidence, age, single use, target pool, whitelist, max 50% of TVL per call,
  cooldown and the profit gate. A leaked AI key cannot move funds on its own.
- **`Rebalanced` does not record the from-pool.** The event carries the destination pool, moved amount and deployed
  amount only, so the origin pool of a move is inferred from the preceding request and rate event rather than read
  from the receipt.
- **`npm run verify` reports live state, and it has been red before.** On 2026-11-28 the RSC owed **0.0287732
  lREACT** and Omni marked it `IN_DEBT_BLOCKED`; a 1.03 lREACT `depositTo` cleared the debt and funded 1.0 lREACT of
  reserves (0.94 left after the contract wound its cron down), the one open plan was cancelled, and all six checks
  now pass. Reserves are still an operator top-up, not an endowment: the contract will go red again if it runs dry.
- **The cost-basis defect belonged to the retired build.** The 2026-11-20 deployment mis-accounted cost basis on
  withdrawals; it is fixed in the source and in both live 2026-11-22 vaults (their verified source contains the
  principal-only reduction), and the Phase B2 evidence used only `YIELD_THEN_PRINCIPAL` with no accrued yield, so
  it is unaffected. Details in [`SECURITY.md`](SECURITY.md) and [`DEPLOYMENTS.md`](DEPLOYMENTS.md).

## Roadmap

- **Privacy.** Reactive has no privacy stack today, so Ronin does not pretend to have one: balances and moves are
  public. Not attempted.
- **Depeg guard from pool events.** Extend the breaker from utilisation spikes to stablecoin peg deviation, driven
  by the same pool events the contract already subscribes to.
- **More chains and destinations.** Additional origin chains and payout destinations, using the same per-chain
  registration path.
- **Pausable base contracts.** Adopt a functional omni pausable base if Reactive ships one that redeploys cleanly,
  replacing the local `disableFeed` / `enableFeed` pattern.
- **Mainnet.** Only after an audit, a multisig/timelock admin and a real yield venue on the destination chains.

---

# How it works

ERC-4626 vaults on Base Sepolia and Unichain Sepolia, orchestrated by **one Reactive contract on Lasna**.
No keeper bot. The AI is woken by the Reactive contract and gated by the vault.

```
 origin chains                              Lasna (Reactive)                         origin chains
 ─────────────                              ────────────────                         ─────────────
 Pool.RateUpdated ─────────────────────▶  RoninReactive.react()
 Vault.Rebalanced / EmergencyExit /          │ computes EMA, spike, risk score on-chain
 PoolAdded  ───────────────────────────▶     │ HOP 1: requestCallback ───────────────▶ DecisionRequester
 Registry.VerdictPosted ───────────────▶     │                                              │ DecisionRequested
 DecisionRequested ────────────────────▶     │                                              ▼
 Cron100 (~2 min) ─────────────────────▶     │                                      ai-service (NEAR AI)
                                             │                                              │ postVerdict
                                             │ HOP 2: ACT/PAUSE verdict ◀── VerdictPosted ──┘ (AIVerdictRegistry)
                                             ├─ rebalance / pauseByVerdict ──────────▶ RoninVault (re-validates)
                                             ├─ emergencyExit (breaker, no AI) ──────▶ RoninVault
                                             ├─ pauseByReactive / unpauseByReactive ─▶ every OTHER chain's vault
                                             ├─ executePlan (standing orders) ───────▶ RoninVault
                                             └─ updateOmniSignal ────────────────────▶ every vault
```

Repository layout:

| Path | What |
|---|---|
| `src/` | `RoninVault` (ERC-4626 + plans), `RoninReactive` (the brain), `DecisionRequester`, `AIVerdictRegistry`, Aave adapter, mocks |
| `test/` | 103 Foundry tests: vault accounting/plans, reactive scheduling/acks/backoff, Aave adapter |
| `script/` | `1_DeployReactive`, `2_DeployChain`, `3_WireReactive` |
| `ai-service/` | `index.js` (NEAR AI answerer), `ops.js` (autonomous top-ups), `proof.js` (writes `PROOF.md`) |
| `DEPLOYMENTS.md` | every address and transaction of the live testnet deployment |
| `ai-service/PROOF.md` | generated evidence: origin tx → Reactive tx → destination tx per loop |

## What the Reactive contract does

| # | Capability | Reactive feature used |
|---|---|---|
| 1 | Per-pool EMA, deviation, spike and 0-10000 risk score computed in `react()` | stateful on-chain compute |
| 2 | Wakes the AI via a callback to `DecisionRequester`; the registry only accepts verdicts that answer a real request | callbacks as a trigger for off-chain work |
| 3 | Consumes `VerdictPosted` and calls the vault; the vault re-checks the verdict on-chain | event-driven callbacks, two-hop loop |
| 4 | **Omnichain breaker**: an exit on any chain pauses deposits on all others; heals itself when the trigger clears | multi-chain subscriptions, one brain |
| 5 | **Omnichain yield signal** pushed to every vault (UI can steer new deposits) | multi-chain callbacks |
| 6 | **CRON watchdog** (opt-in): no rate data for 15 min pauses the vault; data returning unpauses it | `Cron100` subscription |
| 7 | **Dynamic subscriptions**: `vault.addPool()` emits `PoolAdded`; the Reactive contract subscribes to the new pool by itself | subscribe from inside `react()` |
| 8 | **Feedback loop**: watches the vault's own `Rebalanced` and measures request-to-rebalance time on-chain (`LoopClosed`) | subscribing to your own outputs |
| 9 | **Self-funding**: on every CRON tick the Reactive contract tops its own reserves up (`depositTo`) before they run dry, because execution stops while debt > 0 | Reactive economy (reserves, debt) |
| 10 | **Machine-readable proof**: events carry `LogRecord.txHash` (origin tx); `proof.js` joins it with the Reactive tx and `getCallbacks(reactiveTx)` (destination tx) and writes `PROOF.md` | `LogRecord`, system contract `getCallbacks`, `rnk_getFilters` |
| 11 | **Autonomous ops agent** (`ops.js`) watches balance / reserves / debt of the Reactive contract, vaults and requesters, tops up with `depositTo`, and attaches Reactive MCP `get_rc_health` reports | Reactive economy + Reactive MCP |
| 12 | **Request backoff + hourly cap**: a `(chain, pool)` pair is not asked twice while both of its rates sit still; per-chain rolling-hour budget | bounded off-chain work, no log-spam loops |
| 13 | **Standing orders**: choose `YIELD_ONLY` (principal untouched) or `YIELD_THEN_PRINCIPAL`; `Vault.PlanCreated` is enough for the RSC to schedule recurring payouts from CRON, round-robin, at most 3 per tick | event-driven scheduling, bounded CRON compute |
| 14 | **Ack + retry**: every plan payout and ACT rebalance is recorded in flight; `PlanExecuted`/`PlanSkipped` and `Rebalanced`/`RebalanceSkipped` clear it. No ack after `retryAfter` re-sends, max 3 attempts, then `ActionStuck` (never retries a stale verdict) | subscriptions to your own outputs |

### AI request backoff and the hourly cap

A rate event is a candidate request only if there is a spike or a gap. On top of that the RSC keeps a
**per-pair gate** and a **per-chain budget**:

- After a request for `(chainId, pool)`, the same pair is not requested again until the target rate **or** the
  pool it was measured against moves by at least `spikeBps` (150), or `requestBackoff` (default **600 s**) passes.
  An `IGNORE` verdict, a `VerdictSkipped`, or a vault `RebalanceSkipped` re-arms the gate, so an answer of "no"
  is respected even if the gap that caused it is still there.
- Each chain gets at most `maxRequestsPerHour` (default **12**) AI requests per rolling hour, independent of
  the number of pools or plans. A new hour resets the budget.
- Every dropped request emits `RequestSuppressed(chainId, pool, reason)` with `reason` = `"backoff"`,
  `"cooldown"` (the per-chain `requestCooldown`) or `"hourly cap"`. `requestGateOf(chainId, pool)` and
  `requestsThisHour(chainId)` expose the state; `setBackoff(seconds, perHour)` tunes it.

Tests: `test_repeatedIdenticalEventsProduceOneRequest`, `test_changedRateProducesANewRequest`,
`test_backoffExpiryProducesANewRequest`, `test_ignoreVerdictRestartsTheBackoff`,
`test_vaultSkipRestartsTheBackoff`, `test_hourlyCapStopsRequestsPerChain`, `test_capIsPerChain`.

### Standing orders

Choose **YIELD_ONLY** (principal untouched; a period with no yield is skipped and does not consume a payment) or
**YIELD_THEN_PRINCIPAL** (pays from yield first, then principal; an unfunded period counts as a payment).
`createPlan(payee, amount, period, count, mode)`; `period >= minPeriod` (default 120s); 1..365 payments.
`YIELD_ONLY` plans expire after `maxSkips` (default 12) consecutive empty periods. `costBasis` tracks each
depositor's principal pro-rata on deposits, withdrawals and share transfers, so `yieldAvailable(owner)` is real
yield. Payouts keep working while deposits are paused.

**Known limitation: what `yieldAvailable` does and does not mean.** It is `convertToAssets(balanceOf(owner))`
minus `costBasis(owner)`, so it counts only yield already accrued in this vault, inherits ERC-4626 share-value
rounding (a few wei), and is not a forecast. `YIELD_THEN_PRINCIPAL` spends principal once yield runs out, by
design. The 2026-11-20 build got the accounting wrong: `_withdraw` shrank cost basis in proportion to shares
burned, so `yieldAvailable` read ~constant while a `YIELD_ONLY` plan paid and that plan could erode principal
instead of skipping. That is fixed in the current source (`7fe5da3`) and in both live 2026-11-22 vaults, whose
verified source contains the principal-only reduction; the Phase B2 run used only `YIELD_THEN_PRINCIPAL` with no
accrued yield, so its evidence is unaffected.

Honest limits: Reactive moves *messages*, not tokens. Funds never cross chains here. Rebalancing happens between
pools on one chain, and the omnichain layer is protection plus a yield signal.

## Trust model
Vault callbacks need (a) the Reactive callback proxy as `msg.sender` and (b) our Reactive contract as the injected
sender. For AI-driven moves the vault re-reads the verdict from the registry: right action, confidence at or above the
configured floor (70% default; **60%** on this deployment, matching the RSC), under 15 min old, never used, target
matches, only whitelisted pools, max 50% of TVL per call, cooldown.
Reactive-only actions (pause, heal, exit) cannot send funds to a third party, and `unpauseByReactive` only lifts a
pause set for the same reason (it can never lift an AI or admin pause).

## Live deployment (Base Sepolia + Unichain Sepolia + Reactive Lasna)

Current build: **2026-11-22 deployment**. Addresses below are live; the full address map and every Phase B2
evidence hash are in [`DEPLOYMENTS.md`](DEPLOYMENTS.md). The UI is deployed at
<https://ronin-live.vercel.app> and reads these addresses in live mode.

| Contract | Base Sepolia (84532) | Unichain Sepolia (1301) |
|---|---|---|
| `RoninVault` | `0xCD50707FED3Ef829b0965D6DDCF0Dab56e5cce66` | `0xce75a97917c8fd52eA30684F0988FAe4485D64cD` |
| `DecisionRequester` | `0xd3f0BD4a232AD8061DD119564AF64D8b6f340eBb` | `0xFcC603B48675Ae138890BF4A155A13A378DAA5B5` |
| `AIVerdictRegistry` | `0x1Ba4da5288751378c1813a256885c7e376592D34` | `0xA97D4F33F029928B8c0B54Ee47129Aa39F51007f` |
| asset | Aave USDC `0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f` | `MockUSDC` `0x0Bd0E5FDa3e21a23D0ef9B3267d1541c2AbE58F6` |
| pools | Aave adapter `0x6cE1f923B595Ade17FaF04fdE6700766DC7bF568` + stress `0x74815327b2650467eba2aF4D37e6D2Bd9467DbE0` | 16 mock pools (see `DEPLOYMENTS.md`); target U `0x79387679Eb59e5692b3FC566Dcc3fE484eBDB9F4` |
| callback proxy | `0x476F44b11F5C942c58f4c8E3d0300E5710743585` | `0x775c9B990ADe401060B78D0e98684eEf8d2466C1` |

Reactive Lasna (5318007): `RoninReactive` = `0x69107baF143C38722744a09e3f27c3c076469d5f`
(`minGapBps=50`, `breakerUtilBps=9500`, `spikeBps=150`, `staleAfter=900`, `requestCooldown=15`,
`rescoreEveryTicks=0`, `retryAfter=180`, `maxVerdictAge=900`, `MAX_ATTEMPTS=3`, `MAX_PLANS_PER_TICK=3`,
`requestBackoff=600`).

Live state at the end of the Phase B2 run (2026-11-23): RSC reserves **0.4292435 lREACT**, debt **0**; MCP
`HEALTHY`, 39/39 subscriptions, 0 reverts/hour; `feedOn=false`, `cronOn=false`, `watchdog=false`, no active plans,
no pending actions, `estimatedBurnPerHour()=0`; both vaults unpaused (Base 990 USDC, Unichain 997 USDC). The run
consumed **3.8075081 lREACT**, above the quoted worst case, because reserves hit zero twice and pool U was left
frozen by the breaker; both are documented in [`ai-service/PROOF.md`](ai-service/PROOF.md).

## Reproduce

### 1. Dependencies (the `lib/` submodules)

The dependencies are committed as pinned git submodules. Clone them with the repository:

```bash
git clone --recurse-submodules <repository-url>
```

If you already cloned without them, initialise the pinned revisions in place:

```bash
git submodule update --init --recursive
```

`remappings.txt` wires them up:

```
@reactive/=lib/reactive-lib-omni/
@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/
forge-std/=lib/forge-std/src/
```

`foundry.toml` pins `solc 0.8.29`, `evm_version = cancun` and `via_ir = true` (cancun because forge simulates
the Lasna system contract locally, which uses Cancun opcodes; via_ir because the callback encoders are wide).

### 2. Build and test

```bash
forge build
forge test -vv            # 103 tests, includes the idle and max-plan cron tick gas checks
cd ai-service && npm install && cd ..
```

### 3. Secrets

`DEPLOYER_PK AI_POSTER_PK AI_API_KEY AI_BASE_URL AI_MODEL BASE_SEPOLIA_RPC UNICHAIN_SEPOLIA_RPC LASNA_RPC`.
Fund the AI poster wallet with ~0.02 ETH on Base Sepolia (and Unichain Sepolia if you use it).

### 4. Deploy (order matters: the destination contracts need the Reactive contract's address)

```bash
# 1. Lasna: the Reactive contract
forge script script/1_DeployReactive.s.sol --rpc-url $LASNA_RPC --broadcast
export RSC=0x...

# 2. Base Sepolia: token, pools, requester, registry, vault
export CALLBACK_PROXY=0x476F44b11F5C942c58f4c8E3d0300E5710743585
forge script script/2_DeployChain.s.sol --rpc-url $BASE_SEPOLIA_RPC --broadcast
export BASE_USDC=0x... BASE_POOL_A=0x... BASE_POOL_B=0x... BASE_REQUESTER=0x... BASE_REGISTRY=0x... BASE_VAULT=0x...

# 3. (optional) Unichain Sepolia: same script, its own proxy
export CALLBACK_PROXY=0x775c9B990ADe401060B78D0e98684eEf8d2466C1
forge script script/2_DeployChain.s.sol --rpc-url $UNICHAIN_SEPOLIA_RPC --broadcast
export UNICHAIN_USDC=0x... UNICHAIN_POOL_A=0x... UNICHAIN_POOL_B=0x... UNICHAIN_REQUESTER=0x... UNICHAIN_REGISTRY=0x... UNICHAIN_VAULT=0x...

# 4. Lasna: register each chain with the Reactive contract (once per chain)
CHAIN_ID=84532 VAULT=$BASE_VAULT REQUESTER=$BASE_REQUESTER REGISTRY=$BASE_REGISTRY POOL_A=$BASE_POOL_A POOL_B=$BASE_POOL_B \
  forge script script/3_WireReactive.s.sol --rpc-url $LASNA_RPC --broadcast
CHAIN_ID=1301  VAULT=$UNICHAIN_VAULT REQUESTER=$UNICHAIN_REQUESTER REGISTRY=$UNICHAIN_REGISTRY POOL_A=$UNICHAIN_POOL_A POOL_B=$UNICHAIN_POOL_B \
  forge script script/3_WireReactive.s.sol --rpc-url $LASNA_RPC --broadcast
```

On Lasna add `--legacy --gas-price 110000000000`: the node rejects a transaction whose gas cost is above 1 lREACT.

## Demo script (save every tx hash: origin, Reactive, destination)

Set `PAYEE` to a second wallet before running section E.

```bash
cd ai-service && npm start     # second terminal; it only reacts to DecisionRequested

# deposit 1000 USDC on Base
cast send $BASE_USDC "approve(address,uint256)" $BASE_VAULT 1000000000 --rpc-url $BASE_SEPOLIA_RPC --private-key $DEPLOYER_PK
cast send $BASE_VAULT "deposit(uint256,address)" 1000000000 $DEPLOYER --rpc-url $BASE_SEPOLIA_RPC --private-key $DEPLOYER_PK

# A. AI loop: make pool B clearly better. The RSC computes features -> wakes the AI -> verdict -> vault rebalances
cast send $BASE_POOL_B "setRate(uint256,uint256)" 900 3500 --rpc-url $BASE_SEPOLIA_RPC --private-key $DEPLOYER_PK
# watch RateObserved, DecisionRequestSent, VerdictSeen, RebalanceRequested, LoopClosed on lasna.reactscan.net
# send the same setRate again: it is suppressed with RequestSuppressed(..., "backoff") because nothing moved

# B. Omnichain breaker: utilisation spike on Base pool A -> Base emergencyExit -> Unichain vault paused
cast send $BASE_POOL_A "setRate(uint256,uint256)" 500 9700 --rpc-url $BASE_SEPOLIA_RPC --private-key $DEPLOYER_PK
cast send $BASE_POOL_A "setRate(uint256,uint256)" 500 4000 --rpc-url $BASE_SEPOLIA_RPC --private-key $DEPLOYER_PK   # heal

# C. CRON watchdog: stop updating rates for 15 minutes -> vault paused (StaleDetected); any update heals it (StaleHealed)

# D. Dynamic subscription, no owner call to the RSC:
forge create src/mocks/MockLendingPool.sol:MockLendingPool --rpc-url $BASE_SEPOLIA_RPC --private-key $DEPLOYER_PK \
  --constructor-args $BASE_USDC 500 4000
export NEW_POOL=0x...
cast send $BASE_VAULT "addPool(address)" $NEW_POOL --rpc-url $BASE_SEPOLIA_RPC --private-key $DEPLOYER_PK
# the vault emits PoolAdded, react() subscribes to the new pool, RSC emits PoolWatched; filter count grows

# E0. Prepay callback fees on the destination chains. Callbacks are billed to the recipient in the
#     destination chain's native token; with zero reserves the network accepts the request but never
#     delivers it (you only see ActionRetried, then ActionStuck).
cast send 0x476F44b11F5C942c58f4c8E3d0300E5710743585 "depositTo(address)" $BASE_VAULT \
  --value 0.002ether --rpc-url $BASE_SEPOLIA_RPC --private-key $DEPLOYER_PK
cast send 0x775c9B990ADe401060B78D0e98684eEf8d2466C1 "depositTo(address)" $UNICHAIN_VAULT \
  --value 0.002ether --rpc-url $UNICHAIN_SEPOLIA_RPC --private-key $DEPLOYER_PK

# E. Standing orders. Mode: 0 = YIELD_ONLY, 1 = YIELD_THEN_PRINCIPAL.
cast send $BASE_VAULT "createPlan(address,uint128,uint32,uint16,uint8)" $PAYEE 1000000 120 3 0 \
  --rpc-url $BASE_SEPOLIA_RPC --private-key $DEPLOYER_PK
cast send $BASE_VAULT "createPlan(address,uint128,uint32,uint16,uint8)" $PAYEE 1000000 120 3 1 \
  --rpc-url $BASE_SEPOLIA_RPC --private-key $DEPLOYER_PK
# Then send nothing: on each CRON tick the RSC calls executePlan and the vault emits PlanExecuted.
# Watch PlanCreated / PlanExecuted / PlanSkipped on the vault, and ActionRetried / ActionStuck on Lasna.

# E2. Faster retry demo (3 CRON ticks is ~6 min by default; lower it for a recording):
cast send $RSC "setRetryParams(uint256,uint256)" 120 900 --rpc-url $LASNA_RPC --private-key $DEPLOYER_PK
# The retry path needs a callback that produces no ack. The forge suite covers it deterministically
# (`test_missingAckRetriesThenStuck`); on a live chain use a throwaway vault harness that reverts.
```

## Real Aave V3 mode (recommended: judges score usefulness)

Instead of two mock pools, the vault can hold the real Aave V3 USDC reserve on Base Sepolia. The Reactive contract
subscribes to the **Aave Pool's own `ReserveDataUpdated` event, filtered to that reserve (topic1)**, so it reacts to
live protocol activity, not to events we emit ourselves. One controllable mock "stress" pool stays beside it so the
demo is deterministic (Aave testnet rates rarely move on their own); label it as such in the video.

1. Aave V3 Pool on Base Sepolia (per Coinbase CDP docs, double-check against Aave's address book):
   `export AAVE_POOL=0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27`
2. Run step 2 once. With `AAVE_POOL` set and no `AAVE_ASSET`, the script **prints Aave's reserve list and stops**.
   Pick the USDC reserve and `export AAVE_ASSET=0x...`.
3. Get that test token from Aave's testnet faucet (testnet mode in the Aave app) and re-run step 2.
4. Sanity-check the adapter against the Aave UI: `cast call $AAVE_ADAPTER "rateBps()(uint256)"` should match the
   supply APY shown, and `utilizationBps()` the reserve utilisation.
5. Wire with `AAVE_ADAPTER`, `AAVE_POOL`, `AAVE_ASSET` set. Aave's event has rates but no utilisation, so the
   Reactive contract estimates utilisation as `liquidityRate / variableBorrowRate`, a lower bound, and the AI reads
   the exact figure from the adapter.

Profit gate: `cast send $VAULT "setMinAnnualGain(uint256)" 1000000` makes the vault skip any move that would earn
less than 1 USDC a year (emits `RebalanceSkipped`).

Admin knobs: `setMinPeriod(uint32)` (default 120s), `setMaxSkips(uint16)` (default 12) on the vault;
`setRetryParams(retryAfter, maxVerdictAge)` (360s, 900s), `setBackoff(seconds, perHour)` (600s, 12) and
`setParams(...)` on the RSC.

## Reactive's own tooling (use it, it saves hours)

**Reactive MCP**: a read-only diagnostics server for agents (`get_rc_health`, `trace_origin_event`,
`trace_reactive_tx`, `decode_callback`, `list_subscriptions`, `validate_subscription`, `estimate_cost`, plus the
prompts `diagnose_rc` and `review_rc_source`):

```bash
claude mcp add --transport http reactive-mcp https://mcp.rnk.dev/mcp
```
Then ask your agent: "run review_rc_source on src/RoninReactive.sol", "diagnose_rc <RSC address>",
"estimate_cost for the RSC". Do the review BEFORE the first Lasna deploy: a reverted `react()` is still billed.

**Keep the loop alive** (autonomous top-ups + a status endpoint for your UI at `http://localhost:8787/status`):
```bash
export LASNA_RPC=https://lasna-rpc.rnk.dev/ OPS_PK=$DEPLOYER_PK   # the ops wallet needs lREACT and ETH to top up
cd ai-service && npm run ops          # or: npm run ops:once
```

**Generate the submission evidence** after running the demo:
```bash
cd ai-service && BASE_VAULT=$BASE_VAULT UNICHAIN_VAULT=$UNICHAIN_VAULT npm run proof   # writes ai-service/PROOF.md
```
`proof.js` prints one row per **complete** loop (origin tx → Reactive tx → destination tx) and collapses refused
or ignored requests into a single count line. Standing-order payouts are complete loops too (`PlanCreated` →
`PlanScheduled` → `PlanExecuted`). Use `--from-block 8684076` to cover the whole deployment, and `--all` for an
appendix listing the reactions that never reached a destination.

### Measured Phase B latency (2026-11-22)

Fresh deployment on Reactive Lasna + Base Sepolia + Unichain Sepolia, mock lending pools on Unichain and the
Aave-mode vault on Base. Ten normal AI-gated rebalances and ten standing-order payouts were measured from
their on-chain events (origin tx → Reactive tx → destination tx). Full per-loop rows are in
[`ai-service/PROOF.md`](ai-service/PROOF.md).

**Recovery is excluded from these medians.** The 683 s verdict-44 loop is a recovery event, not loop speed:
its first callback hit a paused vault, an admin unpaused the vault, and the RSC healed it on attempt 2 of 3.
It is reported as recovery in [`DEPLOYMENTS.md`](DEPLOYMENTS.md) and [`ai-service/PROOF.md`](ai-service/PROOF.md).

| Loop type | n | Origin → Reactive | Origin → Destination | Request → Rebalanced |
|---|---|---|---|---|
| AI-gated rebalance (normal loops only) | 10 | median **19 s**, worst **23 s** | median **22 s**, worst **26 s** | median **20 s**, worst **24 s** (AI included) |
| Standing-order payout | 10 | **<1 s** | median **755 s**, worst **1230 s** | due → executed: median **50 s**, worst **102 s** |
| **Recovery: verdict 44 retry (excluded)** | 1 | — | — | **683 s**: paused vault + admin unpause + retry, attempt 2 of 3 |

For payouts, origin → destination grows with the 120 s cadence (it is time since `PlanCreated`), so the execution
lateness is the `due → executed` column. The AI column is `LoopClosed.requestToRebalanceSecs`, i.e. from
`DecisionRequested` to `Rebalanced`, so it includes model inference and both callbacks.

Economy rules that shaped the design: execution stops while debt > 0; reverted `react()` and failed callbacks are
still charged; callbacks under 100,000 gas are ignored; a Reactive transaction is capped at 900,000 gas; Omni blocks
are about 1s with instant finality (no reorgs, so the latency numbers are real).

## Operating costs

Measured on the 2026-11-22 deployment (mock/Aave mode, both chains). Every number is a receipt or a
`cast call` result recorded in [`ai-service/PROOF.md`](ai-service/PROOF.md); nothing here is an estimate
except the labelled quote.

| Item | Measured | Source |
|---|---|---|
| Full Phase B run (2026-11-23) | **3.8075081 lREACT** consumed (1.2367516 starting reserve + 3.0 in top-ups − 0.4292435 left) | PROOF.md, *Cost and deviations* |
| Worst-case quote before that run | 2.5 lREACT — the run exceeded it by 1.31 lREACT | PROOF.md |
| Reserves running out | twice; debt peaked at 0.0284 and later 0.0097 lREACT, both cleared by a top-up, debt ended at 0 | PROOF.md |
| Top-ups needed mid-run | three × 1 lREACT (`0x800dbfe…`, `0xd7aeca6…`, `0xb38f70b…`) | PROOF.md |
| Idle CRON tick | 74–79k gas | Phase B gas measurement, note below |
| One plan or retry callback inside a tick | ~137k gas | Phase B gas measurement, note below |
| Old 5-plan tick (before the per-tick cap) | 746,897 gas ≈ 0.08–0.1 lREACT at 110 gwei | Phase B gas measurement, note below |
| Per-tick cap / tick rate | 3 plans + 2 retries per tick, 30 ticks/h | PROOF.md |
| Total Phase B budget | ~6.7 of 12.238 lREACT spent (deploy gas, 4 lREACT RSC funding, 1.5 lREACT reserve seed) | PROOF.md |
| Burn right now | 0 gas/h — feed off, cron off, no plans, no pending actions | PROOF.md, *Final state* |

- Callbacks are billed to the recipient (vault, requester) in the destination chain's ETH. Prepay reserves at the
  destination callback proxy with `cast send <proxy> "depositTo(address)" <addr> --value 0.01ether`; a recipient with
  no reserves still gets its callback requests accepted but **never delivered** (you only see `ActionRetried`, then
  `ActionStuck`). You can also top up the contract itself (`cast send <addr> --value 0.005ether`) and call
  `coverDebt()` if callbacks stop.
- The Reactive contract pays in lREACT. **CRON is subscribed only while there is work**, so an idle RSC costs
  nothing: creating a plan (or leaving an action unacked, or enabling the watchdog) subscribes to `Cron100`;
  `CronEnabled` / `CronDisabled` mark each transition and `needCron()` says which state you are in. A tick costs
  ~79,000 gas with nothing due (measured: 74-79k) and each plan or retry callback adds ~137,000 gas, capped at
  3 plans + 2 retries per tick. `estimatedBurnPerHour()` returns the gas per hour at those caps (30 ticks/h), and
  `estimatedBurnPerHourWei(gasPrice)` the same in wei; with nothing pending it returns 0. A 5-plan tick on the old
  build was 746,897 gas (0.08-0.1 lREACT at 110 gwei), so the caps are what keep the burn predictable.
  The stale-data watchdog is opt-in: `cast send $RSC "setWatchdog(bool)" true ...` keeps cron alive on its own.
  Check its economy with
  `cast call 0x8888888888888888888888888888888888888888 "reserves(address)(uint256)" $RSC --rpc-url $LASNA_RPC` and
  `cast call 0x8888888888888888888888888888888888888888 "debt(address)(uint256)" $RSC --rpc-url $LASNA_RPC`;
  refill with `cast send 0x8888888888888888888888888888888888888888 "depositTo(address)" $RSC --value 0.5ether`.
- **Every deployed contract has published, matching source.** Vaults, registries, requesters, the Aave adapter,
  `MockUSDC` and the mock pools verify on Blockscout; the Reactive contract verifies on Sourcify (which is what
  Reactive Network documents). Explorer links, per-contract status and the exact `forge verify-contract` commands
  are in [`DEPLOYMENTS.md`](DEPLOYMENTS.md#verification), and the landing page footer links to the same pages.
  The Reactive contract alone:
  `forge verify-contract --verifier sourcify --chain-id 5318007 <addr> src/RoninReactive.sol:RoninReactive`.
