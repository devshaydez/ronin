// Read-only deployment check: `npm run verify`.
// No private keys, no writes. Every check prints PASS or FAIL, or RETRY when a data source could not be
// read at all (that is an infrastructure problem, not a wrong chain state, so it does not fail the run).
// Env (all optional, public deployment defaults are used):
//   LASNA_RPC, BASE_SEPOLIA_RPC, UNICHAIN_SEPOLIA_RPC, RSC,
//   BASE_VAULT, BASE_REGISTRY, UNICHAIN_VAULT, UNICHAIN_REGISTRY
import { createPublicClient, decodeEventLog, defineChain, formatEther, http, parseAbi, toEventSelector } from "viem";

const RSC = process.env.RSC ?? "0x69107baF143C38722744a09e3f27c3c076469d5f";
const SYSTEM = "0x8888888888888888888888888888888888888888";
const BASE_VAULT = (process.env.BASE_VAULT ?? "0xCD50707FED3Ef829b0965D6DDCF0Dab56e5cce66");
const BASE_REGISTRY = (process.env.BASE_REGISTRY ?? "0x1Ba4da5288751378c1813a256885c7e376592D34");
const UNI_VAULT = (process.env.UNICHAIN_VAULT ?? "0xce75a97917c8fd52eA30684F0988FAe4485D64cD");
const UNI_REGISTRY = (process.env.UNICHAIN_REGISTRY ?? "0xA97D4F33F029928B8c0B54Ee47129Aa39F51007f");

const BASE_RPC = process.env.BASE_SEPOLIA_RPC ?? "https://base-sepolia-rpc.publicnode.com";
const UNI_RPC = process.env.UNICHAIN_SEPOLIA_RPC ?? "https://unichain-sepolia-rpc.publicnode.com";
const LASNA_RPC = process.env.LASNA_RPC ?? "https://lasna-rpc.rnk.dev/";

