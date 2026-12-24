// Imported first by a test file that starts Codex seats: a Windows Codex seat writes its permission profile into the
// codex home, so the file gets a throwaway one and never the real one.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The long spelling: a short (8.3) codex home is denied under both spellings, two more lines in bounded cleanup output.
const home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'test-codex-home-')));
process.env.CODEX_HOME = home;
process.env.REVIEW_ICACLS = 'off';
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
