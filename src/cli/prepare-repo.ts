import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR_NAME, dataDir } from '../core/paths.ts';
import { addProject } from '../server/projects.ts';
import { settingsFile } from '../server/statusline.ts';

const EXCLUDE_ENTRY = `${DATA_DIR_NAME}/`;

const LOCAL_SETTINGS = '.claude/settings.local.json';

export function excludeFromGit(repo: string, entry = EXCLUDE_ENTRY) {
  const excludeFile = path.resolve(repo, execFileSync('git', ['-C', repo, 'rev-parse', '--git-path', 'info/exclude'], { encoding: 'utf8' }).trim());
  const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
  if (current.split('\n').includes(entry)) return;
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  fs.appendFileSync(excludeFile, `${current && !current.endsWith('\n') ? '\n' : ''}${entry}\n`);
}

// 使用者寫 green 時常超過 5 分鐘，5m 快取一過期就整段重寫（訂閱用戶預設已是 1h）；session 一長每個 request 都重讀
// 幾十萬 token，實測 context 到 200k 自動 compact 約省一半（scripts/token-report.ts）。使用者在任何一層設過就不動
const SESSION_DEFAULTS: [key: string, value: unknown, env: string][] = [
  ['promptCacheTtl', '1h', 'CLAUDE_CODE_PROMPT_CACHE_TTL'],
  ['autoCompactWindow', 200_000, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'],
];

function readJson(file: string): Record<string, unknown> | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null; }
}

export function applySessionDefaults(repo: string) {
  const file = path.join(repo, LOCAL_SETTINGS), settings = readJson(file);
  if (!settings) return;
  const layers = [settings, readJson(settingsFile()), readJson(path.join(repo, '.claude', 'settings.json'))];
  const missing = SESSION_DEFAULTS.filter(([key, , env]) => !process.env[env] && !layers.some(layer => layer && key in layer));
  if (!missing.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...settings, ...Object.fromEntries(missing.map(([key, value]) => [key, value])) }, null, 2) + '\n');
  excludeFromGit(repo, LOCAL_SETTINGS);
}

export function prepareRepo(repo: string) {
  fs.mkdirSync(dataDir(repo), { recursive: true });
  excludeFromGit(repo);
  addProject(repo);
}
