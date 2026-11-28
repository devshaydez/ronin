/**
 * One refresh cadence for chain-wide reads. They go through the cached proxy, so a slower
 * poll costs nothing and keeps both the browser and the public upstreams quiet.
 * TanStack Query pauses intervals while the tab is hidden, so a background tab stops asking.
 */
export const REFRESH_MS = 120_000;

/** The connected wallet's own position: only read when a wallet is connected, so keep it warm. */
export const WALLET_REFRESH_MS = 30_000;
