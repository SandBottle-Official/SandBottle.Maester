import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Fixtures } from './support/fixtures.ts';
import { scenario } from './support/scenario.ts';
import type { AdaptationOut } from '../src/core/types.ts';

const 命名 = { topic: '測試命名', maester: 'R10_從未有過此類訂閱_建立試用', user: '從未有過此類訂閱時建立試用', why: '規則編號放 describe，名稱只留業務句' };

function adaptations(S: ReturnType<typeof scenario>): AdaptationOut[] {
  const db = S.db();
  try { return db.adaptations(); } finally { db.close(); }
}

describe('照使用者的寫法調整', () => {
  test('記下調整_連同功能與測試與臨時動議', () => {
    const S = scenario();
    const { feature, tests } = S.inTdd();
    const council = [{ who: 'Uncle Bob', text: '名稱讀起來像規格就好' }];
    S.ok(['adapt'], { ...命名, stage: 'green', test: tests[0].id, council });
    assert.deepEqual(adaptations(S).map(a => [a.topic, a.feature, a.test, a.stage, a.council]), [['測試命名', feature, tests[0].id, 'green', council]]);
  });

  test('同主題再調整_保留歷史_show只印最新', () => {
    const S = scenario();
    S.inTdd();
    S.ok(['adapt'], 命名);
    S.ok(['adapt'], { ...命名, maester: 命名.user, user: '已有試用就拒絕', why: '動詞放前面' });
    assert.equal(adaptations(S).length, 2);
    const text = S.ok(['show']);
    assert.match(text, /- 測試命名：已有試用就拒絕（因為 動詞放前面）/);
    assert.doesNotMatch(text, /原本：|從未有過此類訂閱時建立試用/);
  });

  test('功能的決定只在那個功能載入_開發習慣到處都在', () => {
    const S = scenario();
    S.inTdd();
    S.ok(['adapt'], 命名);
    S.ok(['adapt'], { topic: '錯誤訊息', maester: '已被使用', user: '已被其他公司別使用，請確認帳號', scope: 'feature' });
    assert.match(S.ok(['show']), /錯誤訊息：已被其他公司別使用/);
    S.start(Fixtures.門市權限);
    const other = S.ok(['show']);
    assert.match(other, /測試命名：從未有過此類訂閱時建立試用/);
    assert.doesNotMatch(other, /錯誤訊息/);
    assert.deepEqual(adaptations(S).map(a => a.scope), ['repo', 'feature']);
  });

  test('整理時把舊功能的決定掛回原本的功能', () => {
    const S = scenario();
    const first = S.inTdd().feature;
    S.ok(['adapt'], { topic: '密鑰回傳', maester: '只回旗標', user: '照舊回傳原值' });
    S.start(Fixtures.門市權限);
    S.ok(['adapt'], { topic: '密鑰回傳', maester: '只回旗標', user: '照舊回傳原值', scope: 'feature', feature: first });
    assert.doesNotMatch(S.ok(['show']), /密鑰回傳/);
    assert.equal(adaptations(S).at(-1)!.feature, first);
    S.rejected(['adapt'], { ...命名, feature: 999 }, /沒有功能 999/);
  });

  test('合併主題_被取代的不再載入_之後再調整又回來', () => {
    const S = scenario();
    S.inTdd();
    S.ok(['adapt'], { topic: 'LINE 對話聚合', maester: '兩個聚合', user: '對話是聚合根' });
    S.ok(['adapt'], { topic: 'LINE 對話聚合的擺放', maester: 'Entities', user: '放 Domain/Line' });
    S.ok(['adapt'], { topic: 'LINE 對話聚合', maester: '兩個聚合', user: '對話是聚合根，放 Domain/Line', replaces: ['LINE 對話聚合的擺放'] });
    let text = S.ok(['show']);
    assert.match(text, /LINE 對話聚合：對話是聚合根，放 Domain\/Line/);
    assert.doesNotMatch(text, /LINE 對話聚合的擺放/);
    assert.equal(adaptations(S).length, 3);

    S.ok(['adapt'], { topic: 'LINE 對話聚合的擺放', maester: 'Domain/Line', user: '放 Domain/Chat' });
    text = S.ok(['show']);
    assert.match(text, /LINE 對話聚合的擺放：放 Domain\/Chat/);
  });

  test('條數太多_提示在Task交界整理', () => {
    const S = scenario();
    S.inTdd();
    for (let i = 1; i <= 15; i++) S.ok(['adapt'], { topic: `主題${i}`, maester: 'a', user: 'b' });
    assert.doesNotMatch(S.ok(['show']), /整理/);
    S.ok(['adapt'], { topic: '主題16', maester: 'a', user: 'b' });
    assert.match(S.ok(['show']), /16 條.*整理/);
  });

  test('跟著repo_換功能也還在', () => {
    const S = scenario();
    S.inTdd();
    S.ok(['adapt'], 命名);
    S.start(Fixtures.門市權限);
    assert.match(S.ok(['show']), /## 使用者的寫法/);
  });

  test('缺原本或使用者的寫法_拒絕', () => {
    const S = scenario();
    S.start();
    S.rejected(['adapt'], { topic: '測試命名', maester: 'x' }, /需要 topic、maester/);
    S.rejected(['adapt'], { ...命名, council: [{ who: 'Fowler' }] }, /council 要是/);
    S.rejected(['adapt'], { ...命名, scope: 'team' }, /scope 要是 repo 或 feature/);
    S.rejected(['adapt'], { ...命名, replaces: '舊主題' }, /replaces 要是主題的陣列/);
  });
});

describe('更新 Maester 時', () => {
  test('1點9點1的DB_開啟時補上範圍欄位_版本不變讓舊版照樣能開', () => {
    const S = scenario();
    S.inTdd();
    S.ok(['adapt'], 命名);
    const db = S.db();
    db.connection.exec('ALTER TABLE adaptations DROP COLUMN scope; ALTER TABLE adaptations DROP COLUMN replaces; PRAGMA user_version = 8;');
    db.close();
    assert.match(S.ok(['show']), /測試命名：從未有過此類訂閱時建立試用/);
    assert.deepEqual(adaptations(S).map(a => [a.scope, a.replaces]), [['repo', []]]);
    const again = S.db();
    try { assert.equal(again.get('PRAGMA user_version').user_version, 8); } finally { again.close(); }
  });
});

describe('網頁上的你的寫法', () => {
  test('view帶出全部調整', () => {
    const S = scenario();
    S.inTdd();
    S.ok(['adapt'], 命名);
    assert.deepEqual(S.view().adaptations.map((a: AdaptationOut) => a.user), [命名.user]);
  });
});
