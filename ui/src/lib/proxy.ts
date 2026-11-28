import { custom, type Transport } from 'viem';

/**
 * Every read in the UI goes through the Vercel read proxy in ui/api: upstream nodes and
 * Blockscout are rate-limited, so one server-side cache with rotation and retries replaces
 * a hundred browser calls. Writes never come here — they use the wallet's own provider.
 */
const RAW_BASE = (import.meta.env.VITE_PROXY_URL as string | undefined) || '/api';
export const API_BASE = RAW_BASE.replace(/\/+$/, '');

export type ChainKey = 'base' | 'unichain' | 'lasna';

const CHAIN_KEYS: Record<number, ChainKey> = { 84532: 'base', 1301: 'unichain', 5318007: 'lasna' };
export const chainKey = (chainId: number): ChainKey => CHAIN_KEYS[chainId] ?? 'lasna';

/** Stable stringify, so an identical read always maps to the same cached proxy entry. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Second layer of defence: if the proxy itself stops answering, pause every read for a
 * minute instead of firing the same failing request from each widget.
 */
const BREAKER = { failures: 0, openUntil: 0 };
const BREAKER_LIMIT = 3;
const BREAKER_COOLDOWN = 60_000;

export const breakerOpen = () => Date.now() < BREAKER.openUntil;

function noteFailure() {
  BREAKER.failures += 1;
  if (BREAKER.failures >= BREAKER_LIMIT) {
    BREAKER.openUntil = Date.now() + BREAKER_COOLDOWN;
    BREAKER.failures = 0;
  }
}

function noteSuccess() {
  BREAKER.failures = 0;
}

async function asked(url: string): Promise<Response> {
  if (breakerOpen()) throw new Error('Read proxy paused after repeated failures.');
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch {
    noteFailure();
    throw new Error('Read proxy unreachable.');
  }
  if (!response.ok) {
    noteFailure();
    throw new Error(`Read proxy HTTP ${response.status}.`);
  }
  return response;
}

/** One normalised read through /api/rpc. Throws a plain Error on failure; never 429. */
export async function readProxy(chain: ChainKey, method: string, params: unknown[] = []): Promise<unknown> {
  const url = `${API_BASE}/rpc?chain=${chain}&method=${encodeURIComponent(method)}&params=${encodeURIComponent(canonical(params))}`;
  const response = await asked(url);
  let json: { result?: unknown; error?: { code?: number; message?: string } };
  try {
    json = (await response.json()) as typeof json;
  } catch {
    noteFailure();
    throw new Error('Read proxy returned a non-JSON answer.');
  }
  if (json.error) {
    // -32000 is our own "no upstream answered"; anything else is the chain's real reply.
    if (json.error.code === -32000) noteFailure();
    else noteSuccess();
    throw new Error(json.error.message ?? `${method} failed.`);
  }
  noteSuccess();
  return json.result;
}

/** viem transport for wagmi's read hooks (contract calls, balances, block numbers). */
export const proxyTransport = (chain: ChainKey): Transport =>
  custom({
    async request({ method, params }) {
      return readProxy(chain, method, (params ?? []) as unknown[]);
    },
  });

/** Blockscout log/tx read through /api/explorer. */
export function explorerQuery(chain: 'base' | 'unichain', params: Record<string, string>): string {
  const search = new URLSearchParams({ chain, ...params });
  return `${API_BASE}/explorer?${search.toString()}`;
}
