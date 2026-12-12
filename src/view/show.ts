import path from 'node:path';
import { hasLegacyJson } from '../core/paths.ts';
import { activeAdaptations } from '../core/adaptations.ts';
import { openStore, type Store } from '../core/store.ts';
import type { FeatureRow, PlannedTestOut } from '../core/types.ts';
import { PLUGIN_ROOT } from '../server/protocol.ts';
import { progressLine } from './progress.ts';
import { phaseLine, type RedBy, STAGE_LABEL } from '../core/vocabulary.ts';

function otherFeaturesLine(store: Store) {
  const others = store.features().filter(f => !f.current);
  return others.length ? [`其他功能：${others.map(f => `${f.id} ${f.name}（${f.stage === 'done' ? '已完成' : '未完成'}）`).join('、')}`] : [];
}

function decisionLines(store: Store, feature: FeatureRow) {
  const decisions = store.decisions(feature.id);
  return decisions.length ? ['', '## 決策題', ...decisions.map(d => `- ${d.id} ${d.question} → ${d.answer ?? '（未回答）'}`)] : [];
}

function latestDocLines(store: Store, feature: FeatureRow) {
  const latestByKind = new Map(store.docs(feature.id).map(d => [d.kind, d]));
  if (!latestByKind.size) return [];
  return ['', '## 各種類最新的臨時動議文件', ...[...latestByKind.values()].map(({ file, ...doc }) => `- ${file}：${JSON.stringify(doc)}`)];
}

function testLine(test: PlannedTestOut, redBy: RedBy) {
  const step = test.step;
  const marker = step?.completed_at ? '- [x]' : step ? '→ [ ]' : '- [ ]';
  const phase = step?.phase && !step.completed_at ? ` · ${phaseLine(step.phase, redBy)}` : '';
  const problem = step?.problem && !step.completed_at ? ` · ⚠ 等使用者調整：${JSON.parse(step.problem).title}` : '';
  return `${marker} ${test.name}（${test.id}）${phase}${problem}`;
}

// 每個主題只印最新一筆：那是現在要照著寫的；歷史留在 DB
// 每個 request 都要重讀、每次 compact 都重新注入：只印照著做需要的（主題、寫法、理由），原本的寫法留在 DB 與網頁
const TIDY_THRESHOLD = 15;
function adaptationLines(store: Store) {
  const active = activeAdaptations(store.adaptations(), store.current()?.id ?? null);
  if (!active.length) return [];
  const tidy = active.length > TIDY_THRESHOLD
    ? [`（共 ${active.length} 條，偏多：下一個 Task 交界時整理，見 forge skill 的「Keep the user's way short」）`] : [];
  return ['', '## 使用者的寫法（Maester 已照著調整，之後的測試與範例都照這個）', ...tidy,
    ...active.map(a => `- ${a.topic}：${a.user}${a.why ? `（因為 ${a.why}）` : ''}`)];
}

function planLines(store: Store, feature: FeatureRow) {
  const plan = store.plan(feature.id);
  if (!plan.length) return [];
  const redBy = store.redBy();
  return ['', `## Task（[x] 完成、→ 目前步驟；括號內是測試 id）· 紅燈測試：${redBy === 'user' ? '使用者自己寫（AI 只給名稱、行為與片段，不寫檔）' : 'AI 自動寫'}`,
    ...plan.flatMap(task => [`### Task ${task.id} — ${task.title}`, ...task.tests.map(t => testLine(t, redBy))])];
}

function openEventLines(store: Store, feature: FeatureRow) {
  const open = [...store.events(feature.id, 'processing'), ...store.events(feature.id, 'pending')];
  return open.length ? ['', '## 未完成的網頁事件', ...open.map(e => `- ${e.id} ${e.type}（${e.status === 'processing' ? '處理中' : '待處理'}）`)] : [];
}

export function openEventsReminder(repo: string): string {
  const store = openStore(repo);
  if (!store) return '';
  try {
    const feature = store.current();
    const lines = feature ? openEventLines(store, feature) : [];
    if (!lines.length) return '';
    return [`Maester：「${feature!.name}」有網頁事件在等 AI，網頁會鎖住直到處理完。先在背景執行 \`node "${path.join(PLUGIN_ROOT, 'bin/maester.mjs')}" wait\` 領取，照 state spec 處理後 \`maester done <事件 id>\`。`,
      ...lines.slice(2)].join('\n');
  } finally { store.close(); }
}

// PreCompact 的 stdout 是摘要指示：進度都在 maester.db，compact 後 hook 會重新注入，摘要只留 DB 裡沒有的
export function compactInstructions(repo: string): string {
  if (!progressLine(repo)) return '';
  return [
    '這個 session 在跑 Maester。會議決議、Task、測試、目前步驟與使用者的寫法都存在 .maester/maester.db，compact 後 hook 會重新注入目前步驟，摘要不必重述這些。',
    '摘要只保留：處理中的 Maester 事件 id 與還沒做完的動作、背景 maester wait 的 task id、使用者在終端交代但還沒寫進 maester 的要求、還沒 commit 的改動檔案。',
    '可以丟掉：council 各輪的辯論內容、讀過的程式碼、測試輸出、已完成步驟的細節。',
  ].join('\n');
}

// compact 不換 process，背景的 wait 還在；只要讓 AI 知道現在在哪一步、照哪個 skill
export function compactReminder(repo: string): string {
  const line = progressLine(repo), store = line ? openStore(repo) : null;
  if (!store) return '';
  try {
    const skill = store.current()?.stage === 'tdd' ? 'forge' : 'council';
    // 使用者的寫法優先於 skill 預設，摘要被告知不必重述，所以一定要在這裡補回
    return [`Maester：剛 compact 過，進度都在 maester.db。目前：${line}。照 ${skill} skill 繼續，需要細節時跑 \`maester show\`。背景的 \`maester wait\` 不受 compact 影響，還在跑就不要再開；已經結束才重新啟動。`,
      ...adaptationLines(store)].join('\n');
  } finally { store.close(); }
}

export function showText(repo: string): string {
  const store = openStore(repo);
  if (!store) return hasLegacyJson(repo) ? '這個 repo 還是舊的 json 紀錄，先執行 maester migrate。' : '這個 repo 還沒有 Maester 紀錄。';
  try {
    const feature = store.current();
    if (!feature) return '還沒有功能。';
    return [
      `# 功能 ${feature.id}：${feature.name}（${STAGE_LABEL[feature.stage]}）`,
      ...otherFeaturesLine(store),
      ...adaptationLines(store),
      '', `## 臨時動議：${feature.rt_state ?? '—'}${feature.scale ? ` · ${feature.scale}` : ''}`, feature.rt_note ?? '',
      ...decisionLines(store, feature),
      ...latestDocLines(store, feature),
      ...planLines(store, feature),
      ...openEventLines(store, feature),
    ].join('\n');
  } finally { store.close(); }
}
