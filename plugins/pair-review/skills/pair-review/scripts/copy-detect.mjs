// Finds a skill installed twice on one machine for Codex: through a plugin and as a manual copy under ~/.agents/skills
// or ~/.codex/skills. Both would answer to the same command, so a review does not start until the user picks one.
import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';

const MANUAL_ROOTS = [['.agents', 'skills'], ['.codex', 'skills']];

async function skillDirIfNamed(dir, skill) {
  let text;
  try {
    text = await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8');
  } catch {
    return null;
  }
  const front = text.split(/^---\s*$/m)[1] ?? '';
  if (!new RegExp(`^name:\\s*${skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm').test(front)) return null;
  try {
    return await fs.realpath(dir);
  } catch {
    return dir;
  }
}

async function subdirs(dir) {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

// { plugin: [dir], manual: [dir] }: every copy of the skill under `home` whose SKILL.md names it.
export async function findCopies({ skill, home }) {
  const plugin = [];
  // <home>/.codex/plugins/cache/<marketplace>/<plugin>/<version>/skills/<skill>
  for (const market of await subdirs(path.join(home, '.codex', 'plugins', 'cache'))) {
    for (const pluginDir of await subdirs(market)) {
      for (const version of await subdirs(pluginDir)) {
        const found = await skillDirIfNamed(path.join(version, 'skills', skill), skill);
        if (found !== null) plugin.push(found);
      }
    }
  }
  const manual = [];
  for (const parts of MANUAL_ROOTS) {
    const found = await skillDirIfNamed(path.join(home, ...parts, skill), skill);
    if (found !== null) manual.push(found);
  }
  return { plugin: [...new Set(plugin)], manual: [...new Set(manual)] };
}

function real(p) {
  try {
    return realpathSync.native(p); // also expands Windows short names, as findCopies' fs.realpath does
  } catch {
    return path.resolve(p);
  }
}

const same = (a, b) => {
  const [x, y] = [real(a), real(b)];
  return process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

// null when nothing is wrong; else the text that stops the review. running: the skill folder of the scripts that are running.
export function duplicateCopyProblem(found, { running, useCopy = null }) {
  if (found.plugin.length === 0 || found.manual.length === 0) return null;
  const all = [...found.plugin, ...found.manual];
  const skill = path.basename(all[0]);
  const list = all.map((p) => `  ${found.plugin.includes(p) ? 'plugin' : 'manual'}: ${p}`).join('\n');
  if (useCopy !== null) {
    if (!all.some((p) => same(p, useCopy))) return `--use-copy ${useCopy} is not one of the copies found:\n${list}`;
    if (same(useCopy, running)) return null;
    return `--use-copy ${useCopy} is not the copy running this command (${running}); run the ready check from that copy's scripts folder, or drop --use-copy`;
  }
  return `${skill} is installed twice for Codex, so a review could run either copy:\n${list}\nPick one: remove the other, or rerun with --use-copy <path> naming the copy that runs this command (${running}).`;
}
