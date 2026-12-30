/**
 * The whole system from source: one API and two workers. Whatever dies is started
 * again, which is what Docker does in docker-compose.yml.
 *
 *   npm run infra && npm run demo
 */
import { type ChildProcess, spawn } from 'node:child_process';

const running = new Set<ChildProcess>();
let stopping = false;

function run(entry: string): void {
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    stdio: 'inherit',
    env: { JOB_LOCK_MS: '5000', ...process.env },
  });
  const startedAt = Date.now();
  running.add(child);
  child.on('exit', (code, signal) => {
    running.delete(child);
    if (stopping) return;
    if (code && Date.now() - startedAt < 5_000) {
      console.error(`${entry} cannot start, see above. Is "npm run infra" done, is the port free?`);
      process.exitCode = code;
      return stop('SIGTERM');
    }
    console.log(`${entry} stopped (${signal ?? code}), starting it again`);
    setTimeout(() => run(entry), 500);
  });
}

function stop(signal: NodeJS.Signals): void {
  stopping = true;
  for (const child of running) child.kill(signal);
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);

run('src/api.ts');
run('src/worker.ts');
run('src/worker.ts');
