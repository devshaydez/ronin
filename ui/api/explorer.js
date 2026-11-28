/**
 * Blockscout proxy for the two chains the UI reads logs and transactions from.
 *
 * GET /api/explorer?chain=base&module=logs&action=getLogs&address=0x..&fromBlock=1&toBlock=latest
 *
 * Host and module/action allowlists only, normalised cache key, endpoint retry, and a
 * 200 answer every time: live JSON, or the last good JSON with x-ronin-stale: 1.
 */
import {
  CHAINS,
  EXPLORER_ROUTES,
  TransportError,
  canonical,
  coalesce,
  freshHeaders,
  isAddress,
  isBlockTag,
  isHash,
  isRateLimited,
  readJson,
  recall,
  remember,
  send,
  staleHeaders,
  tryUpstreams,
} from './_shared.js';

/** Only the parameters Blockscout needs for the two reads the UI makes. */
function pick(query) {
  const module = String(query.module ?? '');
  const action = String(query.action ?? '');
  if (!EXPLORER_ROUTES.has(`${module}:${action}`)) return undefined;

  if (module === 'logs') {
    const address = String(query.address ?? '');
    const fromBlock = String(query.fromBlock ?? '');
    const toBlock = String(query.toBlock ?? 'latest');
    // Blockscout takes decimal heights; the RPC side takes hex. Both are accepted here.
    const height = (value) => isBlockTag(value) || /^\d{1,12}$/.test(value);
    if (!isAddress(address) || !height(fromBlock) || !height(toBlock)) return undefined;
    return { module, action, address, fromBlock, toBlock };
  }

  const txhash = String(query.txhash ?? '');
  if (!isHash(txhash)) return undefined;
  return { module, action, txhash };
}

function failure(res, message) {
  send(
    res,
    { status: '0', message: `ronin-proxy: ${message}`, result: null },
    { 'cache-control': 'no-store', 'x-ronin-proxy': 'unavailable' },
  );
}

export default async function handler(req, res) {
  const query = req.query ?? {};
  const chainKey = String(query.chain ?? '').toLowerCase();
  const chain = CHAINS[chainKey];
  if (!chain?.explorer) return failure(res, 'unknown chain');

  const params = pick(query);
  if (!params) return failure(res, 'unsupported explorer query');

  const { module, action, ...extra } = params;
  const search = new URLSearchParams({ module, action, ...extra });
  const url = `${chain.explorer}/api?${search.toString()}`;
  const key = `${chainKey}|explorer|${canonical(params)}`;

  const remembered = recall(key);
  if (remembered.fresh !== undefined) return send(res, remembered.fresh, freshHeaders());

  try {
    const json = await coalesce(key, () =>
      tryUpstreams([chain.explorer], async (_host, signal) => {
        const response = await fetch(url, { headers: { accept: 'application/json' }, signal });
        const { json: payload, status } = await readJson(response, signal);
        const text = JSON.stringify(payload).slice(0, 600);
        if (isRateLimited(status, text)) throw new TransportError(`explorer rate limited (HTTP ${status})`, true);
        if (status >= 500) throw new TransportError(`explorer HTTP ${status}`, true);
        if (status >= 400) throw new TransportError(`explorer HTTP ${status}`, false);
        if (!payload || typeof payload !== 'object') throw new TransportError('explorer returned junk', false);
        if (
          payload.status === '0' &&
          /rate limit|too many requests|exceeded|capacity|try again/i.test(String(payload.result ?? payload.message ?? ''))
        ) {
          throw new TransportError('explorer asked us to slow down', true);
        }
        return payload;
      }),
    );

    remember(key, json);
    return send(res, json, freshHeaders());
  } catch {
    const cached = recall(key).stale;
    if (cached !== undefined) return send(res, cached, staleHeaders());
    return failure(res, 'upstream unavailable');
  }
}
