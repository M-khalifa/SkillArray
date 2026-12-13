// A separate review-run process for the dispatch-lock race tests: argv = scripts dir, run dir, hook dir, go file, mode (wait|start).
// It waits for the go file, then runs phase1 --wait or --start with a fake CLI dispatcher that logs each start to <hook>/dispatches.log.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , scriptsDir, runDir, hook, go, mode = 'wait', skill = 'cross-review'] = process.argv;
const { run } = await import(pathToFileURL(path.join(scriptsDir, 'review-run.mjs')).href);
const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end); };
const steps = (name, argv) => {
  if (name.endsWith('dispatch.mjs') && argv[0] === '--wait') return { status: 3, stdout: '', stderr: '' };
  if (name.endsWith('dispatch.mjs') && argv.includes('--detach')) {
    fs.appendFileSync(path.join(hook, 'dispatches.log'), `${name} ${process.pid}\n`);
    busy(150);
    const brief = argv[argv.indexOf('--brief') + 1];
    fs.writeFileSync(path.join(path.dirname(brief), 'result.json'), JSON.stringify({ status: 'running', startedAt: new Date().toISOString(), workerPid: null, by: process.pid }));
    return { status: 0, stdout: '', stderr: '' };
  }
  return { status: 0, stdout: '', stderr: '' };
};
while (!fs.existsSync(go)) busy(2);
let out = '';
const argv = mode === 'start' ? ['phase1', '--run-dir', runDir, '--start'] : ['phase1', '--run-dir', runDir, '--wait', '--max-wait', '1'];
const code = await run(argv, { stdout: { write: (c) => { out += c; } }, stderr: { write: () => {} }, steps, skill });
process.stdout.write(`${JSON.stringify({ pid: process.pid, code, out: out.trim().split('\n').slice(0, 3).join(' | ') })}\n`);
