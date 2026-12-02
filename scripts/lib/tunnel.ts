import * as net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import type { RunState } from './target.ts';

/**
 * Workstation-side scripts reach loopback-only services on the target exactly
 * the way an operator would against prod: over SSH port-forwards. Services
 * stay bound to 127.0.0.1 on the target — nothing in the deploy is loosened
 * for tests.
 */
export interface SshTunnelOptions {
  /** Target-side loopback ports to expose on a free local port each (-L). */
  readonly forward: readonly number[];
  /**
   * Target-side loopback ports that connect back to a workstation port (-R),
   * e.g. a test SMTP sink the target's services deliver to.
   */
  readonly reverse?: ReadonlyArray<{ readonly remotePort: number; readonly localPort: number }>;
  readonly timeoutMs?: number;
}

export interface SshTunnel {
  readonly process: ChildProcess;
  /** Local port for each forwarded target port. */
  localPort(remotePort: number): number;
  close(): void;
}

/** Grabs a free local port (bind to :0, read it back, release it). */
export async function allocateLocalPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address == null || typeof address === 'string') {
        server.close();
        reject(new Error('could not allocate local tunnel port'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
    server.once('error', reject);
  });
}

async function canConnect(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

export async function openSshTunnel(
  state: RunState,
  ip: string,
  options: SshTunnelOptions,
): Promise<SshTunnel> {
  if (options.forward.length === 0) {
    throw new Error('openSshTunnel needs at least one forwarded port');
  }
  const ports = new Map<number, number>();
  for (const remotePort of options.forward) {
    ports.set(remotePort, await allocateLocalPort());
  }

  const args = ['-N'];
  for (const [remotePort, localPort] of ports) {
    args.push('-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`);
  }
  for (const { remotePort, localPort } of options.reverse ?? []) {
    args.push('-R', `127.0.0.1:${remotePort}:127.0.0.1:${localPort}`);
  }
  args.push(
    '-i', state.keyPath,
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'ExitOnForwardFailure=yes',
    `ubuntu@${ip}`,
  );

  const tunnel = spawn('ssh', args, { stdio: 'ignore' });
  let exitCode: number | null = null;
  tunnel.once('exit', (code) => {
    exitCode = code ?? -1;
  });

  const handle: SshTunnel = {
    process: tunnel,
    localPort(remotePort: number): number {
      const port = ports.get(remotePort);
      if (port == null) {
        throw new Error(`port ${remotePort} is not forwarded by this tunnel`);
      }
      return port;
    },
    close(): void {
      tunnel.kill();
    },
  };

  // ssh binds every -L listener (and, with ExitOnForwardFailure, every -R
  // listener) before it settles, so all local ports answering = tunnel up.
  const timeoutMs = options.timeoutMs ?? 30000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exitCode != null) {
      throw new Error(`SSH tunnel exited early (code ${exitCode})`);
    }
    const results = await Promise.all([...ports.values()].map((port) => canConnect(port)));
    if (results.every(Boolean)) {
      return handle;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  tunnel.kill();
  throw new Error(`SSH tunnel did not open within ${Math.round(timeoutMs / 1000)}s`);
}
