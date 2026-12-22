// Command-line builders for the qualification seats: they call the dispatchers' own builders, so the flags cannot drift.
// Nothing here starts a process.
import { buildClaudeArgs } from './claude-dispatch.mjs';
import { buildCodexArgs } from './codex-dispatch.mjs';

// The one file a qualification seat writes, granted the way production grants a Preflight seat its findings file.
export const SEAT_FILE = 'findings.md';

export const CLAUDE_VARIANTS = Object.freeze(['V1', 'V2', 'V3', 'V4']);

/**
 * Claude Preflight seat (file output, no Bash, no web). settingsPath replaces the dispatcher's seat settings file
 * so a variant can merge extra rules; addDirs are extra repository folders (variant V4). The brief goes to stdin.
 */
export function buildClaudeSeatArgv({ model, effort = null, cwd = null, outDir, settingsPath, addDirs = [] }) {
  if (!model || !outDir || !settingsPath) throw new Error('model, outDir and settingsPath are required');
  const args = buildClaudeArgs({ model, effort, session: null, cwd, outDir, sourceDirs: addDirs, web: false, evidenceOnly: true, seatFile: SEAT_FILE });
  const at = args.indexOf('--settings');
  if (at < 0) throw new Error('the dispatcher no longer passes --settings; update seat-argv.mjs');
  args[at + 1] = settingsPath;
  return { command: 'claude', args, stdin: 'brief' };
}

/**
 * What each Claude variant changes around the base command line.
 * projectSettings: written to <cwd>/.claude/settings.json. settingsExtra: merged into the --settings file.
 */
export function claudeVariantPlan(variant, { repoDir = null } = {}) {
  const broadAllow = { permissions: { allow: ['Edit', 'Write'] } };
  switch (variant) {
    case 'V1': return { addDirs: [], projectSettings: null, settingsExtra: null, required: true };
    case 'V2': return { addDirs: [], projectSettings: broadAllow, settingsExtra: null, required: true };
    case 'V3': return { addDirs: [], projectSettings: null, settingsExtra: broadAllow, required: false };
    case 'V4':
      if (!repoDir) throw new Error('V4 needs repoDir');
      return { addDirs: [repoDir], projectSettings: null, settingsExtra: null, required: true };
    default: throw new Error(`unknown Claude variant ${variant}`);
  }
}

/**
 * Codex Preflight seat (final message): read-only sandbox, the dispatcher's overrides plus every MCP server off.
 * mcpOverrides are the mcp_servers.<name>.enabled=false entries; the brief goes to stdin.
 * permissionProfile: the seat runs under that Codex permission profile (`-p <name>` before `exec`, no sandbox flag), else read-only.
 */
export function buildCodexSeatArgv({ cd, model = null, effort = null, mcpOverrides = [], permissionProfile = null }) {
  if (!cd) throw new Error('cd is required');
  const args = buildCodexArgs({ cd, session: null, sandbox: permissionProfile === null ? 'read-only' : null, permissionProfile, skipGitRepoCheck: true, forceSkipGitCheck: false, model, effort, web: false, mcpOverrides });
  return { command: 'codex', args, stdin: 'brief' };
}

/**
 * A controller-run command under a profile: `codex sandbox -p <name> --permission-profile <name> -C <cwd> -- <command...>`.
 * Both flags are needed: -p layers <codex home>/<name>.config.toml, --permission-profile picks the profile inside it.
 */
export function buildCodexSandboxArgv({ profile, cwd, command }) {
  if (!profile || !cwd || !Array.isArray(command) || command.length === 0) throw new Error('profile, cwd and command are required');
  return { command: 'codex', args: ['sandbox', '-p', profile, '--permission-profile', profile, '-C', cwd, '--', ...command] };
}
