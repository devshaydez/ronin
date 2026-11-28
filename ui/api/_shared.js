/**
 * Shared plumbing for the read-only proxy functions in this folder.
 *
 * Nothing secret lives here: the upstreams are the same public testnet hosts the
 * browser used to call, and the only credential is "not being a browser burst".
 */

export const CHAINS = {
  base: {
    rpc: ['https://base-sepolia-rpc.publicnode.com', 'https://sepolia.base.org'],
    explorer: 'https://base-sepolia.blockscout.com',
  },
  unichain: {
    rpc: ['https://sepolia.unichain.org', 'https://1301.rpc.thirdweb.com', 'https://unichain-sepolia-rpc.publicnode.com'],
    explorer: 'https://unichain-sepolia.blockscout.com',
  },
  lasna: {
    rpc: ['https://lasna-rpc.rnk.dev/'],
    explorer: null,
  },
};

/** Read-only methods the UI needs. Anything else is refused before it leaves Vercel. */
export const RPC_METHODS = new Set([
  'eth_call',
  'eth_getLogs',
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_getBalance',
  'eth_chainId',
  'eth_getTransactionReceipt',
]);

/** Blockscout modules the UI may ask for. */
export const EXPLORER_ROUTES = new Set(['logs:getLogs', 'transaction:gettxinfo', 'transaction:gettxreceiptstatus']);

/** Survives warm-lambda reloads, so one instance coalesces and caches across invocations. */
const STORE_KEY = Symbol.for('ronin.proxy.v1');
const store = (globalThis[STORE_KEY] ||= {
  cache: new Map(), // key -> { value, at }
  lastGood: new Map(), // key -> { value, at }
  cooling: new Map(), // upstream url -> timestamp
  inflight: new Map(), // key -> Promise
  rotation: new Map(), // chain -> index
});

const FRESH_MS = 45_000;
const LAST_GOOD_MS = 60 * 60_000;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Stable stringify: identical calls must produce identical keys whatever the key order. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function send(res, body, headers = {}) {
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('access-control-allow-origin', '*');
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  res.end(JSON.stringify(body));
}

export function freshHeaders(cacheable = true, extra = {}) {
  return {
    'cache-control': cacheable
      ? 'public, max-age=0, s-maxage=45, stale-while-revalidate=300'
      : 'no-store',
    'x-ronin-proxy': 'live',
    ...extra,
  };
}

export function staleHeaders(extra = {}) {
  return {
    'cache-control': 'public, max-age=0, s-maxage=5, stale-while-revalidate=30',
    'x-ronin-stale': '1',
    'x-ronin-proxy': 'stale',
    ...extra,
  };
}

export function remember(key, value) {
  const at = Date.now();
  store.cache.set(key, { value, at });
  store.lastGood.set(key, { value, at });
}

/** Newest cached answer for this key, fresh or stale, if it is still believable. */
export function recall(key) {
  const cached = store.cache.get(key);
  if (!cached) return { fresh: undefined, stale: store.lastGood.get(key)?.value };
  const fresh = Date.now() - cached.at < FRESH_MS ? cached.value : undefined;
  return { fresh, stale: store.lastGood.get(key)?.value ?? cached.value };
}

export function isFresh(key) {
  const cached = store.cache.get(key);
  return !!cached && Date.now() - cached.at < FRESH_MS;
}

/** Run one job per key, so concurrent browsers share a single upstream call. */
export function coalesce(key, job) {
  const running = store.inflight.get(key);
  if (running) return running;
  const promise = job().finally(() => store.inflight.delete(key));
  store.inflight.set(key, promise);
  return promise;
}

function cooldownFor(url, ms) {
  store.cooling.set(url, Date.now() + ms);
}

function cooling(url) {
  return (store.cooling.get(url) ?? 0) > Date.now();
}

export function rotate(urls) {
  if (urls.length <= 1) return urls;
  const key = urls.join('|');
  const index = (store.rotation.get(key) ?? 0) % urls.length;
  store.rotation.set(key, index + 1);
  return [...urls.slice(index), ...urls.slice(0, index)];
}

/** A response that is worth retrying on another upstream (429, 5xx, network). */
export class TransportError extends Error {
  constructor(message, retryable = true) {
    super(message);
    this.retryable = retryable;
  }
}

/**
 * Try every upstream in rotation, with a short backoff and a per-endpoint cooldown.
 * `fn` resolves with the parsed body or throws TransportError / RpcError.
 */
export async function tryUpstreams(urls, fn, { attempts = 2, timeoutMs = 9_000 } = {}) {
  let lastError;
  for (const url of rotate(urls.filter((candidate) => !cooling(candidate)))) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const value = await fn(url, controller.signal);
        store.cooling.delete(url);
        return value;
      } catch (error) {
        lastError = error;
        const retryable = !(error instanceof TransportError) || error.retryable;
        if (!retryable) throw error;
        if (attempt + 1 < attempts) await sleep(200 * (attempt + 1) + Math.floor(Math.random() * 150));
      } finally {
        clearTimeout(timer);
      }
    }
    cooldownFor(url, 15_000 + Math.floor(Math.random() * 20_000));
  }
  // Everything is cooling down: wait out the shortest cooldown once, then give up.
  const soonest = Math.min(...urls.map((url) => store.cooling.get(url) ?? 0));
  const wait = soonest - Date.now();
  if (urls.length > 0 && wait > 0 && wait <= 3_000) {
    await sleep(wait + 50);
    for (const url of rotate(urls)) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          return await fn(url, controller.signal);
        } finally {
          clearTimeout(timer);
        }
      } catch (error) {
        lastError = error;
      }
    }
  }
  throw lastError ?? new TransportError('every upstream is cooling down');
}

export async function readJson(res, signal) {
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new TransportError(`upstream returned non-JSON (HTTP ${res.status})`, res.status === 429 || res.status >= 500);
  }
  return { json, status: res.status };
}

export function isRateLimited(status, text) {
  return status === 429 || status === 502 || status === 503 || status === 504 || /rate limit|too many requests|exceeded its request|request rate/i.test(text);
}

export function body(req) {
  // @vercel/node parses JSON bodies; local `node api/*.js` runs may not.
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export const isHex = (value) => typeof value === 'string' && /^0x[0-9a-fA-F]*$/.test(value);
export const isAddress = (value) => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
export const isHash = (value) => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
export const isBlockTag = (value) =>
  typeof value === 'string' &&
  (['latest', 'earliest', 'pending', 'safe', 'finalized'].includes(value) || (isHex(value) && value.length <= 18));
