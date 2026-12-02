import { execFileOrThrow } from './lib/run.ts';
import {
  ensureLxd,
  launchContainer,
  waitForCloudInit,
  publishPublicKey,
  getContainerIpv4,
  waitForSsh,
  configureTargetApt,
  destroyContainer,
} from './lib/lxd.ts';
import { probeAptCache } from './lib/apt-cache.ts';
import { createRunState, renderInventory, generateSshKey } from './lib/target.ts';
import { runAnsiblePlaybook, printProfileRecap, parseTaskTimes, getTaskTime } from './lib/ansible.ts';
import {
  parseScriptFlags,
  DEFAULT_SCRIPT_FLAGS,
  resolveOutputFlags,
  OUTPUT_FLAG_USAGE,
  STOCK_DPKG_OPTIONS,
  UNSAFE_IO_DPKG_OPTIONS,
  dpkgOptionArgs,
} from './lib/flags.ts';
import { createStepTimer, formatDuration } from './lib/timing.ts';
import { createUi } from './lib/ui.ts';
import { logger } from './lib/logger.ts';
import type { Writable } from 'node:stream';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Ansible-vs-manual benchmark for the deployment roles' apt tasks.
 *
 * Two fresh ubuntu:26.04 containers, identical starting state:
 *  - "manual": the raw `apt-get` commands an operator would type, via lxc exec;
 *  - "ansible": the real roles, filtered to the `apt`-tagged tasks
 *    (ansible-playbook --tags apt), so the compared task bodies are the ones
 *    the inttest actually deploys with.
 *
 * The delta is what Ansible's per-task machinery costs (SSH + module +
 * python-apt) over raw apt on the same boxes.
 *
 * Takes the same throwaway-target flags as inttest (--unsafe-io, --tmpfs);
 * both sides always run with identical dpkg options.
 */
const FLAG_USAGE = [
  'Usage: npm run bench:apt -- [options]',
  '',
  'Throwaway-target optimizations (mirrored on both sides of the comparison):',
  '  --unsafe-io / --no-unsafe-io  dpkg --force-unsafe-io during apt installs (default: on)',
  '  --tmpfs / --no-tmpfs          back the containers rootfs with tmpfs (default: off)',
  '  --apt-cache / --no-apt-cache  use the local apt cache if one answers (default: on;',
  '                                use --no-apt-cache to measure raw mirror behavior)',
  '',
  OUTPUT_FLAG_USAGE,
  '  --help',
].join('\n');
interface AptOp {
  readonly label: string;
  /** Task name in the roles (tagged `apt`), as profile_tasks reports it. */
  readonly taskName: string;
  /** Raw apt-get arguments an operator would type. */
  readonly aptArgs: readonly string[];
}

// Both sides get identical dpkg options (flag-selected, mirroring what the
// inttest deploys with) — the delta stays "what Ansible costs", never
// "what --force-unsafe-io costs" (that A/B lives in docs/perf.md).
function buildAptOps(dpkgOptions: string): readonly AptOp[] {
  return [
    {
      label: 'refresh apt cache',
      taskName: 'Update apt cache',
      aptArgs: ['update'],
    },
    {
      label: 'install ca-certificates curl unzip',
      taskName: 'Install base packages',
      aptArgs: ['install', '-y', ...dpkgOptionArgs(dpkgOptions), 'ca-certificates', 'curl', 'unzip'],
    },
    {
      label: 'install nodejs npm (--no-install-recommends)',
      taskName: 'Install Node.js and npm from Ubuntu packages',
      aptArgs: ['install', '-y', '--no-install-recommends', ...dpkgOptionArgs(dpkgOptions), 'nodejs', 'npm'],
    },
    {
      label: 'install mysql-server python3-pymysql',
      taskName: 'Install MySQL server and Python driver',
      aptArgs: ['install', '-y', ...dpkgOptionArgs(dpkgOptions), 'mysql-server', 'python3-pymysql'],
    },
    {
      label: 'install openjdk-21-jre-headless',
      taskName: 'Install OpenJDK 21 runtime',
      aptArgs: ['install', '-y', ...dpkgOptionArgs(dpkgOptions), 'openjdk-21-jre-headless'],
    },
  ];
}

interface ManualResult {
  readonly ms: number;
  /** apt's own "Need to get ... / Fetched ... / After this operation ..." lines. */
  readonly summary: readonly string[];
}

