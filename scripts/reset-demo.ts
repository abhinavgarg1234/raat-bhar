/**
 * Reset the demo to exact seed state via POST /demo/reset.
 *
 * Required environment:
 *   API_BASE_URL   base URL of the deployed HTTP API, e.g. https://abc123.execute-api.ap-southeast-2.amazonaws.com
 *                  (RAAT_BHAR_API_BASE_URL or VITE_API_BASE_URL are also accepted)
 *   DEMO_SECRET    value sent as the x-demo-secret header (RAAT_BHAR_DEMO_SECRET also accepted)
 *
 * Usage: npm run reset-demo
 */
import type { DemoResetResponse } from '../shared/contract';

function apiBaseUrl(): string | undefined {
  const raw = process.env.API_BASE_URL ?? process.env.RAAT_BHAR_API_BASE_URL ?? process.env.VITE_API_BASE_URL;
  return raw ? raw.replace(/\/+$/, '') : undefined;
}

async function main(): Promise<void> {
  const baseUrl = apiBaseUrl();
  const demoSecret = process.env.DEMO_SECRET ?? process.env.RAAT_BHAR_DEMO_SECRET;
  const missing: string[] = [];
  if (!baseUrl) missing.push('API_BASE_URL (base URL of the deployed HTTP API)');
  if (!demoSecret) missing.push('DEMO_SECRET (sent as the x-demo-secret header)');
  if (missing.length > 0 || !baseUrl || !demoSecret) {
    console.error('Cannot reset the demo. Missing required environment variables:');
    for (const item of missing) console.error(`  - ${item}`);
    console.error('Set them and re-run: npm run reset-demo');
    process.exitCode = 1;
    return;
  }
  const response = await fetch(`${baseUrl}/demo/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-demo-secret': demoSecret },
    body: '{}',
    signal: AbortSignal.timeout(30_000),
  });
  const rawText = await response.text();
  if (!response.ok) {
    console.error(`Demo reset failed: HTTP ${response.status} ${rawText}`);
    process.exitCode = 1;
    return;
  }
  const body = JSON.parse(rawText) as Partial<DemoResetResponse>;
  if (body.ok !== true) {
    console.error(`Demo reset returned an unexpected body: ${rawText}`);
    process.exitCode = 1;
    return;
  }
  const resetAt = typeof body.resetAtMs === 'number' ? new Date(body.resetAtMs).toISOString() : 'unknown time';
  console.log(`Demo reset complete: ${body.shelterCount ?? 'unknown'} shelters restored at ${resetAt}.`);
}

main().catch((error: unknown) => {
  console.error(`Demo reset failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
