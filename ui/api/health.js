/** Liveness/allowlist check for the read proxy. Public, no secrets. */
import { CHAINS, RPC_METHODS, send } from './_shared.js';

export default function handler(_req, res) {
  send(
    res,
    {
      ok: true,
      proxy: 'ronin-reads',
      chains: Object.fromEntries(
        Object.entries(CHAINS).map(([key, chain]) => [
          key,
          { rpc: chain.rpc.length, explorer: !!chain.explorer },
        ]),
      ),
      methods: [...RPC_METHODS],
      time: new Date().toISOString(),
    },
    { 'cache-control': 'no-store' },
  );
}