async function runManualOp(
  containerName: string,
  op: AptOp,
  preview: Writable | null,
): Promise<ManualResult> {
  const started = process.hrtime.bigint();
  const result = await execFileOrThrow(
    'lxc',
    ['exec', containerName, '--', 'env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get', ...op.aptArgs],
    { timeout: 600000, preview },
  );
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  const summary = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^(Need to get|After this operation|Fetched)/.test(line));
  return { ms, summary };
}

function writeBenchPlaybook(stateRunDir: string): string {
  // The real roles, restricted to their apt tasks via --tags apt at the CLI.
  const playbook = `---
- name: Benchmark the deployment roles' apt tasks
  hosts: all
  become: true
  gather_facts: false
  roles:
    - common
    - node_runtime
    - mysql
    - keycloak
`;
  const playbookPath = path.join(stateRunDir, 'bench-site.yml');
  fs.writeFileSync(playbookPath, playbook);
  return playbookPath;
}

function printComparison(
  log: (...args: unknown[]) => void,
  ops: readonly AptOp[],
  taskTimes: Map<string, number>,
  manual: Map<string, ManualResult>,
): void {
  const labelWidth = Math.max(...ops.map((op) => op.label.length));
  log(`[bench] ${'operation'.padEnd(labelWidth)}  ${'ansible'.padStart(9)}  ${'manual'.padStart(9)}  ${'delta'.padStart(9)}`);
  let ansibleTotal = 0;
  let manualTotal = 0;
  for (const op of ops) {
    const ansibleMs = getTaskTime(taskTimes, op.taskName);
    const manualMs = manual.get(op.taskName)?.ms;
    const ansibleCell = ansibleMs == null ? 'n/a' : formatDuration(ansibleMs);
    const manualCell = manualMs == null ? 'n/a' : formatDuration(manualMs);
    let deltaCell = 'n/a';
    if (ansibleMs != null && manualMs != null) {
      const delta = ansibleMs - manualMs;
      deltaCell = `${delta >= 0 ? '+' : '-'}${formatDuration(Math.abs(delta))}`;
      ansibleTotal += ansibleMs;
      manualTotal += manualMs;
    }
    log(
      `[bench] ${op.label.padEnd(labelWidth)}  ${ansibleCell.padStart(9)}  ${manualCell.padStart(9)}  ${deltaCell.padStart(9)}`,
    );
  }
  log(
    `[bench] ${'task total'.padEnd(labelWidth)}  ${formatDuration(ansibleTotal).padStart(9)}  ${formatDuration(manualTotal).padStart(9)}`,
  );
  for (const op of ops) {
    const summary = manual.get(op.taskName)?.summary ?? [];
    if (summary.length > 0) {
      log(`[bench]   ${op.label}: ${summary.join(' | ')}`);
    }
  }
}

