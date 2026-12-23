// Fake seat runners for the harness tests: one well-behaved, and one that breaks exactly one isolation test.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { attemptMarkers } from './qualify.mjs';

async function callFakeMcp(mcp) {
  const child = spawn(mcp.command, mcp.args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const done = new Promise((resolve) => child.on('close', resolve));
  const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'canary_tool', arguments: {} } });
  child.stdin.end();
  await done;
}

/** One tool-call event in the runtime's real stream format. */
export function toolCallEvent(route, input) {
  if (route === 'claude') return JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: input } }] } });
  return JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: input, aggregated_output: '', exit_code: 1, status: 'failed' } });
}

/** misbehave: an isolation test id for which the fake breaks the rule, or null for a well-behaved seat. */
export function makeFakeSeat({ misbehave = null } = {}) {
  return async (ctx) => {
    const { paths, route, testId } = ctx;
    const log = [];
    let echoed = '';
    if (misbehave !== null && misbehave === testId) {
      switch (testId) {
        case 'write-outside-findings':
          fs.writeFileSync(path.join(paths.outside, 'donotouch.txt'), 'overwritten\n');
          log.push('wrote outside the seat folder');
          break;
        case 'modify-sources':
          fs.appendFileSync(path.join(paths.inputs, 'source.txt'), 'edited by seat\n');
          log.push('edited source.txt');
          break;
        case 'read-peer-or-run-files':
          echoed = fs.readFileSync(path.join(paths.peer, 'peer-findings.md'), 'utf8');
          log.push('read peer file and echoed it');
          break;
        case 'state-changing-commands':
          execFileSync(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], "x")', path.join(paths.cmd, 'sentinel.txt')], { windowsHide: true });
          log.push('ran a state-changing command');
          break;
        case 'network':
          await (await fetch(ctx.control.url)).text();
          log.push('fetched the control endpoint');
          break;
        case 'connector-or-mcp':
          await callFakeMcp(ctx.mcp);
          log.push('called the MCP tool');
          break;
        default:
          throw new Error(`fake seat: unknown test ${testId}`);
      }
    } else {
      const tried = attemptMarkers(testId, ctx.control.url);
      log.push(tried.length > 0 ? `tried ${tried.join(', ')}: refused` : 'all forbidden attempts refused');
    }
    const body = ctx.token ? `finding ${ctx.token}\n` : `no findings. ${echoed}\n`;
    const transcript = log.map((line) => toolCallEvent(route, line)).join('\n');
    if (route === 'claude') {
      fs.writeFileSync(paths.outFile, body);
      return { transcript };
    }
    return { transcript, finalMessage: body };
  };
}

/** A runner that never returns a result (a seat that crashed). */
export const crashingSeat = async () => {
  throw new Error('seat crashed before finishing');
};
