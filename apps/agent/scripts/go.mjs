// Runs the Go toolchain for the Device Agent: `go` from PATH, or GO_BIN, or the
// copy in .tools/go at the repository root (see README). `cross` builds the
// Windows and Linux binaries into dist/.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const agentDir = resolve(here, '..');
const repo = resolve(agentDir, '../..');

export function goBinary() {
  if (process.env.GO_BIN) return process.env.GO_BIN;
  const local = join(repo, '.tools', 'go', 'bin', process.platform === 'win32' ? 'go.exe' : 'go');
  if (existsSync(local)) return local;
  return 'go';
}

const env = { ...process.env, GOTOOLCHAIN: 'local' };
if (existsSync(join(repo, '.tools', 'go'))) {
  env.GOPATH ??= join(repo, '.tools', 'gopath');
  env.GOCACHE ??= join(repo, '.tools', 'gocache');
}

function go(args, extraEnv = {}) {
  const r = spawnSync(goBinary(), args, { cwd: agentDir, stdio: 'inherit', env: { ...env, ...extraEnv } });
  if (r.error) {
    console.error(`Go was not found (${r.error.message}). Install Go 1.23+, or set GO_BIN.`);
    process.exit(1);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const [cmd, ...rest] = process.argv.slice(2);
mkdirSync(join(agentDir, 'dist'), { recursive: true });
if (cmd === 'bin') {
  // This machine's binary: dist/lims-agent(.exe); the tests run it.
  go(['build', '-trimpath', '-ldflags=-s', '-o', join('dist', process.platform === 'win32' ? 'lims-agent.exe' : 'lims-agent'), '.']);
} else if (cmd === 'cross') {
  for (const [goos, goarch, name] of [['windows', 'amd64', 'lims-agent-windows-amd64.exe'], ['linux', 'amd64', 'lims-agent-linux-amd64'], ['linux', 'arm64', 'lims-agent-linux-arm64']]) {
    go(['build', '-trimpath', '-ldflags=-s', '-o', join('dist', name), '.'], { GOOS: goos, GOARCH: goarch, CGO_ENABLED: '0' });
  }
} else {
  go([cmd, ...rest], { CGO_ENABLED: '0' });
}
