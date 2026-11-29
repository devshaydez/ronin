# Ronin

**Deposit once. It finds the best yield, protects your money across chains, and pays your bills from what it earns.**

How it works in one line: Reactive Network watches the pools around the clock, an AI checks whether a move is worth
making, and the vault double-checks the AI before it moves anything.

- **Smarter moves:** it finds the best yield, and an AI decides whether the move is worth it.
- **Protected across chains:** a dangerous pool is frozen and the other chains' vaults pause, then heal.
- **Yield that pays you:** standing orders pay your bills from what the deposit earns.

**Live app:** [ronin-live.vercel.app](https://ronin-live.vercel.app) · **Demo video:** coming, added before submission · **Proof:** [ai-service/PROOF.md](ai-service/PROOF.md) · **Security:** [SECURITY.md](SECURITY.md) · **Deployments:** [DEPLOYMENTS.md](DEPLOYMENTS.md) · **Verified contracts:** [DEPLOYMENTS.md#verification](DEPLOYMENTS.md#verification)

## The AI in the loop

Reactive does the watching and the arithmetic. The AI answers one question: is a move worth it?

- **What it sees.** A `DecisionRequested` event — candidate pool, rate, EMA, utilisation, gap, risk score (0-10000),
  trigger — plus a snapshot of every whitelisted pool (name, rate, utilisation).
- **What it returns.** `action` (`ACT` / `IGNORE` / `PAUSE`), `targetPool`, `confidence` 0-1 and `reasoning` (280
  chars max). The service sanitises it first: an unknown action becomes `IGNORE`, confidence is clamped, an `ACT`
  whose target is not the best safe pool is downgraded.
- **What lands on-chain.** The registry stores the action, `confidenceBps`, target, `reasoningHash` and timestamp, and
  emits the reason text in `VerdictReasoning`, so both score and reason are public.
- **Which model.** NEAR AI, OpenAI-compatible `/chat/completions` at `temperature: 0`. The id comes from `AI_MODEL`
  and is not recorded in this repository.
- **What the vault checks.** Right action, confidence at or above its floor (70% default; 60% on the Unichain vault
  and the RSC, 70% on Base), age under 15 min, never used before, matching whitelisted target, 50% move cap,
  cooldown, profit gate (`minAnnualGain`).

- **Noise does not move money.** A spike the AI distrusts ends as `IGNORE`, and the vault re-checks every number.
- **Every decision is readable.** Confidence and reason are on-chain, so anyone can see why money moved.
- **The failure mode is a no-op.** If the AI is slow or offline, nothing moves: the vault never guesses.

**One real verdict.** Verdict 39 on Unichain: `ACT`, confidence **6800**, target pool U. On-chain reason: "Target rate
2400 bps is about 2x the typical 1000 bps peer rate and matches its EMA (2389), so it is sustained rather than a
spike." ([verdict tx](https://unichain-sepolia.blockscout.com/tx/0x85d7fd0b8ac41f60970afc966e7b56452928b8e07f1adba50c3b120cda9a2979),
[request tx](https://unichain-sepolia.blockscout.com/tx/0x05bf623ccd00537b45c13912ebda8e488d4f942f5e5c27da0a9b449696480472)).
It cleared that vault's 60% floor, yet the vault still refused every callback for it with `bad target`, because the
breaker had frozen pool U (no failed destination tx exists: Lasna does not post callback results back). An admin
[unfroze the pool](https://unichain-sepolia.blockscout.com/tx/0xff8d329397b5973c80791ed0aabc4c469ab02efbb0d297a37fa9a7226e320fba),
and after an unpause a fresh verdict 44 at 7000 landed instead.

Of the 47 verdicts on the two registries, 26 were `ACT`, 17 `IGNORE` and 4 `PAUSE`. `npm run verdicts` (read-only,
no keys) reads them back from the contracts and prints the same counts; the service's own log is
[docs/evidence/verdicts.jsonl](docs/evidence/verdicts.jsonl).

## What needs the AI and what does not

- **The AI gates one thing: a yield rebalance between pools.** No verdict, no move.
- **Protection never waits for it.** The omnichain breaker, the stale-data watchdog and the pause/heal callbacks are
  Reactive-only; `test_breakerTripsOnHighUtilisationWithoutAI` and `test_watchdogIsOptInAndKeepsCronOn` prove those
  paths need no verdict.
- **Payouts and cron are Reactive-only too.** `test_planPaysWhilePaused` and the cron tests cover standing orders
  with no AI step in the path.
- **If the AI service is down, a rebalance simply does not happen.**
- An AI-offline drill on a live chain is **evidence run pending** (not in `ai-service/PROOF.md`).

## The problem

> "I want my yield to pay my bills without watching rates, moving funds or reacting to risk."

One deposit, then Ronin watches the rates and moves the capital only when an AI verdict says the move is worth it and
the vault's own on-chain checks agree. If a spike turns out to be real risk instead, it pulls out before the loss
lands, and it pays a standing order out of what the deposit earns.

**More detail.** If a pool turns dangerous, Ronin pulls the money out and pauses deposits on every chain until the
danger clears. Your deposit stays in the vault contract on its own chain and only you can withdraw it, so a wrong
verdict or a leaked AI key cannot take it: the AI can propose a move, but only the vault can make one. The admin can
add pools, unpause, unfreeze and change parameters, but cannot withdraw user funds.

## Why Reactive

Reactive's 2026 outlook article, [*Reactive Network Utility: Looking forward to 2026*](https://blog.reactive.network/reactive-network-utility-looking-forward-to-2026),
describes **Autonomous Yield Optimization** as yield strategies that stop being static: capital flows adapt as
returns, risks and liquidity conditions evolve, without constant tuning or a keeper. Ronin is that build on the
piece of it that is actually deployed: one Reactive contract on Lasna subscribes to rate and vault events on Base
Sepolia and Unichain Sepolia, computes an EMA, deviation, spike and 0-10000 risk score on-chain in `react()`, asks
an off-chain model only when the numbers warrant it, re-checks that answer in the vault, and then acts through
callbacks — rebalance, pause, exit, or pay a standing order. The same contract pauses every other chain's vault when one chain trips its breaker, and
heals the pause when the trigger clears. No keeper bot polls anything in that loop.

## Beyond a basic Reactive rebalancer

The simplest Reactive vault watches two rates, compares the gap to a threshold, and moves funds when it is wide
enough. Ronin starts there and handles what that rule cannot.

| What a threshold rule cannot handle | What goes wrong | What Ronin does |
|---|---|---|
| A rate spike that is noise or manipulated | The rule moves on a number nobody checked | The AI verdict is advisory; the vault re-validates confidence, age, single use, target pool, the 50% move cap, cooldown and the profit gate in `_consumeVerdict` / `rebalance` |
| Stale or missing rate data | The rule keeps acting on an old rate | The opt-in stale-data watchdog pauses a chain after 15 min of silence and heals when data returns; a verdict older than 15 min is rejected |
| A pool that becomes dangerous | Money stays in a failing pool | The omnichain breaker calls `emergencyExit` at utilisation ≥ 95%, freezes that pool, pauses every other chain's vault, and heals when utilisation drops; an admin must unfreeze the pool |
| A callback that fails or is never confirmed | The action silently does nothing | Every ACT rebalance and payout is tracked until its ack; after `retryAfter` it retries, at most 3 attempts, then emits `ActionStuck`, stops retrying, and a stuck plan is deactivated |
| A decision loop that spams requests or burns the reserve | The AI is asked repeatedly and the budget drains | Per-pair backoff (600 s) and a 12-per-hour cap per chain; cron is subscribed only while `needCron()` is true (a plan, an unacked action, the watchdog, or a non-zero rescore interval, which is 0 here); `estimatedBurnPerHour()` returns 0 when idle |
| Rebalancing with no use for the money | Better APY that nobody spends | Standing orders pay from yield (`YIELD_ONLY` or `YIELD_THEN_PRINCIPAL`) and track each owner's `costBasis` |
| Proof | Claims without receipts | 10 measured loops (22 s median), 10/10 payouts, MCP `HEALTHY` at 39/39 subscriptions, published source for every deployed contract, and `npm run verify`'s six live checks |

Ronin does not claim to have invented rate-based rebalancing. The contribution is making that loop safe, cost-aware
and useful: the yield pays the bills.

## Judge's 3-minute path

1. **Open the live app** — <https://ronin-live.vercel.app>. It runs in live mode and reads the deployed contracts.
2. **See real movement on [/app/pools](https://ronin-live.vercel.app/app/pools)** — the *Money moved* panel lists
   AI-approved rebalances with receipt links (the verdict that allowed each move, the amount, the destination pool).
3. **Open the Reviewer proof tab** — [/app/reviewer](https://ronin-live.vercel.app/app/reviewer) → *Proof*: six
   receipts from the measured run (rebalance, retry, loop close, breaker trip, payout, cross-chain heal), the
   latency breakdown, and the 683 s retry labelled as recovery.
4. **Run the read-only check** — `npm install --prefix ai-service` once, then `npm run verify` from the repo root.
   No private keys, no writes; every check prints PASS or FAIL against the live deployment. All six checks pass
   on 2026-11-28: no debt, 0.94 lREACT of reserves, subscriptions healthy, feed and cron both off with no active
   plans. It reports live state, so it goes red again if reserves run out.
5. **Read [`SECURITY.md`](SECURITY.md)** — actors, threat model with the test that proves each property, the single
   admin key, and what is not audited.

### Questions a judge will ask

| Question | Short answer | Proof |
|---|---|---|
| Can a contract react without a bot? | Yes. One Reactive contract subscribes to rate and vault events and computes EMA, deviation, spike and risk score on-chain; nothing polls off-chain. | [Reactive infrastructure](#reactive-infrastructure-used) |
| Does it keep state across chains? | One brain keeps per-chain state on Lasna; each vault keeps its own funds and trusts only its callback proxy plus the RSC. | [How it works](#how-it-works) |
| What if the AI is wrong or offline? | Wrong: the vault re-checks and refuses (verdict 39). Offline: no rebalance happens; protection and payouts continue. | [What needs the AI](#what-needs-the-ai-and-what-does-not) |
| What does it cost to run? | 3.8075081 lREACT for the measured Phase B2 run; idle is 0 gas/h with feed, cron and plans off. | [Operating costs](#operating-costs) |
| What happens when a callback fails? | The RSC retries until the ack arrives, at most 3 attempts, then `ActionStuck`; a deterministic revert therefore costs attempts. | [Challenges](#challenges-i-ran-into) |
| Who can move funds? | Only the depositor, through ERC-4626 `withdraw`; the AI can answer a request but cannot move funds, and the admin cannot withdraw user funds. | [Trust model](#trust-model) |

## How each flow works

The labels below are the contract and event names you will see on the explorers and in `ai-service/PROOF.md`.

<details>
<summary><b>(a) The AI-gated rebalance loop</b> — rate event to money moved</summary>

```mermaid
sequenceDiagram
    participant P as Lending pool
    participant R as RoninReactive (Lasna)
    participant Q as DecisionRequester
    participant AI as ai-service
    participant G as AIVerdictRegistry
    participant V as RoninVault
    P->>R: RateUpdated → RateObserved
    R->>R: EMA, deviation, spike, risk score, then the gap check (RequestGate)
    R->>Q: requestDecision callback
    Q-->>AI: DecisionRequested
    AI->>G: postVerdict (ACT)
    G-->>R: VerdictPosted → VerdictSeen
    R->>V: rebalance(verdictId, pool) callback
    V->>V: proxy + RSC sender, pool live, cooldown, verdict fresh and unused, 50% cap, profit gate
    V->>P: withdraw from lower-rate pools, deposit into target
    V-->>R: Rebalanced or RebalanceSkipped
    R->>R: LoopClosed (request → rebalance seconds)
```

The vault re-checks everything itself. A verdict that the vault refuses stays consumed and the RSC re-arms the
request gate, so the AI is not asked the same question again just because the rate is still there.

</details>

<details>
<summary><b>(b) The omnichain breaker and heal</b> — no AI in this path</summary>

```mermaid
sequenceDiagram
    participant P as Pool with a spike
    participant R as RoninReactive
    participant V as RoninVault on that chain
    participant O as Every other chain's vault
    P->>R: RateUpdated (utilisation ≥ 9500 bps)
    R->>V: emergencyExit(pool)
    V->>V: freeze the pool, withdraw everything
    V-->>R: EmergencyExit
    R->>O: pauseByReactive(OMNI_BREAKER)
    O-->>O: PausedByReactive
    P->>R: RateUpdated (utilisation back down)
    R->>O: unpauseByReactive(OMNI_BREAKER)
    O-->>O: UnpausedByReactive
```

The exited pool stays **frozen** until an admin reviews it; the heal only lifts a pause the RSC set for the same
reason, never an AI or admin pause.

</details>

<details>
<summary><b>(c) The standing-order payout</b> — create once, cron pays</summary>

```mermaid
sequenceDiagram
    participant U as Plan owner
    participant V as RoninVault
    participant R as RoninReactive
    participant C as Cron100
    U->>V: createPlan(payee, amount, period, count, mode)
    V-->>R: PlanCreated
    R->>R: mirror the plan, subscribe Cron100
    C->>R: tick
    R->>V: executePlan(id) callback
    alt YIELD_ONLY and yield < amount
        V-->>R: PlanSkipped (payment kept, period moves)
    else enough to pay
        V->>V: yield first, then principal if the mode allows
        V-->>R: PlanExecuted (nextDue, remaining)
    end
    R->>R: ack clears in-flight, and the last payment, a cancel or max skips ends the plan
```

`YIELD_ONLY` expires after `maxSkips` (12) consecutive empty periods; `YIELD_THEN_PRINCIPAL` consumes a payment on
an unfunded period. Cron is dropped when no plan, retry or watchdog work is left.

</details>

## Testnet transactions

Every hash below is copied from [`ai-service/PROOF.md`](ai-service/PROOF.md) and links to its explorer. Where PROOF
does not record a hash, the gap is stated instead of filled in.

<details>
<summary><b>AI-gated rebalance — verdict 44, the retry that heals</b> (PROOF §4)</summary>

1. `VerdictSeen 44` + `RebalanceRequested` (ACT, confidence 7000, target pool U), Lasna — [Reactscan](https://lasna.reactscan.net/tx/0x3361c4be7390f78f8092d4b20b0abb9791b7876a897683995c85f38c16250cca)
2. First callback rejected by the paused vault — **no tx hash exists**; Lasna does not post callback results back.
3. Admin `unpause()`, Unichain — [Blockscout](https://unichain-sepolia.blockscout.com/tx/0x12b0575b35776d0d71a94dbef7c07f9e2ce77a127204aa341617ce8bd2c398be)
4. Retry callback for verdict 44 (attempt 2), Lasna — [Reactscan](https://lasna.reactscan.net/tx/0x9e80c7d4e81944796819688f5404cb3dfd80f90231a9a69e903b5e5b3fceebfa)
5. `Rebalanced(44, U, 498.762144 moved, 990.000000 deployed)`, Unichain — [Blockscout](https://unichain-sepolia.blockscout.com/tx/0xa71bcca7a280c61258e0050226b3287bcfdf5d416aa2cef386ce602a32b54ece)
6. `LoopClosed(1301, 44, 683 s)`, Lasna — [Reactscan](https://lasna.reactscan.net/tx/0x21032d303e9860d0b7c84e6a70aad5da9728766d3a81f78ed3a6c325a6a82dc1)

The 683 s is recovery, not loop speed. The origin `RateUpdated` that started the request is not recorded for this
verdict, so it is not linked here.

</details>

<details>
<summary><b>Omnichain breaker and heal</b> (PROOF §2)</summary>

1. Unichain pool U `setRate(2400, 9700)` — [Blockscout](https://unichain-sepolia.blockscout.com/tx/0xfe66a1bb4d49350c74f0348159980a361166b800ad2cb10a8f30c6613934379b)
2. `BreakerTripped(1301, U, 9700)`, Lasna — [Reactscan](https://lasna.reactscan.net/tx/0x691e0c939e31a06f040bf39dea366bc38151c2cbbbfe04422bf941734c3aea64)
3. `EmergencyExit`, 500 USDC pulled, Unichain — [Blockscout](https://unichain-sepolia.blockscout.com/tx/0x58b4999a16631e27b6daac5273f969d8f26e0ef282ae7c9725b0c112c7a02bf0)
4. `ExitObserved` + `OmniPause(84532)`, Lasna — [Reactscan](https://lasna.reactscan.net/tx/0x3a006972dcbb0e90560c7c56faa89a187400a899975720f472ee227e64eb64bb)
5. Base `PausedByReactive(OMNI_BREAKER)` — [Blockscout](https://base-sepolia.blockscout.com/tx/0x97e7dd3be8a95acc252efa5073d19a6669f30bce0b3e89e7e25f3abd400647e9)
6. Unichain pool U `setRate(2400, 3500)` heal — [Blockscout](https://unichain-sepolia.blockscout.com/tx/0x44845c46081d0570645982135035319c98240c98fb607fceb39e871720cf89d6)
7. `BreakerCleared` + `OmniHeal(84532)`, Lasna — [Reactscan](https://lasna.reactscan.net/tx/0xc2a51d4270dcb3a43f5fc07dea609ff65d23a15bee31b7224477dd82a9b1ab56)
8. Base `UnpausedByReactive(OMNI_BREAKER)` — [Blockscout](https://base-sepolia.blockscout.com/tx/0x1bcddab6b02b99651e4e719c40e9076ea5cc4f3da6bad99f8f629e5e6073a723)

</details>

<details>
<summary><b>Standing order — YIELD_ONLY plan 1 and its three payouts</b> (PROOF §3)</summary>

1. `PlanCreated` plan 1, 1 USDC every 120 s × 3, Unichain — [Blockscout](https://unichain-sepolia.blockscout.com/tx/0x89ae2128313e1acf4fae478d42011516a1c9c89527d093f8297fb17efe5363f5)
2. Payout 1, `fromYield 1.000000`, `fromPrincipal 0` — [Blockscout](https://unichain-sepolia.blockscout.com/tx/0x05c46ec5504583cbf9e49d8b75ccccb533a5f0ecce6a40e6866c167bd5c17518)
3. Payout 2 — [Blockscout](https://unichain-sepolia.blockscout.com/tx/0xc6150baa76821bad294c4421edc4de4a47788a48853bdbe783111b708e76ad9f)
4. Payout 3 — [Blockscout](https://unichain-sepolia.blockscout.com/tx/0x89de8df2c24342359cd7d7024988cbb2025646db351312f72d55a49065162570)

The Lasna `PlanScheduled` / cron tick that fired these is not recorded with a hash in PROOF.md for this run, so it
is not linked. The destination side is complete: all three payouts are on chain and `costBasis` stayed 1000.000000.

</details>

## Testing

`forge test` runs **104 tests**: 103 unit and fuzz tests plus one invariant suite with six properties.

| File | Tests | What it covers |
|---|---|---|
| `test/RoninVault.t.sol` | 41 | ERC-4626 accounting and cost basis, plan modes and expiry, verdict checks, pause/heal, breaker exit |
| `test/RoninReactive.t.sol` | 55 | EMA/risk, request backoff and hourly cap, dynamic cron, acks/retries, Aave feed, confidence pre-check |
| `test/AaveAdapter.t.sol` | 7 | adapter rate/utilisation reads and real Aave event filtering |
| `test/RoninVaultInvariant.t.sol` | 6 invariants | the properties below, over random sequences of user and Reactive actions |

```bash
forge test                                             # everything
forge test -vv                                         # with gas logs
forge test --match-contract RoninVaultInvariantTest -vv # only the invariants
```

Three tests are `testFuzz_` and run at Foundry's default **256 runs** each. The invariant suite is configured
inline in the test file: **48 runs × 40 calls** (1,920 handler calls per run), with reverts allowed because the
fuzzer may pick impossible inputs that the handler catches. The handler drives `deposit`, `withdraw`,
`transfer`, yield accrual, `emergencyExit`, and real request → verdict → `rebalance` cycles through the proxy.

| Invariant | In plain words |
|---|---|
| `invariant_totalAssetsCoversOwnerClaims` | The vault is worth at least what all owners could withdraw (a few wei of rounding). |
| `invariant_costBasisNeverExceedsValue` | An owner's principal never exceeds what their shares are worth, beyond deposit rounding. |
| `invariant_totalCostBasisCoveredByAssets` | All owners' principal together is covered by the vault's assets. |
| `invariant_frozenPoolHoldsNoFunds` | A frozen pool holds none of the vault's money and never receives new funds. |
| `invariant_verdictNeverUsedTwice` | Replaying a spent verdict always reverts. |
| `invariant_rebalanceRespectsMoveCap` | A rebalance never moves more than `maxMoveBps` (50%) of total assets. |

**One honest test result.** The strict form of the cost-basis invariant failed during the first runs: a 994-wei
deposit was credited 994 wei of basis but minted 993 shares worth 993 wei. `deposit` adds `assets` to `costBasis`
while ERC-4626 floors the share mint, so the basis can sit a wei or two above the share value (2 wei was the
largest gap seen). Withdrawals and transfers already clamp the basis to the position value; deposits do not. The
suite therefore allows **1,000 wei (0.001 USDC)** of dust on that invariant, and the same per owner on the
aggregate; the bound is stated in the test rather than left implicit. It is a rounding gap, not a way to extract
value: any real overstatement would be asset-scale, not dust, and `invariant_totalAssetsCoversOwnerClaims` still
holds. No contract was changed for these tests.

## Measured, not claimed

From [`ai-service/PROOF.md`](ai-service/PROOF.md): the 2026-11-23 run against the live 2026-11-22 deployment. Every
row is an on-chain receipt; nothing here is an estimate. Stage medians are the ten complete AI loops the app plots
in the Reviewer proof tab.

| Measured | Value | What it is |
|---|---|---|
| Reactive reaction | **2.0 s** median | rate event → request posted by the Reactive contract |
| Request callback | **5.7 s** median | request posted → AI service receives it |
| AI model call | **12.0 s** median | the off-chain inference hop |
| Verdict to rebalance | **2.0 s** median | AI verdict posted → vault moves the funds |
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
| Callbacks as a trigger for off-chain work | Hop 1 calls `DecisionRequester` on the origin chain, and a verdict is only accepted as the answer to that request |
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
- **No external audit.** The 103 unit/fuzz tests and the 6-property invariant suite are evidence of intended
  behaviour, not proof of safety.
- **Funds never cross chains.** There is no bridge: Reactive coordinates (information in, instructions out), the
  vaults stay local. A compromise of one chain cannot drain the other directly.
- **A wrong verdict costs a refused move, not funds.** The AI can only post an answer to an open request, and the
  vault re-validates everything: action, confidence, age, single use, target pool, whitelist, max 50% of TVL per
  call, cooldown and the profit gate. A leaked AI key cannot move funds on its own.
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

## Known issues

- **`Rebalanced` does not record the from-pool.** The event carries the destination pool, moved amount and deployed
  amount only, so the source of a move is inferred from the preceding request and rate event, not read from the
  receipt.
- **Callback results are not posted back to Lasna.** A callback that reverts is invisible on the Reactive side; the
  RSC only sees that no ack arrived and retries (max 3 attempts, then `ActionStuck`). That is why the first, failed
  callback of verdict 44 has no destination tx hash, and why the 683 s loop is reported as recovery. It also means
  a destination that reverts for a deterministic reason still costs retry attempts.
- **`npm run verify` prints time-since figures that age.** “Last AI loop … 3 h ago”, “Last payout … 2 days ago” are
  computed when you run it; they are a snapshot of that moment, not a live-updating dashboard.
- **The UI's history snapshot is a fixed point.** `ui/src/data/events-snapshot.json` is built at build time with a
  `generatedAt` time and a head block per chain; the app scans only the tail after it. Rows without a stored
  timestamp get their time estimated from block distance, so old entries can be a few seconds off.
- **History is bounded by public RPC limits.** When a scan cannot reach the deployment block it shows a partial
  history note instead of pretending the list is complete.
- **Mock pools and a mock asset.** 16 of the Unichain pools and `MockUSDC` are owner-controlled mocks; the Base
  vault's real leg is the Aave V3 adapter, and testnet Aave rates rarely move on their own, which is why a
  controllable stress pool sits beside it. These are demo levers, not a yield product.
- **One admin key.** `onlyAdmin` on the vaults and `onlyOwner` on the RSC are the same EOA. It cannot withdraw user
  funds or post verdicts, but it can change parameters. A real deployment needs a multisig and a timelock.
- **Cost-basis history.** The 2026-11-20 build reduced cost basis in proportion to shares burned; it is fixed in the
  source and in both live 2026-11-22 vaults, and the defect's run is documented rather than hidden.
- **Invariant coverage is the vault only.** The handler covers deposits, withdrawals, transfers, accrual, breaker
  exits and verdict-gated rebalances. Plans, the registry and the RSC scheduling loop are covered by unit and fuzz
  tests, not by the invariant suite.

## Challenges I ran into

**2026-11-20 — request spam.** *Symptom:* every repeated `RateUpdated` produced another `DecisionRequested`, so the
AI was asked the same question while the rates sat still. *Cause:* `react()` requested on every gap or spike with no
memory of what it had already asked. *Fix:* a per-`(chain, pool)` `RequestGate` plus a per-chain rolling-hour budget
(commit `6d1853a`); a changed rate, an `IGNORE`, a `VerdictSkipped` or a vault `RebalanceSkipped` re-arms the gate.
Tests: `test_repeatedIdenticalEventsProduceOneRequest`, `test_backoffExpiryProducesANewRequest`,
`test_hourlyCapStopsRequestsPerChain`.

**2026-11-20 — a 746,897-gas cron tick.** *Symptom:* a tick with five due plans cost **746,897 gas**, about 83% of
the 900,000-gas cap on a Reactive transaction, and the budget drained in minutes. *Cause:* cron ran every tick and a
tick could execute every due plan. *Fix:* cron is subscribed only while work exists, with at most **3 plans + 2
retries** per tick and a round-robin cursor (commit `cf7ec99`). An idle tick now measures 74–79k gas and
`estimatedBurnPerHour()` returns 0 when nothing is pending.

**2026-11-22 — the cost-basis defect.** *Symptom:* `yieldAvailable` read 40 USDC, then still 37 USDC after 25 USDC of
`YIELD_ONLY` payouts, while the pot shrank — the plan was spending principal without hitting the skip path.
*Cause:* `_withdraw` reduced `costBasis` in proportion to shares burned, which also removed the same fraction of
unrealised gain. *Fix:* commit `7fe5da3` measures yield first and reduces basis only by the principal part. Both
live 2026-11-22 vaults contain the fix; `test_sixYieldOnlyPayoutsLeavePrincipalUntouched` locks it in.

**2026-11-22 — a deterministic retry revert.** *Symptom:* the RSC sent a low-confidence `ACT` to the vault, the
vault reverted `low confidence`, and the retry machinery spent attempts on a verdict that could never land.
*Cause:* the confidence floor was only enforced by the vault. *Fix:* commit `11c77fc` makes the RSC check
`minConfidenceBps` first and emit `VerdictBelowThreshold` instead of calling the vault; a low-confidence `PAUSE` is
still delivered, because stopping is the safe direction.

**2026-11-23 — the retry that took 683 s.** *Symptom:* verdict 44's first callback reverted and there is no failed
destination transaction to link; `LoopClosed` reports 683 s. *Cause:* verdict 40 had paused the Unichain vault, and
Lasna does not post callback results back. *Fix:* an admin `unpause()`, then the RSC's retry landed on attempt 2 of 3
and emitted `Rebalanced`. It is labelled recovery everywhere, not folded into the latency medians.

*Why there is no result to read:* a Reactive callback is fire-and-forget. The RSC gets no return value and no
failure event; it only sees whether the destination later emits the ack event it subscribed to. That is why the
design uses acks plus bounded retries instead of inspecting callback results, and why a destination that reverts
deterministically still costs attempts.

**2026-11-23 — a frozen target.** *Symptom:* every retry for verdict 39 reverted `bad target`. *Cause:* the step-2
breaker's `emergencyExit` had frozen pool U, and `rebalance` refuses a frozen target. *Fix:* unfreeze it (tx
`0xff8d3293…`), obtain a fresh verdict (44) rather than reuse 39, and let the retry land.

**2026-11-28 — reserves hit zero and the contract went debt-blocked.** *Symptom:* `npm run verify` reported two
FAILs: 0 reserves, **0.0287732 lREACT** debt, Omni marking the RSC `IN_DEBT_BLOCKED`, which stops execution.
*Cause:* a test standing order was left active, so `Cron100` stayed subscribed and kept paying for ticks until the
reserve was empty. *Fix:* cancel the plan, `depositTo` 1.0287732 lREACT (tx
`0x10e6f08b…0dca7`, receipt status 1), debt 0, 1.0 lREACT reserves; the contract then dropped cron itself and left
0.94 lREACT with `estimatedBurnPerHour() = 0`. Reserves are an operator top-up, not an endowment — it will go red
again if they run out.

## Roadmap and future developments

Everything in this list is **not built**. The order is the order I would tackle it.

- **Privacy — not built.** Reactive has no privacy stack today, so Ronin does not pretend to have one: balances and moves are
  public. Not attempted.
- **Depeg guard from pool events — not built.** Extend the breaker from utilisation spikes to stablecoin peg deviation, driven
  by the same pool events the contract already subscribes to.
- **More chains and destinations — not built.** Additional origin chains and payout destinations, using the same per-chain
  registration path.
- **Pausable base contracts — not built.** Adopt a functional omni pausable base if Reactive ships one that redeploys cleanly,
  replacing the local `disableFeed` / `enableFeed` pattern.
- **Mainnet — not built.** Only after an audit, a multisig/timelock admin and a real yield venue on the destination chains.
- **Uniswap integration — not built.** Two uses: a depeg guard reading pool events, and paying a standing order in
  any token by swapping the vault's asset at execution time. Both need a venue on the destination chain and a new
  audited code path; neither is in this deployment.
- **More yield strategies — not built.** The vault compares lending rates only; there is no liquidity-provision,
  basis trade or reward-claiming strategy.
- **Mutation testing and formal verification — not built.** The invariant suite is randomised testing, not a proof.
  Mutation testing would check that the tests catch deliberate contract bugs; formal verification of `_withdraw`,
  cost basis and the verdict checks is the natural next step.

## Acknowledgements

- Reactive Network's 2026 outlook article, [*Reactive Network Utility: Looking forward to 2026*](https://blog.reactive.network/reactive-network-utility-looking-forward-to-2026),
  for the Autonomous Yield Optimization framing this build follows.
- Reactive's documentation (<https://dev.reactive.network>) — the economy and debugging pages shaped the reserve,
  debt and `depositTo` handling; the mainnet/Lasna page documents the faucet contracts.
- Reactive MCP (<https://mcp.rnk.dev/mcp>) — `get_rc_health`, `trace_reactive_tx`, `decode_callback` and
  `list_subscriptions` produced the health and trace evidence in `docs/mcp-evidence/`.
- The Reactive testnet faucet contracts on Base Sepolia (`0x2afaFD298b23b62760711756088F75B7409f5967`) and
  Ethereum Sepolia (`0x9b9BB25f1A81078C544C829c5EB7822d747Cf434`) for the lREACT this build ran on.
- OpenZeppelin Contracts (ERC-4626 and ERC-20), Foundry, Aave V3's Base Sepolia test deployment, and the Base
  Sepolia and Unichain Sepolia Blockscout explorers.

---

# How it works

ERC-4626 vaults on Base Sepolia and Unichain Sepolia, orchestrated by **one Reactive contract on Lasna**.
No keeper bot. An AI answers only when the Reactive contract asks, and the vault re-checks every answer.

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
| `test/` | 103 unit/fuzz tests plus an invariant suite: vault accounting/plans, reactive scheduling/acks/backoff, Aave adapter |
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
configured floor (70% by default; **60%** on the Unichain vault and the RSC, 70% on Base), under 15 min old, never
used, target matches, only whitelisted pools, max 50% of TVL per call, cooldown.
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
forge test -vv            # 104 tests, includes the idle and max-plan cron tick gas checks and the invariants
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

## Run it from a fresh clone

No wallet keys or secrets are needed, and nothing below writes to a chain.

```bash
git clone --recurse-submodules <repository-url> && cd ronin
forge --version                  # must exist; if not, see the first item under Common failures
forge build
forge test                       # 104 tests, includes the invariant suite
npm install --prefix ai-service
npm run verify                   # read-only PASS/FAIL against the live deployment
```

`npm run verify` prints six checks. Each one reads live chain state, so it can fail for reasons that are not
bugs in your checkout:

| Check | What it reads | PASS means |
|---|---|---|
| RSC reserves / debt | the Lasna system contract for the Reactive contract | debt is 0 and reserves are above 0 |
| Subscriptions | MCP `get_rc_health` | `HEALTHY` and every subscription active (39/39 on 2026-11-28) |
| Last AI loop | the newest `LoopClosed` since deployment | an AI-gated loop was found; it prints its verdict, seconds and age |
| Last AI verdict | the newest `VerdictPosted` on either registry | a verdict was found; it prints chain, id and action |
| Last payout | the newest `PlanExecuted` on either vault | a standing-order payout was found |
| RSC feed / cron / pending | `feedOn`, `cronOn`, `activePlans`, `pendingActions` | cron is not off while plans or actions are pending |

The UI is a Vite app with Vercel functions in `ui/api`:

```bash
cd ui && npm install && npm run dev     # http://localhost:5173, UI only
```

`vite` does not serve `/api/*` (it returns the file's source), so the panels that call it stay empty locally. Use
`vercel dev` from `ui/` after installing the Vercel CLI, or <https://ronin-live.vercel.app>, which serves those
routes and reads the same live contracts.

**Common failures**

- **`forge: command not found`.** Install Foundry: `curl -L https://foundry.paradigm.xyz | bash`, then `foundryup`.
- **`lib/...` is empty and the build cannot find imports.** The submodules were not cloned. Run
  `git submodule update --init --recursive` in the repo root.
- **RPC rate limits or `range too large`.** `verify.js` shrinks its block ranges and retries; if a public endpoint
  still fails, set `BASE_SEPOLIA_RPC`, `UNICHAIN_SEPOLIA_RPC` and `LASNA_RPC` to your own URLs. No key is read.
- **Verify output ages.** "Last AI loop ... N h ago" is computed when you run it, so N grows between runs;
  that is not a failure. A red reserves check means the contract's reserve really is empty, not that time passed.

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
