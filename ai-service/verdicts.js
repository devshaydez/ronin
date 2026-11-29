// Read-only verdict counts: `npm run verdicts`.
// Reads count() and every getVerdict(id) from both AIVerdictRegistry deployments, prints the counts
// by action and confidence, and compares them with docs/evidence/verdicts.jsonl (the service's log).
// Two view calls per verdict, no logs, no block ranges, no keys, no writes.
// Env (optional): BASE_SEPOLIA_RPC, UNICHAIN_SEPOLIA_RPC.
import { createPublicClient, defineChain, http, parseAbi } from "viem";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EVIDENCE = resolve(HERE, "../docs/evidence/verdicts.jsonl");

const ACTION = { 1: "ACT", 2: "IGNORE", 3: "PAUSE" };

const CHAINS = [
  {
    name: "Unichain Sepolia",
    id: 1301,
    registry: "0xA97D4F33F029928B8c0B54Ee47129Aa39F51007f",
    rpc: process.env.UNICHAIN_SEPOLIA_RPC ?? "https://unichain-sepolia-rpc.publicnode.com",
  },
  {
    name: "Base Sepolia",
    id: 84532,
    registry: "0x1Ba4da5288751378c1813a256885c7e376592D34",
    rpc: process.env.BASE_SEPOLIA_RPC ?? "https://base-sepolia-rpc.publicnode.com",
  },
];

const abi = parseAbi([
  "function count() view returns (uint256)",
  "function getVerdict(uint256 id) view returns ((uint8 action, uint16 confidenceBps, address targetPool, bytes32 reasoningHash, uint64 timestamp, uint256 requestId))",
]);

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

const tally = (rows) => {
  const out = { ACT: 0, IGNORE: 0, PAUSE: 0 };
  for (const r of rows) out[r.action] = (out[r.action] ?? 0) + 1;
  return out;
};

async function readRegistry({ name, id, registry, rpc }) {
  const chain = defineChain({ id, name, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const client = createPublicClient({ chain, transport: http(rpc) });
  const count = Number(await client.readContract({ address: registry, abi, functionName: "count" }));
  const rows = [];
  // Batches of 10 keep public RPCs happy; a verdict is two fields we care about.
  for (let start = 1; start <= count; start += 10) {
    const ids = Array.from({ length: Math.min(10, count - start + 1) }, (_, i) => BigInt(start + i));
    const verdicts = await Promise.all(
      ids.map((verdictId) => client.readContract({ address: registry, abi, functionName: "getVerdict", args: [verdictId] })),
    );
    verdicts.forEach((v, i) => {
      rows.push({
        id: ids[i],
        chain: name,
        action: ACTION[Number(v.action)] ?? `action ${v.action}`,
        confidenceBps: Number(v.confidenceBps),
        timestamp: Number(v.timestamp),
      });
    });
  }
  return rows;
}

console.log("Ronin verdict counts, read from the AIVerdictRegistry contracts (no keys, no writes)\n");

const onchain = [];
for (const spec of CHAINS) {
  try {
    const rows = await readRegistry(spec);
    onchain.push(...rows);
    const t = tally(rows);
    const conf = rows.map((r) => r.confidenceBps);
    console.log(`${spec.name.padEnd(17)} ${spec.registry}  ${rows.length} verdicts: ACT ${t.ACT ?? 0}, IGNORE ${t.IGNORE ?? 0}, PAUSE ${t.PAUSE ?? 0}`);
    if (rows.length) console.log(`${"".padEnd(17)} confidence ${Math.min(...conf)}–${Math.max(...conf)} bps, median ${median(conf)}`);
  } catch (e) {
    console.log(`${spec.name.padEnd(17)} ${spec.registry}  read failed: ${e.shortMessage ?? e.message}`);
    process.exitCode = 1;
  }
}

const total = tally(onchain);
console.log(`\nOn chain:  ${onchain.length} verdicts: ACT ${total.ACT ?? 0}, IGNORE ${total.IGNORE ?? 0}, PAUSE ${total.PAUSE ?? 0}`);

const buckets = [
  [0, 5999],
  [6000, 6499],
  [6500, 6999],
  [7000, 7499],
  [7500, 7999],
  [8000, 8499],
  [8500, 8999],
  [9000, 10000],
];
console.log("\nConfidence distribution (all on-chain verdicts)");
for (const [lo, hi] of buckets) {
  const n = onchain.filter((r) => r.confidenceBps >= lo && r.confidenceBps <= hi).length;
  if (n) console.log(`  ${lo}-${hi} bps  ${String(n).padStart(2)}  ${"#".repeat(n)}`);
}
if (onchain.length) {
  const below = onchain.filter((r) => r.confidenceBps < 7000).length;
  console.log(`  below 7000 bps (the Base floor): ${below} of ${onchain.length}`);
}

console.log("\nPer action, by confidence");
for (const action of ["ACT", "IGNORE", "PAUSE"]) {
  const rows = onchain.filter((r) => r.action === action);
  if (!rows.length) continue;
  const conf = rows.map((r) => r.confidenceBps);
  console.log(`  ${action.padEnd(6)} n=${String(rows.length).padStart(2)}  min ${Math.min(...conf)}  median ${median(conf)}  max ${Math.max(...conf)}`);
}

try {
  const file = readFileSync(EVIDENCE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const fileCounts = tally(file.map((r) => ({ action: r.verdict?.action })));
  const same = file.length === onchain.length && fileCounts.ACT === total.ACT && fileCounts.IGNORE === total.IGNORE && fileCounts.PAUSE === total.PAUSE;
  console.log(`\n${same ? "PASS" : "WARN"}  docs/evidence/verdicts.jsonl: ${file.length} logged: ACT ${fileCounts.ACT ?? 0}, IGNORE ${fileCounts.IGNORE ?? 0}, PAUSE ${fileCounts.PAUSE ?? 0}`);
  if (!same) {
    console.log("      The log is what the service saw; the chain is the authority. A log row whose post");
    console.log("      reverted, or a posted verdict missing from the log, explains a difference.");
    process.exitCode = 1;
  }
} catch (e) {
  console.log(`\nWARN  could not read ${EVIDENCE}: ${e.message}`);
}