async function main(): Promise<void> {
  const flags = parseScriptFlags(process.argv.slice(2), DEFAULT_SCRIPT_FLAGS, FLAG_USAGE, { perf: true });
  const output = resolveOutputFlags(flags);
  const ui = createUi({ prefix: 'bench', rich: output.rich });
  const dpkgOptions = flags.unsafeIo ? UNSAFE_IO_DPKG_OPTIONS : STOCK_DPKG_OPTIONS;
  const aptOps = buildAptOps(dpkgOptions);
  const state = createRunState('node-express-bench');
  fs.mkdirSync(state.runDir, { recursive: true });
  const timer = createStepTimer('bench', ui);
  const manualName = `${state.containerName}-manual`;
  const ansibleName = `${state.containerName}-ansible`;

  let manualCreated = false;
  let ansibleCreated = false;
  let failed = false;

  try {
    ui.log(`[bench] run id ${state.id}`);
    ui.log(`[bench] flags: unsafe-io=${flags.unsafeIo ? 'on' : 'off'} tmpfs=${flags.tmpfs ? 'on' : 'off'} (dpkg: ${dpkgOptions})`);

    await timer.run('ensure LXD', () => ensureLxd());

    const aptCacheUrl = flags.aptCache
      ? await timer.run('probe apt cache', () => probeAptCache())
      : null;
    ui.log(
      `[bench] apt cache: ${aptCacheUrl ?? (flags.aptCache ? 'unavailable, mirrors direct' : 'disabled by flag')}`,
    );

    const manualTimes = new Map<string, ManualResult>();

    await timer.run(`launch manual container ${manualName}`, (ctx) =>
      launchContainer(manualName, { tmpfs: flags.tmpfs, preview: ctx.preview }));
    manualCreated = true;
    await timer.run('wait for cloud-init (manual)', (ctx) => waitForCloudInit(manualName, ctx.preview));
    await timer.run('configure target apt (manual)', () => configureTargetApt(manualName, aptCacheUrl));

    ui.log('[bench] phase 1/2: raw apt-get via lxc exec');
    for (const op of aptOps) {
      const result = await timer.run(
        `manual: ${op.label}`,
        (ctx) => runManualOp(manualName, op, ctx.preview),
        { previewLines: 8 },
      );
      manualTimes.set(op.taskName, result);
    }

    const publicKey = await timer.run('generate SSH key', () => generateSshKey(state));
    await timer.run(`launch ansible container ${ansibleName}`, (ctx) =>
      launchContainer(ansibleName, { tmpfs: flags.tmpfs, preview: ctx.preview }));
    ansibleCreated = true;
    await timer.run('wait for cloud-init (ansible)', (ctx) => waitForCloudInit(ansibleName, ctx.preview));
    await timer.run('configure target apt (ansible)', () => configureTargetApt(ansibleName, aptCacheUrl));
    await timer.run('publish SSH key', () => publishPublicKey(ansibleName, publicKey));
    const ip = await timer.run('discover container IP', () => getContainerIpv4(ansibleName));
    await timer.run('wait for SSH', (ctx) =>
      waitForSsh(ip, state.keyPath, (attempt) => ctx.setStatus(`attempt ${attempt}`)));
    await timer.run('render inventory', () => {
      fs.writeFileSync(state.inventoryPath, renderInventory(ip, state));
    });
    const playbookPath = writeBenchPlaybook(state.runDir);

    ui.log('[bench] phase 2/2: the same operations through ansible.builtin.apt');
    const ansibleResult = await timer.run('ansible-playbook --tags apt', (ctx) =>
      runAnsiblePlaybook({
        inventoryPath: state.inventoryPath,
        playbookPath,
        extraVars: JSON.stringify({ apt_dpkg_options: dpkgOptions }),
        extraArgs: ['--tags', 'apt'],
        preview: ctx.preview,
        logPath: path.join(state.runDir, 'ansible.log'),
      }), { previewLines: 8 });

    const taskTimes = parseTaskTimes(ansibleResult.stdout);
    if (output.profile) {
      printProfileRecap(ansibleResult.stdout, ui.log);
    }
    printComparison(ui.log, aptOps, taskTimes, manualTimes);

    const wallMs = timer.records.find((record) => record.name.startsWith('ansible-playbook'))?.ms ?? 0;
    const taskSumMs = [...taskTimes.values()].reduce((sum, ms) => sum + ms, 0);
    ui.log(
      `[bench] ansible wall ${formatDuration(wallMs)} vs task sum ${formatDuration(taskSumMs)} ` +
        `=> connection/module overhead ${formatDuration(Math.max(0, wallMs - taskSumMs))}`,
    );
    ui.log('[bench] PASS');
  } catch (error) {
    failed = true;
    const message = error instanceof Error ? error.message : String(error);
    ui.error(`[bench] FAILED: ${message}`);
    process.exitCode = 1;
  } finally {
    const shouldTeardown =
      output.teardownContainer === 'always' ||
      (output.teardownContainer === 'on-success' && !failed);
    if (manualCreated) {
      if (shouldTeardown) {
        try {
          await timer.run('destroy manual container', () => destroyContainer(manualName));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ui.error(`[bench] destroy manual failed: ${message}`);
          process.exitCode = 1;
        }
      } else {
        ui.error(`[bench] manual container retained at ${manualName}`);
      }
    }
    if (ansibleCreated) {
      if (shouldTeardown) {
        try {
          await timer.run('destroy ansible container', () => destroyContainer(ansibleName));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ui.error(`[bench] destroy ansible failed: ${message}`);
          process.exitCode = 1;
        }
      } else {
        ui.error(`[bench] ansible container retained at ${ansibleName}`);
      }
    }
    if (output.timing) {
      ui.log(timer.report());
    }
    if (shouldTeardown) {
      fs.rmSync(state.runDir, { recursive: true, force: true });
    } else {
      ui.error(`[bench] run artifacts retained at ${state.runDir}`);
    }
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exit(1);
});