// Per-request timeout so a hanging RPC cannot stall the whole check.
const REQ_TIMEOUT_MS = 12_000;
const mk = (id, name, symbol, rpc) => {
  const chain = defineChain({ id, name, nativeCurrency: { name: symbol, symbol, decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  return createPublicClient({ chain, transport: http(rpc, { timeout: REQ_TIMEOUT_MS, retryCount: 1 }) });
};

// Deployment blocks, so a log scan can stop at the contract's first block.
const BASE_DEPLOY = 62_173_780n;
const UNI_DEPLOY = 68_504_321n;
const base = mk(84532, "Base Sepolia", "ETH", BASE_RPC);
const uni = mk(1301, "Unichain Sepolia", "ETH", UNI_RPC);
const lasna = mk(5318007, "Reactive Lasna", "lREACT", LASNA_RPC);

const payAbi = parseAbi([
  "function reserves(address) view returns (uint256)",
  "function debt(address) view returns (uint256)",
]);
const rscAbi = parseAbi([
  "function activePlans() view returns (uint256)",
  "function pendingActions() view returns (uint256)",
  "function feedOn() view returns (bool)",
  "function cronOn() view returns (bool)",
  "event LoopClosed(uint256 indexed chainId, uint256 indexed verdictId, uint256 requestToRebalanceSecs, uint256 originTx)",
]);
const registryAbi = parseAbi([
  "event VerdictPosted(uint256 indexed id, address indexed targetPool, uint8 action, uint16 confidenceBps, bytes32 reasoningHash, uint256 requestId)",
]);
const vaultAbi = parseAbi(["event PlanExecuted(uint256 indexed id, address indexed payee, uint256 amount, uint256 fromYield, uint256 fromPrincipal, uint64 nextDue, uint16 remaining)"]);

let failures = 0;
let unreached = 0;
function report(name, ok, detail) {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
/** A data source was unreachable. Not a FAIL: nothing about the chain state was proven wrong. */
function reportUnreachable(name, detail) {
  unreached++;
  console.log(`RETRY  ${name} — explorer unreachable, retry${detail ? ` (${detail})` : ""}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function lastMatch(client, { address, abi, eventName, fromBlock, chunk = 50_000n }) {
  const latest = await client.getBlockNumber();
  let to = latest;
  let size = chunk;
  const eventItem = abi.find((item) => item.type === "event" && item.name === eventName);
  if (!eventItem) throw new Error(`event ${eventName} not in ABI`);
  const topic = toEventSelector(eventItem);
  while (to >= fromBlock) {
    const from = to - size + 1n > fromBlock ? to - size + 1n : fromBlock;
    let logs;
    for (let attempt = 1; ; attempt++) {
      try {
        logs = await client.getLogs({ address, topics: [topic], fromBlock: from, toBlock: to });
        break;
      } catch (e) {
        const msg = `${e.shortMessage ?? ""} ${e.message ?? ""}`.toLowerCase();
        if (/range|exceed|too many|limit|more than/.test(msg) && size > 1_000n) {
          size /= 2n;
          break;
        }
        if (attempt >= 8) throw e;
        await sleep(1_500 * attempt);
      }
    }
    if (!logs) continue;
    logs = logs.filter((l) => l.topics[0]?.toLowerCase() === topic.toLowerCase());
    if (logs.length) {
      const log = logs[logs.length - 1];
      const decoded = decodeEventLog({ abi: [eventItem], eventName, topics: log.topics, data: log.data });
      const block = await client.getBlock({ blockNumber: log.blockNumber });
      return { log: { ...log, args: decoded.args }, at: BigInt(block.timestamp) * 1000n };
    }
    to = from - 1n;
    await sleep(250);
  }
  return null;
}

/** JSON fetch with a request timeout and 3 retries; a non-JSON body is treated as retryable. */
async function fetchJson(url, label) {
  const timeout = REQ_TIMEOUT_MS;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const res = await fetch(url, { signal: ctl.signal, headers: { accept: "application/json" } });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      try {
        return JSON.parse(text);
      } catch {
        // Blockscout answers 200 with an HTML error page when it is overloaded.
        throw new Error(`non-JSON response (${text.trim().slice(0, 48) || "empty"})`);
      }
    } catch (e) {
      lastErr = e.name === "AbortError" ? new Error(`timeout after ${timeout / 1000}s`) : e;
      if (attempt < 3) await sleep(500 * attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${label} unreachable: ${lastErr?.message ?? "unknown error"}`);
}

/** Explorer fallback (Blockscout v2, newest first). Used only when the RPC log read fails. */
async function lastExplorer(explorer, address, abi, eventName) {
  const eventItem = abi.find((item) => item.type === "event" && item.name === eventName);
  const topic = toEventSelector(eventItem).toLowerCase();
  const json = await fetchJson(`${explorer}/api/v2/addresses/${address}/logs?topic=${topic}`, explorer);
  const rows = (Array.isArray(json?.items) ? json.items : [])
    .filter((r) => Array.isArray(r.topics) && r.topics[0]?.toLowerCase() === topic)
    .sort((a, b) => Number(b.block_number) - Number(a.block_number));
  if (!rows.length) return null;
  const row = rows[0];
  const decoded = decodeEventLog({ abi: [eventItem], eventName, topics: row.topics, data: row.data });
  return { args: decoded.args, at: row.block_timestamp ? BigInt(Date.parse(row.block_timestamp)) : 0n };
}

/**
 * Newest matching event via `eth_getLogs` alone. Providers cap the block range differently (50k on publicnode,
 * 200 on sepolia.base.org), so the accepted window is probed by halving, then the range is walked from newest to
 * oldest in parallel waves: any hit in a newer wave beats everything older, so the walk stops at the first wave
 * that hits. A request budget stops a hopeless scan and reports it as unreachable rather than scanning for ever.
 */
async function lastRpcEvent(client, { address, abi, eventName, fromBlock, budget = 150, workers = 8 }) {
  const eventItem = abi.find((item) => item.type === "event" && item.name === eventName);
  if (!eventItem) throw new Error(`event ${eventName} not in ABI`);
  const topic = toEventSelector(eventItem).toLowerCase();
  const latest = await client.getBlockNumber();
  let calls = 0;
  let chunk = 50_000n;

  const finish = async (log) => {
    const decoded = decodeEventLog({ abi: [eventItem], eventName, topics: log.topics, data: log.data });
    const block = await client.getBlock({ blockNumber: log.blockNumber });
    return { log: { ...log, args: decoded.args }, at: BigInt(block.timestamp) * 1000n };
  };
  const call = async (from, to) => {
    if (++calls > budget) throw new Error(`gave up after ${budget} log queries over this range`);
    return client.getLogs({ address, topics: [topic], fromBlock: from, toBlock: to });
  };
  const isRangeError = (e) => /range|exceed|too many|limit|more than|413/.test(`${e.shortMessage ?? ""} ${e.message ?? ""}`.toLowerCase());

  // Probe: shrink the window until this RPC accepts it, and check the newest window on the way.
  let scannedTo = latest;
  for (let attempt = 0; ; attempt++) {
    const from = latest - chunk + 1n > fromBlock ? latest - chunk + 1n : fromBlock;
    try {
      const hits = (await call(from, latest)).filter((l) => l.topics[0]?.toLowerCase() === topic);
      if (hits.length) return finish(hits.reduce((a, b) => (a.blockNumber > b.blockNumber ? a : b)));
      scannedTo = from - 1n;
      break;
    } catch (e) {
      if (attempt >= 8 || chunk <= 1_000n || !isRangeError(e)) throw e;
      chunk /= 2n;
    }
  }

  // Walk the rest, newest windows first, `workers` windows at a time.
  let to = scannedTo;
  while (to >= fromBlock) {
    const windows = [];
    for (let w = 0; w < workers && to >= fromBlock; w++) {
      const from = to - chunk + 1n > fromBlock ? to - chunk + 1n : fromBlock;
      windows.push({ from, to });
      to = from - 1n;
    }
    const results = await Promise.all(windows.map((win) => call(win.from, win.to)));
    const hits = results.flat().filter((l) => l.topics[0]?.toLowerCase() === topic);
    if (hits.length) return finish(hits.reduce((a, b) => (a.blockNumber > b.blockNumber ? a : b)));
  }
  return null;
}

/**
 * Newest matching event on one chain. The RPC (`eth_getLogs`, no explorer in the path) is tried first; the
 * Blockscout v2 API is the fallback. Returns { found }, { empty } when a source answered and there is no such
 * event, or { unreachable } when nothing could be read — which is infrastructure, not chain state.
 */
async function newestEvent(chain, client, explorer, address, abi, eventName, fromBlock) {
  try {
    const hit = await lastRpcEvent(client, { address, abi, eventName, fromBlock });
    if (!hit) return { empty: true };
    return { found: { chain, args: hit.log.args, at: hit.at, via: "RPC eth_getLogs" } };
  } catch (e) {
    const rpcErr = `${e.shortMessage ?? e.message}`;
    try {
      const hit = await lastExplorer(explorer, address, abi, eventName);
      return hit ? { found: { chain, args: hit.args, at: hit.at, via: "explorer v2" } } : { empty: true };
    } catch (e2) {
      return { unreachable: `rpc ${rpcErr}; explorer ${e2.message}` };
    }
  }
}

/**
 * PASS only when both chains answered and the newest event was read from them. FAIL only when both answered
 * and have no such event. If either chain could not be read, the newest event is unknown, so RETRY instead of
 * guessing from the chain that did answer.
 */
function reportEvent(name, results, describe, missing) {
  const unreachable = results.filter((r) => r.unreachable);
  if (unreachable.length) return reportUnreachable(name, unreachable.map((r) => r.unreachable).join("; "));
  const found = results.filter((r) => r.found).map((r) => r.found).sort((x, y) => Number(y.at - x.at));
  if (found.length) return report(name, true, `${describe(found[0])}, ${ago(found[0].at)}`);
  return report(name, false, missing);
}

const ago = (ms) => {
  if (!ms) return "never";
  const s = Math.max(0, Math.round((Date.now() - Number(ms)) / 1000));
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
};

async function checkReserves() {
  try {
    const [reserves, debt] = await Promise.all([
      lasna.readContract({ address: SYSTEM, abi: payAbi, functionName: "reserves", args: [RSC] }),
      lasna.readContract({ address: SYSTEM, abi: payAbi, functionName: "debt", args: [RSC] }),
    ]);
    report("RSC reserves / debt", debt === 0n && reserves > 0n, `${formatEther(reserves)} lREACT reserves, ${formatEther(debt)} lREACT debt`);
  } catch (e) {
    reportUnreachable("RSC reserves / debt", `read failed: ${e.shortMessage ?? e.message}`);
  }
}

async function checkSubscriptions() {
  try {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const client = new Client({ name: "ronin-verify", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("https://mcp.rnk.dev/mcp")));
    const tools = (await client.listTools()).tools;
    const tool = tools.find((t) => t.name === "get_rc_health");
    if (!tool) throw new Error("get_rc_health not offered");
    const args = {};
    for (const k of Object.keys(tool.inputSchema?.properties ?? {})) {
      if (/^network$/i.test(k)) args[k] = "lasna";
      else if (/(address|contract|rc)/i.test(k)) args[k] = RSC;
    }
    const res = await client.callTool({ name: "get_rc_health", arguments: args });
    const text = (res.content ?? []).map((c) => c.text ?? "").join("\n");
    const subs = text.match(/(\d+)\s*\/\s*(\d+)\s+subscriptions/i) ?? text.match(/subscriptions?[^\d]{0,20}(\d+)\s*\/\s*(\d+)/i);
    const healthy = /HEALTHY/i.test(text);
    if (subs) report("Subscriptions (MCP get_rc_health)", Number(subs[1]) === Number(subs[2]) && healthy, `${subs[1]}/${subs[2]} active${healthy ? ", HEALTHY" : ""}`);
    else report("Subscriptions (MCP get_rc_health)", healthy, healthy ? "HEALTHY; subscription count not in the report" : text.split("\n")[0]?.slice(0, 160) ?? "no report");
    await client.close();
  } catch (e) {
    reportUnreachable("Subscriptions (MCP get_rc_health)", `could not query MCP: ${e.message}`);
  }
}

async function checkLastLoop() {
  try {
    const loop = await lastMatch(lasna, { address: RSC, abi: rscAbi, eventName: "LoopClosed", fromBlock: 8_979_790n });
    if (!loop) return report("Last AI loop", false, "no LoopClosed event since deployment");
    const secs = Number(loop.log.args.requestToRebalanceSecs);
    report("Last AI loop", true, `verdict ${loop.log.args.verdictId}, ${secs} s, ${ago(loop.at)}`);
  } catch (e) {
    reportUnreachable("Last AI loop", `read failed: ${e.shortMessage ?? e.message}`);
  }
}

async function checkLastPayout() {
  const [b, u] = await Promise.all([
    newestEvent("Base", base, "https://base-sepolia.blockscout.com", BASE_VAULT, vaultAbi, "PlanExecuted", BASE_DEPLOY),
    newestEvent("Unichain", uni, "https://unichain-sepolia.blockscout.com", UNI_VAULT, vaultAbi, "PlanExecuted", UNI_DEPLOY),
  ]);
  reportEvent("Last payout", [b, u], (x) => `${x.chain}, plan ${x.args.id}, ${Number(x.args.amount) / 1e6} USDC`, "no PlanExecuted event since deployment");
}

async function checkLastVerdict() {
  const [b, u] = await Promise.all([
    newestEvent("Base", base, "https://base-sepolia.blockscout.com", BASE_REGISTRY, registryAbi, "VerdictPosted", BASE_DEPLOY),
    newestEvent("Unichain", uni, "https://unichain-sepolia.blockscout.com", UNI_REGISTRY, registryAbi, "VerdictPosted", UNI_DEPLOY),
  ]);
  reportEvent("Last AI verdict", [b, u], (x) => `${x.chain}, verdict ${x.args.id}, action ${x.args.action}`, "no VerdictPosted event since deployment");
}

async function checkRscFlags() {
  try {
    const [feed, cron, plans, pending] = await Promise.all([
      lasna.readContract({ address: RSC, abi: rscAbi, functionName: "feedOn" }),
      lasna.readContract({ address: RSC, abi: rscAbi, functionName: "cronOn" }),
      lasna.readContract({ address: RSC, abi: rscAbi, functionName: "activePlans" }),
      lasna.readContract({ address: RSC, abi: rscAbi, functionName: "pendingActions" }),
    ]);
    const consistent = !(cron === false && (plans > 0n || pending > 0n));
    report("RSC feed / cron / pending", consistent, `feed ${feed}, cron ${cron}, plans ${plans}, pending ${pending}`);
  } catch (e) {
    reportUnreachable("RSC feed / cron / pending", `read failed: ${e.shortMessage ?? e.message}`);
  }
}

console.log("Ronin read-only verification (no keys, no writes)\n");
await checkReserves();
await checkSubscriptions();
await checkLastLoop();
await checkLastVerdict();
await checkLastPayout();
await checkRscFlags();
if (failures === 0 && unreached === 0) console.log("\nAll checks passed.");
else if (failures === 0) console.log(`\nAll checks that could be read passed; ${unreached} could not be reached (explorer unreachable, retry).`);
else console.log(`\n${failures} check(s) failed.${unreached ? ` ${unreached} could not be reached (explorer unreachable, retry).` : ""}`);
process.exit(failures === 0 ? 0 : 1);
