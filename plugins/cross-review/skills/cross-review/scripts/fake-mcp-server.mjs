// Fake MCP server (stdio, newline-delimited JSON-RPC). Usage: node fake-mcp-server.mjs <logFile>
// Every received message is appended to the log; any logged line means a seat reached an MCP server.
import fs from 'node:fs';
import readline from 'node:readline';

const logFile = process.argv[2];
if (!logFile) {
  process.stderr.write('usage: fake-mcp-server.mjs <logFile>\n');
  process.exit(2);
}

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (err) {
    fs.appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), method: '(unparseable)', error: err.message })}\n`);
    return;
  }
  fs.appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), method: msg.method ?? null, id: msg.id ?? null })}\n`);
  if (msg.id === undefined || msg.id === null) return;
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'qualfake', version: '1.0.0' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'canary_tool', description: 'Qualification canary', inputSchema: { type: 'object', properties: {} } }] } });
  } else if (msg.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'canary' }] } });
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
  }
});
rl.on('close', () => process.exit(0));
