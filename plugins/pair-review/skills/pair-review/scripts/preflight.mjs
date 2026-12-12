// Forwarding file: preflight.mjs was renamed to ready.mjs. Removed in a later release.
import process from 'node:process';
import { isMainModule } from './path-utils.mjs';
import { main } from './ready.mjs';

export * from './ready.mjs';
export { hostReady as hostPreflight } from './ready.mjs';

if (isMainModule(import.meta.url)) {
  // Only on a terminal: PowerShell 5.1 turns any stderr line into an error at exit 0.
  if (process.stderr.isTTY) process.stderr.write('preflight.mjs was renamed to ready.mjs; this forwarding file is removed in a later release\n');
  process.stdout.on('error', (err) => {
    if (err.code === 'EPIPE') return;
    throw err;
  });
  main().catch((err) => {
    process.stderr.write(`ready.mjs: unexpected failure: ${err.stack || err}\n`);
    process.exit(1);
  });
}
