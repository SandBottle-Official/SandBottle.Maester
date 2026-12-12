import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { applySessionDefaults } from '../src/cli/prepare-repo.ts';
import { cli, scenario } from './support/scenario.ts';

describe('Maester repo 的 session 預設：1 小時快取、context 到 200k 自動 compact', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'maester-defaults-'));
  const repo = path.join(home, 'repo');
  after(() => fs.rmSync(home, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
  const local = path.join(repo, '.claude', 'settings.local.json');
  const read = () => JSON.parse(fs.readFileSync(local, 'utf8'));
  const write = (file: string, value: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  beforeEach(() => {
    for (const file of [local, path.join(repo, '.claude', 'settings.json'), path.join(home, 'claude', 'settings.json')]) fs.rmSync(file, { force: true });
    delete process.env.CLAUDE_CODE_PROMPT_CACHE_TTL;
    delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  });

  test('都沒設過_寫入兩項並排除在git外_保留其他設定', () => {
    write(local, { permissions: { allow: ['Bash(ls)'] } });
    applySessionDefaults(repo);
    assert.deepEqual(read(), { permissions: { allow: ['Bash(ls)'] }, promptCacheTtl: '1h', autoCompactWindow: 200_000 });
    assert.equal(execFileSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }), '');
  });

  test('使用者在任何一層自己設過_那一項就不寫', () => {
    write(path.join(home, 'claude', 'settings.json'), { autoCompactWindow: 500_000 });
    write(path.join(repo, '.claude', 'settings.json'), { promptCacheTtl: '5m' });
    applySessionDefaults(repo);
    assert.equal(fs.existsSync(local), false);

    fs.rmSync(path.join(repo, '.claude', 'settings.json'));
    process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = '5m';
    applySessionDefaults(repo);
    assert.equal(fs.existsSync(local), false);
  });

  test('第一次在repo裡open_當下就寫入_不必等下一個session', () => {
    const S = scenario();
    const env = { ...process.env, CLAUDECODE: '1', MAESTER_PORT: '1', MAESTER_HOME: path.join(home, 'maester') };
    cli(S.repo, ['open'], undefined, env);
    assert.equal(JSON.parse(fs.readFileSync(path.join(S.repo, '.claude', 'settings.local.json'), 'utf8')).autoCompactWindow, 200_000);
  });

  test('local設定不是純JSON_不動它', () => {
    write(local, '{ // 註解\n}');
    applySessionDefaults(repo);
    assert.equal(fs.readFileSync(local, 'utf8'), '{ // 註解\n}');
  });
});

describe('compact 前：摘要不重述 maester.db 已有的進度', () => {
  test('TDD中_PreCompact給摘要指示_沒有功能時什麼都不印', () => {
    const S = scenario();
    assert.equal(S.run(['precompact', '--hook']).out, '');
    S.inTdd();
    const instructions = S.run(['precompact', '--hook']).out;
    assert.match(instructions, /maester\.db/);
    assert.match(instructions, /事件 id/);
    assert.ok(instructions.length < 10_000);
  });
});
