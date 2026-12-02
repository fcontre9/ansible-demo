// Alertmanager assertions: the pinned release is up as a single node with the
// email receiver configured, and a synthetic alert travels the whole route —
// API -> route tree -> email receiver -> SMTP — as a FIRING and then a
// RESOLVED email.
//
// Env: ALERTMANAGER_URL, SMTP_SINK_PORT (port to run the SMTP catch-all on;
// the inttest reverse-tunnels the target's localhost:1025 to it),
// ALERTMANAGER_EMAIL_TO (expected recipient), ALERTMANAGER_READY_TIMEOUT_MS.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchJson, pollUntil } from '../scripts/lib/poll.ts';
import { startSmtpSink, type ReceivedMail, type SmtpSink } from '../scripts/lib/smtp-sink.ts';

const baseUrl = (process.env.ALERTMANAGER_URL ?? 'http://127.0.0.1:9093').replace(/\/$/, '');
const readyTimeoutMs = Number(process.env.ALERTMANAGER_READY_TIMEOUT_MS ?? '120000');
const sinkPort = Number(process.env.SMTP_SINK_PORT ?? '1025');
const expectedRecipient = process.env.ALERTMANAGER_EMAIL_TO ?? 'ops@demo.lan';
// group_wait/group_interval are shortened by the inttest; allow for defaults
// being a little slower than that without hanging forever.
const deliveryTimeoutMs = Number(process.env.ALERTMANAGER_DELIVERY_TIMEOUT_MS ?? '90000');

interface AmStatus {
  readonly cluster: { readonly status: string };
  readonly config: { readonly original: string };
  readonly versionInfo: { readonly version: string };
}

interface AmAlert {
  readonly labels: Record<string, string>;
  readonly receivers: ReadonlyArray<{ readonly name: string }>;
  readonly status: { readonly state: string };
}

let sink: SmtpSink;

beforeAll(async () => {
  sink = await startSmtpSink(sinkPort);
  await pollUntil('alertmanager ready', async () => {
    const response = await fetch(`${baseUrl}/-/ready`);
    return response.ok ? true : undefined;
  }, { timeoutMs: readyTimeoutMs });
}, readyTimeoutMs + 5000);

afterAll(async () => {
  await sink?.close();
});

function postAlert(labels: Record<string, string>, endsAt?: Date): Promise<unknown> {
  return fetchJson(`${baseUrl}/api/v2/alerts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify([
      {
        labels,
        annotations: { summary: 'inttest synthetic alert' },
        ...(endsAt != null ? { endsAt: endsAt.toISOString() } : {}),
      },
    ]),
  });
}

function describeInbox(): string {
  return sink.messages.map((mail) => mail.subject).join(' | ') || '(empty)';
}

async function waitForMail(predicate: (mail: ReceivedMail) => boolean, what: string): Promise<ReceivedMail> {
  try {
    return await sink.waitFor(predicate, deliveryTimeoutMs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${what}: ${message}; inbox: ${describeInbox()}`);
  }
}

describe('alertmanager', () => {
  it('runs the pinned release as a single node with the email receiver', async () => {
    const status = await fetchJson<AmStatus>(`${baseUrl}/api/v2/status`);
    expect(status.versionInfo.version).toBe('0.35.0');
    expect(status.cluster.status).toBe('disabled');
    expect(status.config.original).toContain('receiver: email');
    expect(status.config.original).toContain(expectedRecipient);
  });

  it('routes a synthetic alert to email, then sends the resolution', async () => {
    const alertname = `InttestSynthetic_${randomBytes(4).toString('hex')}`;
    const labels = { alertname, job: 'inttest', severity: 'warning' };

    await postAlert(labels);
    const active = await pollUntil('alert visible in API', async () => {
      const alerts = await fetchJson<AmAlert[]>(`${baseUrl}/api/v2/alerts?filter=${encodeURIComponent(`alertname="${alertname}"`)}`);
      return alerts.length > 0 ? alerts : undefined;
    }, { timeoutMs: 30000, intervalMs: 500 });
    expect(active[0].status.state).toBe('active');
    expect(active[0].receivers.map((receiver) => receiver.name)).toEqual(['email']);

    const firing = await waitForMail(
      (mail) => mail.subject.includes('FIRING') && mail.subject.includes(alertname),
      'firing email',
    );
    expect(firing.to).toContain(expectedRecipient);
    expect(firing.headers.get('to')).toContain(expectedRecipient);

    await postAlert(labels, new Date());
    const resolved = await waitForMail(
      (mail) => mail.subject.includes('RESOLVED') && mail.subject.includes(alertname),
      'resolved email',
    );
    expect(resolved.to).toContain(expectedRecipient);
  }, 2 * 90000 + 40000);
});
