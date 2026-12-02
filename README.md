# ansible-demo

Ansible deploys a minimal Node + Express app to a bare-metal Ubuntu 26.04 target. Integration tests run against a throwaway LXC container that provides a clean Ubuntu 26.04 instance.

## Requirements

- Ubuntu 26.04 (or WSL2 running Ubuntu 26.04). macOS and native Windows are not supported for integration tests.
- LXD initialized: `sudo lxd init --minimal` (usually once).
- Node.js and npm (installed via actions/setup-node in CI); Ansible (installed via Ubuntu packages in CI).
- Ansible is the control node, so it must run on Linux/WSL2 even on Windows.

## Install

```bash
sudo apt-get update
sudo apt-get install -y ansible ansible-lint yamllint
npm ci
npm run ensure:lxd
npm run ensure:apt-cache   # optional: local apt cache for fast, deterministic runs
```

`npm run ensure:lxd` initializes/checks LXD. CI runs `lxd init --minimal` itself.

`npm run ensure:apt-cache` installs and configures **apt-cacher-ng** on the
workstation (bound to the LXD bridge only). It is optional: `inttest` and
`bench:apt` probe for it and use it automatically when present, falling back
to direct mirror fetches when absent (so CI is unchanged). The first run
fills the cache; runs after that serve debs from local disk and survive
flaky/dead Ubuntu mirrors (apt-cacher-ng fails over down your mirror list).

**Configure your nearest mirror** (mirror choice is location-dependent, so
it is local config, never committed): create `.apt-cache-mirrors` in the
repo root — one `host/path` entry per line, order = preference — or set
`APT_CACHE_MIRRORS="host/path ..."` (takes precedence; empty disables). The
proxy then fetches each file exactly once from the first healthy entry and
serves every later run from disk: one polite upstream relationship instead
of repeated direct fetches, and the cache is never flushed on purpose.

## Run

```bash
npm run check:ts
npm run inttest
npm run inttest:self         # deploy on the current host (Linux only)
```

## Running the CI workflow locally with act

`.actrc` maps `ubuntu-latest` to act's `-self-hosted` platform: the workflow
provisions LXD, which needs systemd, so job steps must run directly on the host
instead of act's default Docker containers.

```bash
act --trust-project-actrc -W .github/workflows/integration.yml -j lint
act --trust-project-actrc -W .github/workflows/integration.yml -j integration
```

`--trust-project-actrc` is required: act only loads "safe" flags from a
project-level `.actrc` by default, and `-self-hosted` reaches host resources.
Without act, `npm run inttest` runs the same steps the integration job runs.

## What the test does

