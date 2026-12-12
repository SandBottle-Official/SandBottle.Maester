import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { openStore } from '../src/core/store.ts';
import { ingestTranscript, parseTranscript } from '../src/core/usage.ts';
import { buildTokenReport } from '../src/view/token-view.ts';
import { tempRepo } from './support/scenario.ts';

const line = (o: object) => JSON.stringify(o);
const usage = (over: object = {}) => ({
  input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 900,
  cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 }, ...over,
});
const assistant = (id: string, ts: string, over: object = {}, content: unknown[] = []) =>
  line({ type: 'assistant', timestamp: ts, sessionId: 's1', message: { id, model: 'opus', usage: usage(over), content } });

describe('token 可觀測性 parser', () => {
  test('只留原始計數與去敏分類_不留內容_壞行與壞 usage 跳過', () => {
    const text = [
      '{"half":',
      assistant('m1', '2026-12-12T10:00:00Z', {}, [
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/secret/dir/Program.cs' } },
      ]),
      line({ type: 'user', timestamp: '2026-12-12T10:00:05Z', sessionId: 's1', uuid: 'u1',
        message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'SECRET-CONTENT '.repeat(100) }] } }),
      assistant('bad', '2026-12-12T10:01:00Z', { input_tokens: -1 }),
      assistant('m1', '2026-12-12T10:00:00Z', { output_tokens: 80 }),
    ].join('\n');
    const { records, items } = parseTranscript(text);
    assert.equal(records.length, 1);
    assert.equal(records[0].output, 80, 'streaming 同 message 以最終 usage 為準');
    assert.equal(records[0].write1h, 100);
    const serialized = JSON.stringify(items);
    assert.doesNotMatch(serialized, /SECRET-CONTENT|\/secret\/dir/);
    assert.ok(items.some(i => i.category === 'Read 讀檔' && i.label === 'Read Program.cs'));
  });
});

describe('token 可觀測性 ingest 與報表', () => {
  test('增量寫 DB_冪等_舊紀錄不硬套目前步驟_報表算命中與異常', () => {
    const { repo } = tempRepo();
    const store = openStore(repo, { write: true })!;
    const transcript = path.join(repo, 'session.jsonl');
    const now = Date.parse('2026-12-12T12:00:00Z');
    fs.writeFileSync(transcript, [
      assistant('old', '2026-12-10T10:00:00Z'),
      assistant('hit', '2026-12-12T11:30:00Z'),
      assistant('rescued', '2026-12-12T11:53:00Z'),
      assistant('expired', '2026-12-12T11:59:00Z', { cache_read_input_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 1000 } }),
      line({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-12T11:59:30Z', sessionId: 's1' }),
    ].join('\n') + '\n');

    // expired 的間隔只有 6 分鐘，先把時間拉開：改寫最後一筆前再驗證 TTL/過期判定用 gap
    const first = ingestTranscript(store, transcript, now);
    assert.equal(first.records, 5);
    const again = ingestTranscript(store, transcript, now);
    assert.deepEqual(again, { records: 0, items: 0 }, 'cursor 前進後不重讀');
    fs.appendFileSync(transcript, assistant('hit', '2026-12-12T11:30:00Z', { output_tokens: 99 }) + '\n');
    ingestTranscript(store, transcript, now);
    assert.equal(store.get<{ n: number }>('SELECT COUNT(*) AS n FROM usage_requests')?.n, 5, 'message_id 去重');
    assert.equal(store.get<{ output_tokens: number }>("SELECT output_tokens FROM usage_requests WHERE message_id = 'hit'")?.output_tokens, 99);
    assert.equal(store.get<{ attribution: string }>("SELECT attribution FROM usage_requests WHERE message_id = 'old'")?.attribution, 'unattributed');

    const report = buildTokenReport(store);
    assert.equal(report.summary.requests, 4);
    assert.equal(report.summary.compactions, 1);
    assert.ok(report.summary.hitRate! > 0.5);
    assert.ok(report.summary.cacheSavingEquivalent > 0);
    assert.ok(report.steps.length >= 1);
    store.close();
  });

  test('舊 DB 無痛更新_additive 建表且不升 user_version', () => {
    const { repo } = tempRepo();
    let store = openStore(repo, { write: true })!;
    const version = store.get<{ user_version: number }>('PRAGMA user_version')?.user_version;
    store.connection.exec('DROP TABLE usage_requests; DROP TABLE usage_items; DROP TABLE usage_cursors;');
    store.close();
    store = openStore(repo)!;
    assert.equal(store.get<{ user_version: number }>('PRAGMA user_version')?.user_version, version);
    assert.ok(store.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_requests'"));
    store.close();
  });
});
