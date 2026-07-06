/**
 * Live proof of health-probed model fallback (real HTTP probe). We stand up a
 * reachable "self-hosted" tier (a tiny server that answers GET /models), point
 * the sovereign LOCAL tier at a dead endpoint, and show the router:
 *   - fallback OFF → picks the primary (local) blindly;
 *   - fallback ON  → probes, finds local down, and falls over to the self-hosted tier.
 */
import http from 'http';
import { modelClientForContextWithFallback } from '../src/modules/agent-runtime/runtime/model/factory';
import { resetHealthCache } from '../src/modules/agent-runtime/runtime/model/modelHealth';

(async () => {
  // A reachable OpenAI-compatible endpoint (answers /models with 200).
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); }
    else { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as import('net').AddressInfo).port;

  const env = {
    // Sovereign default: LOCAL, but pointed at a dead port → unreachable.
    LUMEY_LOCAL_MODEL: 'qwen2.5-coder:14b',
    LUMEY_LOCAL_MODEL_URL: 'http://127.0.0.1:1/v1',
    // Self-hosted OSS tier: our reachable mock server.
    LUMEY_SELFHOSTED_MODEL: 'mixtral-8x7b',
    LUMEY_SELFHOSTED_URL: `http://127.0.0.1:${port}/v1`,
  } as NodeJS.ProcessEnv;

  resetHealthCache();
  const off = await modelClientForContextWithFallback({}, { ...env, LUMEY_MODEL_FALLBACK: undefined });
  console.log(`fallback OFF → chose model "${off.model}"  (blindly uses the sovereign primary, LOCAL)`);

  resetHealthCache();
  const on = await modelClientForContextWithFallback({}, { ...env, LUMEY_MODEL_FALLBACK: 'true' });
  console.log(`fallback ON  → chose model "${on.model}"  (local probed unreachable → fell over to self-hosted)`);

  server.close();
})();
