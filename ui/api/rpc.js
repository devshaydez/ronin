/**
 * Read-only JSON-RPC proxy for Base Sepolia, Unichain Sepolia and Reactive Lasna.
 *
 * GET  /api/rpc?chain=base&method=eth_call&params=<json>
 * POST /api/rpc?chain=base        [{ jsonrpc, id, method, params }]
 *
 * Only the methods in RPC_METHODS reach an upstream, the request key is normalised so
 * identical reads share one cache entry, endpoints rotate with a cooldown, and the
 * browser always gets 200 — live data, or the last good answer marked x-ronin-stale.
 */
import {
  CHAINS,
  RPC_METHODS,
  TransportError,
  body,
  canonical,
  coalesce,
  freshHeaders,
  isAddress,
  isBlockTag,
  isHash,
  isHex,
  isRateLimited,
  readJson,
  recall,
  remember,
  send,
  staleHeaders,
  tryUpstreams,
} from './_shared.js';

/** Reject anything that is not a plain read this UI actually makes. */
function validParams(method, params) {
  if (!Array.isArray(params) || params.length > 4) return false;
  switch (method) {
    case 'eth_chainId':
    case 'eth_blockNumber':
      return params.length === 0;
    case 'eth_call': {
      const call = params[0];
      if (!call || typeof call !== 'object') return false;
      if (!isAddress(call.to) || call.to.toLowerCase() === '0x0000000000000000000000000000000000000000') return false;
      if (call.from !== undefined && !isAddress(call.from)) return false;
      if (call.data !== undefined && !isHex(call.data)) return false;
      // Multicall batches are bigger than one selector: cap generously, refuse garbage.
      if (call.data !== undefined && call.data.length > 65_536) return false;
      if (params[1] !== undefined && !isBlockTag(params[1])) return false;
      return true;
    }
    case 'eth_getLogs': {
      const filter = params[0];
      if (!filter || typeof filter !== 'object') return false;
      const addresses = Array.isArray(filter.address) ? filter.address : [filter.address];
      if (addresses.length === 0 || addresses.length > 8 || !addresses.every(isAddress)) return false;
      if (!isBlockTag(filter.fromBlock) || !isBlockTag(filter.toBlock)) return false;
      if (filter.topics !== undefined) {
        if (!Array.isArray(filter.topics) || filter.topics.length > 4) return false;
        const okTopic = (topic) => topic === null || isHash(topic) || (Array.isArray(topic) && topic.every((t) => isHash(t)));
        if (!filter.topics.every(okTopic)) return false;
      }
      return true;
    }
    case 'eth_getBlockByNumber':
      return isBlockTag(params[0]) && (params[1] === undefined || typeof params[1] === 'boolean');
    case 'eth_getBalance':
      return isAddress(params[0]) && (params[1] === undefined || isBlockTag(params[1]));
    case 'eth_getTransactionReceipt':
      return isHash(params[0]);
    default:
      return false;
  }
}

function jsonRpcError(res, message, code = -32601) {
  send(
    res,
    { jsonrpc: '2.0', id: 1, error: { code, message } },
    { 'cache-control': 'no-store', 'x-ronin-proxy': 'refused' },
  );
}

export default async function handler(req, res) {
  const query = req.query ?? {};
  const chainKey = String(query.chain ?? '').toLowerCase();
  const chain = CHAINS[chainKey];

  const payload = req.method === 'POST' ? body(req) : undefined;
  const rawParams = payload?.params ?? (typeof query.params === 'string' ? safeJson(query.params) : undefined);
  const method = String(payload?.method ?? query.method ?? '');
  const params = rawParams ?? [];

  if (!chain || chain.rpc.length === 0) return jsonRpcError(res, 'unknown chain', -32602);
  if (!RPC_METHODS.has(method)) return jsonRpcError(res, `method ${method || '(none)'} is not allowed`, -32601);
  if (!validParams(method, params)) return jsonRpcError(res, 'invalid params', -32602);

  const key = `${chainKey}|${method}|${canonical(params)}`;
  const remembered = recall(key);
  if (remembered.fresh !== undefined) {
    return send(res, { jsonrpc: '2.0', id: payload?.id ?? 1, result: remembered.fresh }, freshHeaders());
  }

  try {
    const result = await coalesce(key, () =>
      tryUpstreams(chain.rpc, async (url, signal) => {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal,
        });
        const { json, status } = await readJson(response, signal);
        if (isRateLimited(status, JSON.stringify(json).slice(0, 500))) {
          throw new TransportError(`upstream rate limited (HTTP ${status})`, true);
        }
        if (status >= 400) throw new TransportError(`upstream HTTP ${status}`, status >= 500);
        if (json?.error) {
          const message = String(json.error.message ?? 'upstream error');
          const code = Number(json.error.code ?? 0);
          if (/rate limit|too many requests|exceeded|capacity/i.test(message) || code === -32005 || code === 429) {
            throw new TransportError(message, true);
          }
          throw Object.assign(new TransportError(message, false), { rpcError: json.error });
        }
        if (json?.result === undefined) throw new TransportError('upstream returned no result', false);
        return json.result;
      }),
    );

    remember(key, result);
    return send(res, { jsonrpc: '2.0', id: payload?.id ?? 1, result }, freshHeaders());
  } catch (error) {
    // A contract-level error is a real answer: pass it through so the UI can show it.
    if (error?.rpcError) {
      return send(
        res,
        { jsonrpc: '2.0', id: payload?.id ?? 1, error: error.rpcError },
        { 'cache-control': 'no-store', 'x-ronin-proxy': 'upstream-error' },
      );
    }

    const cached = recall(key).stale;
    if (cached !== undefined) {
      return send(res, { jsonrpc: '2.0', id: payload?.id ?? 1, result: cached }, staleHeaders());
    }

    // No cached answer yet: still 200, with a JSON-RPC error the client can degrade on.
    return send(
      res,
      {
        jsonrpc: '2.0',
        id: payload?.id ?? 1,
        error: { code: -32000, message: `ronin-proxy: upstream unavailable (${method})` },
      },
      { 'cache-control': 'no-store', 'x-ronin-proxy': 'unavailable' },
    );
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
