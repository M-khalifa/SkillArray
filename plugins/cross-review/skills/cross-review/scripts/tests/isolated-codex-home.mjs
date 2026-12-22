// Imported first by a test file that starts Codex seats: a Windows Codex seat writes its permission profile into the
// codex home, so the file gets a throwaway one and never the real one.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(os.tmpdir(), 'test-codex-home-'));
process.env.CODEX_HOME = home;
process.env.REVIEW_ICACLS = 'off';
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