1. Launch an Ubuntu 26.04 LXC container.
2. Wait for cloud-init, inject an ephemeral SSH key.
3. Provision via Ansible.
4. Run HTTP assertions against `GET /fib?n=10` (expects 55) and invalid input (expects 400).
5. Run the observability assertions over an SSH tunnel (see [Observability](#observability)); skip with `INTTEST_OBSERVABILITY=0`.
6. Destroy the container and clean artifacts. On failure, diagnostics are retained in `.run/`.

## Config knobs

`roles/node_express_app/templates/app.env.j2` renders `PORT`, `APP_NAME`, `LOG_LEVEL`, and `NODE_ENV`.

## Observability

Opt-in roles, gated in `playbooks/site.yml` like `mysql`/`keycloak` (the
inttest turns them on; `inttest:self` and the stock inventories leave them off):

| Role | Gate | Listens on | Notes |
|---|---|---|---|
| `prometheus` | `prometheus_enabled` | `127.0.0.1:9090` | Upstream 3.x tarball (sha256-pinned per arch). Config and `files/alert_rules.yml` are checked with `promtool` before they replace the live copy; changes reload via SIGHUP, binary/unit changes restart. Extra jobs via `prometheus_extra_scrape_configs`. |
| `loki` | `loki_enabled` | `127.0.0.1:3100` (HTTP), `127.0.0.1:9095` (gRPC) | Upstream single binary (sha256-pinned zip), monolithic mode, TSDB schema v13 on local disk. Ingester WAL on; compactor retention 30d by default, 1y for streams labelled `audit="true"` (`loki_retention_streams`). Config is checked with `loki -verify-config` before it is installed. Prometheus scrapes it automatically when both are enabled. No shipper yet: Alloy (journald → Loki) is a follow-up. |
| `alertmanager` | `alertmanager_enabled` | `127.0.0.1:9093` | Upstream tarball (sha256-pinned per arch), single node (HA gossip disabled). One route → `email` receiver via the SMTP relay in `alertmanager_smtp_*`, with `send_resolved` and a critical-mutes-warning inhibit rule. **Required:** `alertmanager_smtp_from`, `alertmanager_email_to`. The relay password goes in a separate root:alertmanager 0640 file (`smtp_auth_password_file`), never in `alertmanager.yml`; keep it in ansible-vault. Config is checked with `amtool check-config`. Prometheus sends alerts to it and scrapes it automatically when both are enabled. |

Alert rules (`roles/prometheus/files/alert_rules.yml`) cover target
availability, Prometheus rule/TSDB failures, the alert pipeline itself
(Prometheus → Alertmanager → SMTP), and Loki 5xx rates. In the inttest,
Alertmanager delivers to an in-process SMTP sink on the workstation
(`scripts/lib/smtp-sink.ts`) through an SSH reverse tunnel, so the
`test-alertmanager` suite checks the real FIRING and RESOLVED emails.

All observability services bind loopback only (none of them authenticates).
To reach one from a workstation, forward the port over SSH, e.g.
`ssh -L 9090:127.0.0.1:9090 <host>`; the inttest does the same via
`scripts/lib/tunnel.ts`. Each unit reads `/etc/default/<service>`, rendered
from `<service>_environment` (e.g. `{GOMEMLIMIT: 256MiB}`).

## Performance instrumentation

- Every `inttest`/`inttest:self`/`bench:apt` run times each phase and can print a slowest-first breakdown (pass or fail) as its final output — on by default in plain mode, off in rich mode (the task list already shows per-step times).
- Every `ansible-playbook` invocation enables `ansible.posix.profile_tasks` + `ansible.posix.profile_roles`, so runs can end with a per-task/per-role timing table — same default as the breakdown (on in plain, off in rich). On failure the full playbook output is retained at `.run/<id>/ansible.log`.
- On a real terminal (stdout is a TTY, not CI) the long-running scripts render a rich task list: one line per phase with a live elapsed counter, a scrolling preview of each step's command output (Ansible, `lxc launch`, the test runners), and live statuses (`[attempt 3]`, `[readiness status 503]`). Piped output and CI keep the original timestamped log lines — rich rendering uses cursor redraws that are garbage in a pipe. Force either with `--rich-output` / `--no-rich-output`, and the two end-of-run reports with `--timing` / `--no-timing` and `--profile` / `--no-profile` (see `--help`).
- `INTTEST_ANSIBLE_LIVE=1 npm run inttest` streams Ansible output as it runs (demo mode) instead of capturing it. Plain mode only — rich mode always streams into the task's live preview.
- `npm run bench:apt` benchmarks the roles' `apt`-tagged tasks against the equivalent raw `apt-get` commands on a second, identical fresh container and prints a side-by-side comparison.
- `inttest` and `bench:apt` take throwaway-target speed flags (see `--help`):
  - `--unsafe-io` / `--no-unsafe-io` — pass dpkg `--force-unsafe-io` during apt installs. **Default on for these scripts only**; the roles' `apt_dpkg_options` default stays stock, so `inttest:self` and production deploys always get fsync-safe installs.
  - `--tmpfs` / `--no-tmpfs` — back the container's whole rootfs with a host-mounted tmpfs (dpkg/Liquibase/MySQL fsyncs become memory operations). Default off; needs RAM headroom (default cap = half of RAM, override with `LXC_TMPFS_SIZE=4G`).
  - `--apt-cache` / `--no-apt-cache` — use the local apt cache from `npm run ensure:apt-cache` when one answers (default on; auto-fallback to direct mirror fetches when absent). Use `--no-apt-cache` to measure raw mirror behavior.
- Measured end to end: baseline **11m34s** → default flags (`--unsafe-io`) **6m55s** → `npm run inttest -- --tmpfs` **1m20s** (see [`docs/perf.md`](docs/perf.md)).

Measured findings and how to reproduce them: [`docs/perf.md`](docs/perf.md).

## Notes

- `scripts/*.ts` use Node's native TypeScript support. No bundle/build step.
- LXC is **never** used in deployment roles; changing `app_backend` is the intended future pivot.
