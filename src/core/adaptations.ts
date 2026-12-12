import { type Db, now } from './db.ts';
import { reject } from './errors.ts';
import { currentFeatureId } from './features.ts';
import type { AdaptationInput, AdaptationOut } from './types.ts';

// 使用者的寫法跟 Maester 不同時照使用者的，並留下歷史讓之後的 AI 讀懂他的思路。
// scope：repo 是開發習慣，跟著 repo；feature 是這個功能的決定，只在那個功能載入。replaces：合併掉的舊主題
export function adapt(db: Db, { topic, stage = null, test = null, maester, user, why = null, council = null, scope = 'repo', replaces = [], feature = null }: AdaptationInput = {}) {
  if (!topic || !maester || !user) reject('調整紀錄需要 topic、maester（原本的寫法）與 user（使用者的寫法）');
  if (council != null && !(Array.isArray(council) && council.every(c => c?.who && c?.text))) reject('council 要是 [{ who, text }]');
  if (scope !== 'repo' && scope !== 'feature') reject('scope 要是 repo 或 feature');
  if (!Array.isArray(replaces) || !replaces.every(t => typeof t === 'string' && t)) reject('replaces 要是主題的陣列');
  // 整理舊紀錄時，把舊功能的決定掛回原本的功能；平常記在目前功能
  const featureId = feature == null ? currentFeatureId(db) : Number(feature);
  if (feature != null && !db.get('SELECT 1 FROM features WHERE id = ?', featureId)) reject(`沒有功能 ${feature}`);
  const id = db.insert('INSERT INTO adaptations(topic, stage, feature_id, test_id, maester_way, user_way, why, council, created_at, scope, replaces) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    topic, stage, featureId, test == null ? null : Number(test), maester, user, why, council && JSON.stringify(council), now(), scope,
    replaces.length ? JSON.stringify(replaces) : null);
  return { adaptation: id };
}

// 目前該照的：每個主題的最新一筆，扣掉後來被合併掉的主題；功能的決定只留目前功能的
export function activeAdaptations(all: AdaptationOut[], featureId: number | null): AdaptationOut[] {
  const latest = new Map<string, AdaptationOut>();
  for (const a of all) {
    for (const topic of a.replaces) if (topic !== a.topic) latest.delete(topic);
    latest.delete(a.topic);
    latest.set(a.topic, a);
  }
  return [...latest.values()].filter(a => a.scope === 'repo' || a.feature === featureId);
}

export function readAdaptations(db: Db): AdaptationOut[] {
  return db.all<Omit<AdaptationOut, 'council' | 'replaces'> & { council: string | null; replaces: string | null }>(`SELECT id, topic, stage, feature_id feature, test_id test, maester_way maester, user_way user, why, council, created_at createdAt, scope, replaces
    FROM adaptations ORDER BY id`).map(a => ({ ...a, council: a.council ? JSON.parse(a.council) : null, replaces: a.replaces ? JSON.parse(a.replaces) : [] }));
}
