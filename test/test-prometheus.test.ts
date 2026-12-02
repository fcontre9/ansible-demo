// Prometheus assertions: the server is up on the pinned 3.x release, every
// expected scrape job is healthy, and the baseline alert rules load and
// evaluate cleanly.
//
// Env: PROMETHEUS_URL, PROMETHEUS_EXPECTED_JOBS (comma-separated job names),
// PROMETHEUS_EXPECT_ALERTMANAGER=1 (alert delivery target must be discovered),
// PROMETHEUS_READY_TIMEOUT_MS.
import { beforeAll, describe, expect, it } from 'vitest';
import { fetchJson, pollUntil } from '../scripts/lib/poll.ts';

const baseUrl = (process.env.PROMETHEUS_URL ?? 'http://127.0.0.1:9090').replace(/\/$/, '');
const readyTimeoutMs = Number(process.env.PROMETHEUS_READY_TIMEOUT_MS ?? '120000');
const expectedJobs = (process.env.PROMETHEUS_EXPECTED_JOBS ?? 'prometheus')
  .split(',')
  .map((job) => job.trim())
  .filter((job) => job.length > 0);
const expectAlertmanager = process.env.PROMETHEUS_EXPECT_ALERTMANAGER === '1';

interface ApiResponse<T> {
  readonly status: string;
  readonly data: T;
}

interface Target {
  readonly labels: Record<string, string>;
  readonly health: 'up' | 'down' | 'unknown';
  readonly lastError: string;
}

interface RuleGroup {
  readonly name: string;
  readonly rules: ReadonlyArray<{ readonly name: string; readonly health: string; readonly lastError?: string }>;
}

function api<T>(path: string): Promise<T> {
  return fetchJson<ApiResponse<T>>(`${baseUrl}${path}`).then((body) => {
    if (body.status !== 'success') {
      throw new Error(`${path}: status ${body.status}`);
    }
    return body.data;
  });
}

beforeAll(async () => {
  await pollUntil('prometheus ready', async () => {
    const response = await fetch(`${baseUrl}/-/ready`);
    return response.ok ? true : undefined;
  }, { timeoutMs: readyTimeoutMs });
}, readyTimeoutMs + 5000);

describe('prometheus', () => {
  it('runs the pinned 3.x release', async () => {
    const build = await api<{ version: string }>('/api/v1/status/buildinfo');
    expect(build.version).toMatch(/^3\./);
  });

  it('scrapes every expected job successfully', async () => {
    const targets = await pollUntil('expected targets up', async () => {
      const data = await api<{ activeTargets: Target[] }>('/api/v1/targets?state=active');
      const down: string[] = [];
      for (const job of expectedJobs) {
        const jobTargets = data.activeTargets.filter((target) => target.labels.job === job);
        if (jobTargets.length === 0) {
          down.push(`${job}: no target`);
        }
        for (const target of jobTargets) {
          if (target.health !== 'up') {
            down.push(`${job}/${target.labels.instance}: ${target.health} ${target.lastError}`);
          }
        }
      }
      if (down.length > 0) {
        throw new Error(down.join('; '));
      }
      return data.activeTargets;
    }, { timeoutMs: 90000 });
    const jobs = new Set(targets.map((target) => target.labels.job));
    for (const job of expectedJobs) {
      expect(jobs).toContain(job);
    }
  }, 95000);

  it('reports up == 1 for itself via PromQL', async () => {
    const result = await pollUntil('up{job="prometheus"}', async () => {
      const data = await api<{ result: Array<{ value: [number, string] }> }>(
        `/api/v1/query?query=${encodeURIComponent('up{job="prometheus"}')}`,
      );
      return data.result.length > 0 ? data.result : undefined;
    }, { timeoutMs: 60000 });
    expect(result[0].value[1]).toBe('1');
  }, 65000);

  it('loads and evaluates the baseline alert rules', async () => {
    const groups = await pollUntil('alert rules evaluated', async () => {
      const data = await api<{ groups: RuleGroup[] }>('/api/v1/rules?type=alert');
      const rules = data.groups.flatMap((group) => group.rules);
      if (rules.length === 0) {
        throw new Error('no alert rules loaded');
      }
      const unhealthy = rules.filter((rule) => rule.health !== 'ok');
      if (unhealthy.length > 0) {
        throw new Error(unhealthy.map((rule) => `${rule.name}: ${rule.health} ${rule.lastError ?? ''}`).join('; '));
      }
      return data.groups;
    }, { timeoutMs: 60000 });
    const ruleNames = groups.flatMap((group) => group.rules.map((rule) => rule.name));
    expect(groups.map((group) => group.name)).toEqual(expect.arrayContaining(['availability', 'prometheus']));
    expect(ruleNames).toContain('TargetDown');
  }, 65000);

  it.runIf(expectAlertmanager)('delivers alerts to a discovered Alertmanager', async () => {
    const data = await pollUntil('alertmanager discovered', async () => {
      const result = await api<{ activeAlertmanagers: Array<{ url: string }> }>('/api/v1/alertmanagers');
      return result.activeAlertmanagers.length > 0 ? result : undefined;
    }, { timeoutMs: 60000 });
    expect(data.activeAlertmanagers[0].url).toMatch(/\/api\/v2\/alerts$/);
  }, 65000);
});
