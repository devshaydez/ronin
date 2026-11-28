#!/usr/bin/env node
/**
 * Builds ui/src/data/events-snapshot.json: every event the UI reads, from the
 * deployment block up to a fixed head block per chain.
 *
 * Run it by hand after a deployment or a demo run, then commit the JSON:
 *
 *   cd ui && node scripts/snapshot-events.mjs
 *
 * The UI loads the file instantly and scans only from each source's head block to
 * the live head, which is what keeps a cold load fast on rate-limited public RPCs.
 *
 * The output is public chain data only: addresses, topics, data, block numbers and
 * timestamps that anyone can re-fetch. No keys, no env values.
 *
 * Pacing matters: the endpoints are free public nodes. One request per chain at a
 * time, a short pause between windows, adaptive chunk sizes, and backoff on 429.
 */

import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const CHAINS = {
  base: {
    id: 84532,
    blockSeconds: 2,
    range: 50_000,
    endpoints: ['https://base-sepolia-rpc.publicnode.com', 'https://sepolia.base.org'],
  },
  unichain: {
    id: 1301,
    blockSeconds: 1,
    // Unichain's nodes cap a log range at 1,000 blocks; publicnode also prunes old history.
    range: 1_000,
    endpoints: ['https://sepolia.unichain.org', 'https://1301.rpc.thirdweb.com'],
  },
  lasna: {
    id: 5318007,
    blockSeconds: 1,
    range: 25_000,
    endpoints: ['https://lasna-rpc.rnk.dev/'],
  },
};

/** Mirrors ui/src/lib/sources.ts. Addresses are public and listed in DEPLOYMENTS.md. */
const SOURCES = [
  { key: 'base-vault', chain: 'base', address: '0xCD50707FED3Ef829b0965D6DDCF0Dab56e5cce66', fromBlock: 62_173_780 },
  { key: 'base-registry', chain: 'base', address: '0x1Ba4da5288751378c1813a256885c7e376592D34', fromBlock: 62_173_780 },
  { key: 'base-requester', chain: 'base', address: '0xd3f0BD4a232AD8061DD119564AF64D8b6f340eBb', fromBlock: 62_173_780 },
  { key: 'uni-vault', chain: 'unichain', address: '0xce75a97917c8fd52eA30684F0988FAe4485D64cD', fromBlock: 68_504_320 },
  { key: 'uni-registry', chain: 'unichain', address: '0xA97D4F33F029928B8c0B54Ee47129Aa39F51007f', fromBlock: 68_504_320 },
  { key: 'uni-requester', chain: 'unichain', address: '0xFcC603B48675Ae138890BF4A155A13A378DAA5B5', fromBlock: 68_504_320 },
  { key: 'rsc', chain: 'lasna', address: '0x69107baF143C38722744a09e3f27c3c076469d5f', fromBlock: 8_979_790 },
];

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/data/events-snapshot.json');
const PACE_MS = 350;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const isRangeError = (message) => /range|maximum|more than|size exceeded|block limit/i.test(message);

let requestCount = 0;

