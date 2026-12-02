import { ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { AddressInfo, createServer } from 'node:net';
import { join, resolve } from 'node:path';

/**
 * Runs the real Device Agent (the Go program in apps/agent) for integration
 * tests: built once, enrolled over the node's mutual-TLS port, then started as
 * a separate process whose status is read from its local status endpoint.
 */
const agentDir = resolve(__dirname, '../../agent');
const binary = join(agentDir, 'dist', process.platform === 'win32' ? 'lims-agent.exe' : 'lims-agent');
let built = false;

export function buildAgent(): string {
  if (!built) {
    execFileSync(process.execPath, [join(agentDir, 'scripts', 'go.mjs'), 'bin'], { stdio: 'pipe' });
    built = true;
  }
  return binary;
}

/** Asynchronous on purpose: the branch server answering the enrolment runs in this same process. */
export function enrollAgent(nodeUrl: string, code: string, dataDir: string): Promise<string> {
  const bin = buildAgent();
  return new Promise((done, fail) => execFile(bin, ['enroll', '-node', nodeUrl, '-code', code, '-data', dataDir], { encoding: 'utf8', timeout: 30_000 }, (err, out, errOut) => (err ? fail(new Error(`${err.message}\n${errOut}`)) : done(out))));
}

export const freePort = () => new Promise<number>((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as AddressInfo).port;
    s.close(() => done(p));
  });
});

export interface AgentStatus {
  analyzers: { code: string; connected: boolean; messages: number; errors: number; last_error: string | null }[];
  queued: number;
  delivered: number;
  last_error: string | null;
  printed: number;
}

export interface RunningAgent {
  status(): Promise<AgentStatus>;
  stop(): Promise<void>;
  log: string[];
}

/** Starts `lims-agent run` with this configuration (data_dir must already be enrolled). */
export async function startAgent(config: Record<string, unknown> & { data_dir: string }): Promise<RunningAgent> {
  const statusPort = await freePort();
  mkdirSync(config.data_dir, { recursive: true });
  const file = join(config.data_dir, 'agent.json');
  writeFileSync(file, JSON.stringify({ ...config, status_addr: `127.0.0.1:${statusPort}` }, null, 2));
  const log: string[] = [];
  const proc: ChildProcess = spawn(buildAgent(), ['run', '-config', file], { stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout!.on('data', (d) => log.push(String(d)));
  proc.stderr!.on('data', (d) => log.push(String(d)));
  let exited = false;
  proc.once('exit', () => (exited = true));
  const status = async (): Promise<AgentStatus> => (await fetch(`http://127.0.0.1:${statusPort}/status`)).json() as Promise<AgentStatus>;
  const until = Date.now() + 15_000;
  for (;;) {
    if (exited) throw new Error(`the agent exited: ${log.join('')}`);
    try {
      await status();
      break;
    } catch {
      if (Date.now() > until) throw new Error(`the agent did not start: ${log.join('')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return {
    status,
    log,
    stop: () => new Promise<void>((done) => {
      if (exited) return done();
      proc.once('exit', () => done());
      // Windows has no SIGTERM for console programs: a kill there is an abrupt stop, which the spool must survive anyway.
      proc.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
    }),
  };
}
