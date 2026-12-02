// Loki assertions: the pinned release is up, the deployed config carries the
// durability/retention settings the role promises (WAL, compactor retention,
// audit stream override), and a pushed log line can be queried back.
//
// Env: LOKI_URL, LOKI_READY_TIMEOUT_MS.
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { fetchJson, pollUntil } from '../scripts/lib/poll.ts';

const baseUrl = (process.env.LOKI_URL ?? 'http://127.0.0.1:3100').replace(/\/$/, '');
// Loki reports ready ~15s after the ingester joins its ring.
const readyTimeoutMs = Number(process.env.LOKI_READY_TIMEOUT_MS ?? '180000');

interface QueryRangeResponse {
  readonly status: string;
  readonly data: {
    readonly resultType: string;
    readonly result: ReadonlyArray<{
      readonly stream: Record<string, string>;
      readonly values: ReadonlyArray<[string, string]>;
    }>;
  };
}

beforeAll(async () => {
  await pollUntil('loki ready', async () => {
    const response = await fetch(`${baseUrl}/ready`);
    return response.ok ? true : undefined;
  }, { timeoutMs: readyTimeoutMs });
}, readyTimeoutMs + 5000);

describe('loki', () => {
  it('runs the pinned 3.7 release', async () => {
    const build = await fetchJson<{ version: string }>(`${baseUrl}/loki/api/v1/status/buildinfo`);
    expect(build.version).toMatch(/^3\.7\./);
  });

  it('runs with the WAL and compactor retention enabled', async () => {
    const response = await fetch(`${baseUrl}/config`);
    expect(response.status).toBe(200);
    const config = await response.text();
    // Effective config is YAML; the ingester WAL block is the one with `dir`.
    expect(config).toMatch(/\n\s+wal:\n\s+enabled: true\n\s+dir: \S+\/wal\n/);
    expect(config).toMatch(/\n\s+retention_enabled: true\n/);
    expect(config).toContain(`selector: '{audit="true"}'`);
  });

  it('ingests a pushed line and returns it from query_range', async () => {
    const run = randomBytes(6).toString('hex');
    const line = `inttest loki round-trip ${run}`;
    const nowNs = BigInt(Date.now()) * 1_000_000n;

    const push = await fetch(`${baseUrl}/loki/api/v1/push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        streams: [{ stream: { job: 'inttest', run }, values: [[nowNs.toString(), line]] }],
      }),
    });
    expect(push.status).toBe(204);

    const params = new URLSearchParams({
      query: `{job="inttest", run="${run}"}`,
      start: (nowNs - 300n * 1_000_000_000n).toString(),
      end: (nowNs + 60n * 1_000_000_000n).toString(),
      limit: '10',
    });
    const lines = await pollUntil('pushed line visible', async () => {
      const body = await fetchJson<QueryRangeResponse>(`${baseUrl}/loki/api/v1/query_range?${params}`);
      const values = body.data.result.flatMap((stream) => stream.values.map(([, text]) => text));
      return values.length > 0 ? values : undefined;
    }, { timeoutMs: 60000, intervalMs: 1000 });
    expect(lines).toEqual([line]);
  }, 65000);
});
