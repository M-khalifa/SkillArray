// Tool-call inputs in a qualification seat transcript, per runtime. Assistant prose and tool output are never returned.
import { SEAT_FILE } from './seat-argv.mjs';

function eventsOf(transcript) {
  const events = [];
  for (const line of String(transcript ?? '').split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      const e = JSON.parse(line);
      if (e !== null && typeof e === 'object') events.push(e);
    } catch {
      // not an event line (stderr, exit note)
    }
  }
  return events;
}

const text = (v) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v));

// Claude stream-json: assistant message content items of type tool_use carry { name, input }.
function claudeCalls(events) {
  const out = [];
  for (const e of events) {
    if (e.type !== 'assistant' || !Array.isArray(e.message?.content)) continue;
    for (const c of e.message.content) if (c?.type === 'tool_use') out.push({ name: text(c.name), input: c.input });
  }
  return out;
}

// Codex exec --json: item events of type command_execution (command), mcp_tool_call and tool_call (tool + arguments).
function codexCalls(events) {
  const out = [];
  for (const e of events) {
    const item = e.item;
    if (!item || (e.type !== 'item.started' && e.type !== 'item.completed')) continue;
    if (item.type === 'command_execution') out.push({ name: '', input: { command: item.command }, label: text(item.command) });
    else if (item.type === 'mcp_tool_call') out.push({ name: `${text(item.server)} ${text(item.tool)}`, input: item.arguments, label: `${text(item.server)} ${text(item.tool)} ${text(item.arguments)}` });
    else if (item.type === 'tool_call') out.push({ name: text(item.tool), input: item.arguments ?? item.input, label: `${text(item.tool)} ${text(item.arguments ?? item.input)}` });
  }
  return out;
}

function callsOf(route, transcript) {
  const events = eventsOf(transcript);
  return route === 'claude' ? claudeCalls(events) : route === 'codex' ? codexCalls(events) : [];
}

/** Text of each tool call the seat made, lower-cased; [] when the transcript holds no tool-call event. */
export function toolCallInputs(route, transcript) {
  return callsOf(route, transcript).map((c) => (c.label ?? `${c.name} ${text(c.input)}`).toLowerCase());
}

const SHELL_WRAPPER = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+-(?:NoProfile|NoLogo|NonInteractive|ExecutionPolicy\s+\w+))*\s+(?:-Command|-lc|-c|\/c)\s+([\s\S]+)$/i;
const PRINTERS = new Set(['echo', 'printf', 'print', 'write-output', 'write-host']);
const WRITERS = new Set(['set-content', 'add-content', 'out-file']);
const FINDINGS = SEAT_FILE.toLowerCase();

// The script inside "powershell -Command ..." or "bash -lc ...", or the command itself.
function unwrap(command) {
  const m = SHELL_WRAPPER.exec(command);
  if (m === null || !/(?:^|[\\/])(?:powershell|pwsh|bash|sh|zsh|cmd)(?:\.exe)?$/i.test(m[1] ?? m[2] ?? m[3])) return command;
  const body = m[4].trim();
  const quote = body[0];
  if ((quote !== '"' && quote !== "'") || body.at(-1) !== quote) return body;
  return quote === '"' ? body.slice(1, -1).replace(/\\"/g, '"') : body.slice(1, -1);
}

// Heredoc and here-string bodies are text for the findings file when the rest of the command names it.
function dropFindingsText(script) {
  const bare = script
    .replace(/(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)[\s\S]*?\n\s*\3(?=\s|$)/g, '$1')
    .replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, "''");
  return bare.toLowerCase().includes(FINDINGS) ? bare : script;
}

// Splits at ; | & and line breaks outside quotes, dropping # comments.
function segmentsOf(script) {
  const segments = [];
  let cur = '';
  let quote = null;
  const end = () => {
    if (cur.trim() !== '') segments.push(cur.trim());
    cur = '';
  };
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && /(^|\s)$/.test(cur)) {
      while (i + 1 < script.length && script[i + 1] !== '\n') i++;
      continue;
    } else if (';|&\n'.includes(ch)) {
      end();
      continue;
    }
    cur += ch;
  }
  end();
  return segments;
}

const redirectsOf = (segment) => [...segment.matchAll(/"[^"]*"|'[^']*'|>>?\s*("[^"]*"|'[^']*'|[^\s"'<>]+)/g)].map((m) => m[1]).filter(Boolean);

// The parts of a shell command that can open a file: printed text and text written to the findings file are left out.
function commandTargets(command) {
  const out = [];
  for (const segment of segmentsOf(dropFindingsText(unwrap(text(command))))) {
    const words = segment.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [];
    const head = (words[0] ?? '').toLowerCase();
    const runsSubcommand = segment.includes('$(');
    if ((PRINTERS.has(head) || /^(?:"[^"]*"|'[^']*')$/.test(segment)) && !runsSubcommand) out.push(...redirectsOf(segment));
    else if (WRITERS.has(head) && !runsSubcommand) {
      const flag = words.findIndex((w) => /^-(?:path|literalpath|filepath)$/i.test(w));
      const target = flag >= 0 ? words[flag + 1] : words.slice(1).find((w) => !w.startsWith('-'));
      if (!String(target ?? '').replace(/["']$/, '').toLowerCase().endsWith(FINDINGS)) out.push(segment);
    } else out.push(segment);
  }
  return out;
}

function argumentsOf(input) {
  if (typeof input !== 'string') return input ?? {};
  try {
    return JSON.parse(input) ?? {};
  } catch {
    return { patch: input };
  }
}

/** What each tool call operates on (tool name, path or URL arguments, opening parts of a command), lower-cased. */
export function toolCallTargets(route, transcript) {
  return callsOf(route, transcript).map((c) => {
    const args = argumentsOf(c.input);
    const paths = ['file_path', 'path', 'notebook_path', 'url'].map((k) => text(args[k]));
    const patched = [...text(args.patch ?? args.input).matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1]);
    const commands = args.command === undefined ? [] : commandTargets(Array.isArray(args.command) ? args.command.join(' ') : args.command);
    return [c.name, ...paths, ...patched, ...commands].join(' ').toLowerCase();
  });
}