async function rpc(endpoint, method, params) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let status = 0;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal,
      });
      status = res.status;
      const text = await res.text();
      requestCount += 1;
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`${method}: HTTP ${res.status}`);
      }
      if (!json.error) return json.result;
      const message = String(json.error.message ?? `RPC error ${json.error.code}`);
      const retryable = status === 429 || /rate|too many|limit|busy|capacity|timeout/i.test(message);
      if (!retryable || attempt === 4) throw new Error(message);
      await sleep(1_200 * 2 ** attempt);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt === 4 || isRangeError(message)) throw error;
      await sleep(1_200 * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${method}: gave up`);
}

/** Try each endpoint in turn so one throttled host cannot stall the whole run. */
async function withEndpoints(chain, job) {
  let lastError;
  for (const endpoint of CHAINS[chain].endpoints) {
    try {
      const value = await job(endpoint);
      await sleep(PACE_MS);
      return value;
    } catch (error) {
      lastError = error;
      console.warn(`  ! ${new URL(endpoint).host}: ${error instanceof Error ? error.message : error}`);
    }
  }
  throw lastError ?? new Error(`no endpoint answered for ${chain}`);
}

async function head(chain) {
  const value = await withEndpoints(chain, (endpoint) => rpc(endpoint, 'eth_blockNumber', []));
  return Number(BigInt(value));
}

async function blockTime(chain, blockNumber, cache) {
  if (cache.has(blockNumber)) return cache.get(blockNumber);
  try {
    const block = await withEndpoints(chain, (endpoint) => rpc(endpoint, 'eth_getBlockByNumber', [hex(blockNumber), false]));
    const ts = block?.timestamp ? Number(BigInt(block.timestamp)) * 1000 : null;
    cache.set(blockNumber, ts);
    return ts;
  } catch {
    cache.set(blockNumber, null);
    return null;
  }
}

/**
 * One filter per chain covering every address we care about: the nodes charge per
 * request, so scanning the three contracts of a chain together costs a third of the
 * calls. The range shrinks by half whenever a node reports it is too wide.
 */
async function scanChain(chain, fromBlock, addresses, toBlock) {
  const seen = new Map();
  let from = fromBlock;
  let range = CHAINS[chain].range;

  while (from <= toBlock) {
    const to = Math.min(from + range - 1, toBlock);
    let rows;
    try {
      rows = await withEndpoints(chain, (endpoint) =>
        rpc(endpoint, 'eth_getLogs', [{ address: addresses, fromBlock: hex(from), toBlock: hex(to) }]),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isRangeError(message) && range > 100) {
        range = Math.max(100, Math.floor(range / 2));
        console.log(`  ${chain}: shrinking range to ${range} blocks`);
        continue;
      }
      throw new Error(`${chain} window ${from}-${to} failed: ${message}`);
    }
    for (const row of rows ?? []) {
      const logIndex = Number(row.logIndex);
      seen.set(`${row.transactionHash}-${logIndex}`, {
        address: row.address,
        topics: row.topics,
        data: row.data,
        blockNumber: Number(BigInt(row.blockNumber)),
        transactionHash: row.transactionHash,
        logIndex,
      });
    }
    if ((to - fromBlock) % (range * 10) < range) {
      process.stdout.write(`\r  ${chain}: at block ${to} of ${toBlock} (${seen.size} logs)`);
    }
    from = to + 1;
  }
  process.stdout.write(`\r  ${chain}: scanned ${fromBlock}-${toBlock} (${seen.size} logs)\n`);
  return [...seen.values()];
}

const main = async () => {
  const started = Date.now();
  const generatedAt = new Date().toISOString();

  console.log(`Snapshot at ${generatedAt}`);
  const heads = {};
  for (const name of Object.keys(CHAINS)) {
    heads[name] = await head(name);
    console.log(`  head ${name} (${CHAINS[name].id}) = ${heads[name]}`);
  }

  const chains = Object.keys(CHAINS).filter((name) => SOURCES.some((s) => s.chain === name));
  const byChain = {};
  const stampCaches = Object.fromEntries(chains.map((name) => [name, new Map()]));

  for (const name of chains) {
    const sources = SOURCES.filter((s) => s.chain === name);
    const addresses = [...new Set(sources.map((s) => s.address.toLowerCase()))];
    const fromBlock = Math.min(...sources.map((s) => s.fromBlock));
    const logs = await scanChain(name, fromBlock, addresses, heads[name]);
    for (const log of logs) log.ts = await blockTime(name, log.blockNumber, stampCaches[name]);
    byChain[name] = logs;
  }

  const sources = {};
  for (const source of SOURCES) {
    const logs = byChain[source.chain]
      .filter((log) => log.address.toLowerCase() === source.address.toLowerCase())
      .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    sources[source.key] = {
      chainId: CHAINS[source.chain].id,
      address: source.address,
      fromBlock: source.fromBlock,
      headBlock: heads[source.chain],
      logs,
    };
  }

  const snapshot = {
    generatedAt,
    note: 'Public chain data, re-fetchable by anyone. Produced by ui/scripts/snapshot-events.mjs.',
    chains: Object.fromEntries(
      Object.entries(CHAINS)
        .filter(([name]) => heads[name] !== undefined)
        .map(([name, chain]) => [chain.id, { name, headBlock: heads[name], blockSeconds: chain.blockSeconds }]),
    ),
    sources,
  };

  await writeFile(OUT, `${JSON.stringify(snapshot, null, 1)}\n`);
  const total = Object.values(sources).reduce((sum, s) => sum + s.logs.length, 0);
  console.log(
    `\nwrote ${path.relative(process.cwd(), OUT)}: ${total} logs, ${requestCount} requests, ${((Date.now() - started) / 1000).toFixed(0)}s`,
  );
};

main().catch((error) => {
  console.error(`\nfailed: ${error.message}`);
  process.exitCode = 1;
});
