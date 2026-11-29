# Known issues

Open limitations of the live 2026-11-22 build and its tooling. The five headline limits are summarised in
[README § Honest limits](../README.md#honest-limits); the admin-key and mock-pool details are in
[`SECURITY.md`](../SECURITY.md#trust-assumptions-you-should-know-about). Everything from the README's former
"Known issues" section is here, with the entries that only repeated Honest limits removed.

## `Rebalanced` does not record the from-pool

The event carries the destination pool, moved amount and deployed amount only, so the source of a move is inferred
from the preceding request and rate event, not read from the receipt.

## Callback results are not posted back to Lasna

A callback that reverts is invisible on the Reactive side; the RSC only sees that no ack arrived and retries
(max 3 attempts, then `ActionStuck`). That is why the first, failed callback of verdict 44 has no destination tx
hash, and why the 683 s loop is reported as recovery. It also means a destination that reverts for a deterministic
reason still costs retry attempts.

More generally, a Reactive callback is fire-and-forget: the RSC gets no return value and no failure event, only
whether the destination later emits the ack event it subscribed to. That is why the design uses acks plus bounded
retries instead of inspecting callback results.

## `npm run verify` prints time-since figures that age

"Last AI loop … 3 h ago", "Last payout … 2 days ago" are computed when you run it; they are a snapshot of that
moment, not a live-updating dashboard.

## Reserves are an operator top-up, not an endowment

`npm run verify` reports live state, and it has been red before. On 2026-11-28 the RSC owed **0.0287732 lREACT**
and Omni marked it `IN_DEBT_BLOCKED`; a 1.03 lREACT `depositTo` cleared the debt and funded 1.0 lREACT of reserves
(0.94 left after the contract wound its cron down), the one open plan was cancelled, and all six checks then passed.
The contract will go red again if the reserve runs dry.

## The UI's history snapshot is a fixed point

`ui/src/data/events-snapshot.json` is built at build time with a `generatedAt` time and a head block per chain; the
app scans only the tail after it. Rows without a stored timestamp get their time estimated from block distance, so
old entries can be a few seconds off.

## History is bounded by public RPC limits

When a scan cannot reach the deployment block it shows a partial history note instead of pretending the list is
complete.

## Cost-basis history

The 2026-11-20 build reduced cost basis in proportion to shares burned, which removed the same fraction of
unrealised gain: `yieldAvailable` read 40 USDC and then still 37 USDC after 25 USDC of `YIELD_ONLY` payouts while the
pot shrank, `PlanExecuted` reported `fromPrincipal = 0` for every payout, and a `YIELD_ONLY` plan could spend
principal without hitting the skip path. It is fixed in commit `7fe5da3` (measure yield first, reduce basis only by
the principal part) and in both live 2026-11-22 vaults, whose verified source contains the principal-only
reduction. The Phase B2 run used only `YIELD_THEN_PRINCIPAL` with no accrued yield, so its evidence is unaffected and
no redeploy is needed. The technical account and its tests are in
[`SECURITY.md`](../SECURITY.md#known-limitation-cost-basis-and-reported-yield); the run that exposed it is in
[`CHALLENGES.md`](CHALLENGES.md).

## Invariant coverage is the vault only

The handler covers deposits, withdrawals, transfers, accrual, breaker exits and verdict-gated rebalances. Plans, the
registry and the RSC scheduling loop are covered by unit and fuzz tests, not by the invariant suite.
