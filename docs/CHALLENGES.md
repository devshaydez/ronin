# Challenges I ran into

The full text of every debugging entry. The README keeps the four that changed the design most
([README § Challenges I ran into](../README.md#challenges-i-ran-into)); everything is here, including the
retry, frozen-target and callback entries that the README only summarises.

## 2026-11-20 — request spam

*Symptom:* every repeated `RateUpdated` produced another `DecisionRequested`, so the AI was asked the same question
while the rates sat still. *Cause:* `react()` requested on every gap or spike with no memory of what it had already
asked. *Fix:* a per-`(chain, pool)` `RequestGate` plus a per-chain rolling-hour budget (commit `6d1853a`); a changed
rate, an `IGNORE`, a `VerdictSkipped` or a vault `RebalanceSkipped` re-arms the gate. Tests:
`test_repeatedIdenticalEventsProduceOneRequest`, `test_backoffExpiryProducesANewRequest`,
`test_hourlyCapStopsRequestsPerChain`.

## 2026-11-20 — a 746,897-gas cron tick

*Symptom:* a tick with five due plans cost **746,897 gas**, about 83% of the 900,000-gas cap on a Reactive
transaction, and the budget drained in minutes. *Cause:* cron ran every tick and a tick could execute every due plan.
*Fix:* cron is subscribed only while work exists, with at most **3 plans + 2 retries** per tick and a round-robin
cursor (commit `cf7ec99`). An idle tick now measures 74–79k gas and `estimatedBurnPerHour()` returns 0 when nothing
is pending.

## 2026-11-22 — the cost-basis defect

*Symptom:* `yieldAvailable` read 40 USDC, then still 37 USDC after 25 USDC of `YIELD_ONLY` payouts, while the pot
shrank — the plan was spending principal without hitting the skip path. *Cause:* `_withdraw` reduced `costBasis` in
proportion to shares burned, which also removed the same fraction of unrealised gain. *Fix:* commit `7fe5da3`
measures yield first and reduces basis only by the principal part. Both live 2026-11-22 vaults contain the fix;
`test_sixYieldOnlyPayoutsLeavePrincipalUntouched` locks it in.

## 2026-11-22 — a deterministic retry revert

*Symptom:* the RSC sent a low-confidence `ACT` to the vault, the vault reverted `low confidence`, and the retry
machinery spent attempts on a verdict that could never land. *Cause:* the confidence floor was only enforced by the
vault. *Fix:* commit `11c77fc` makes the RSC check `minConfidenceBps` first and emit `VerdictBelowThreshold` instead
of calling the vault; a low-confidence `PAUSE` is still delivered, because stopping is the safe direction.

## 2026-11-23 — the retry that took 683 s

*Symptom:* verdict 44's first callback reverted and there is no failed destination transaction to link;
`LoopClosed` reports 683 s. *Cause:* verdict 40 had paused the Unichain vault, and Lasna does not post callback
results back. *Fix:* an admin `unpause()`, then the RSC's retry landed on attempt 2 of 3 and emitted `Rebalanced`. It
is labelled recovery everywhere, not folded into the latency medians.

*Why there is no result to read:* a Reactive callback is fire-and-forget. The RSC gets no return value and no
failure event; it only sees whether the destination later emits the ack event it subscribed to. That is why the
design uses acks plus bounded retries instead of inspecting callback results, and why a destination that reverts
deterministically still costs attempts.

## 2026-11-23 — a frozen target

*Symptom:* every retry for verdict 39 reverted `bad target`. *Cause:* the step-2 breaker's `emergencyExit` had frozen
pool U, and `rebalance` refuses a frozen target. *Fix:* unfreeze it (tx `0xff8d3293…`), obtain a fresh verdict (44)
rather than reuse 39, and let the retry land.

## 2026-11-28 — reserves hit zero and the contract went debt-blocked

*Symptom:* `npm run verify` reported two FAILs: 0 reserves, **0.0287732 lREACT** debt, Omni marking the RSC
`IN_DEBT_BLOCKED`, which stops execution. *Cause:* a test standing order was left active, so `Cron100` stayed
subscribed and kept paying for ticks until the reserve was empty. *Fix:* cancel the plan, `depositTo` 1.0287732
lREACT (tx `0x10e6f08b…0dca7`, receipt status 1), debt 0, 1.0 lREACT reserves; the contract then dropped cron itself
and left 0.94 lREACT with `estimatedBurnPerHour() = 0`. Reserves are an operator top-up, not an endowment — it will
go red again if they run out.

## Callback failures are invisible by design

Kept here rather than in its own README section: a Reactive callback is fire-and-forget, so a destination revert
produces no result to read. The RSC only sees a missing ack, retries at most 3 times, then emits `ActionStuck`. The
full consequence for the UI and for `verify` is in [`KNOWN_ISSUES.md`](KNOWN_ISSUES.md#callback-results-are-not-posted-back-to-lasna).
