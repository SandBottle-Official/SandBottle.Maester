import type { Db } from '../core/db.ts';
import { equivalentCost, TOKEN_RATES } from '../core/usage.ts';

// 讀取時才算衍生數字：DB 只存原始計數，公式改版時歷史可重算。
// 實測（cache read/write、compact 時間）、等價換算、反事實估計（TTL、compact 節省）分開標示。

type Row = {
  message_id: string; session_id: string | null; ts: string; model: string | null;
  input_tokens: number; output_tokens: number; cache_read_tokens: number;
  cache_write_5m: number; cache_write_1h: number; is_sidechain: number; kind: string;
  feature_id: number | null; test_id: number | null; phase: string | null;
  event_id: string | null; attribution: string;
  feature_name: string | null; task_code: string | null; test_name: string | null; event_type: string | null;
};
type ItemRow = { ts: string; category: string; label: string; tokens: number };

const FIVE_MIN = 5 * 60_000, ONE_HOUR = 60 * 60_000;
const SUMMARY_TOKENS = 6_000, STATE_TOKENS = 45_000, COMPACT_WINDOW = 200_000;

const contextOf = (r: Row) => r.input_tokens + r.cache_read_tokens + r.cache_write_5m + r.cache_write_1h;
const costOf = (r: Row) => equivalentCost({
  input: r.input_tokens, output: r.output_tokens, cacheRead: r.cache_read_tokens,
  write5m: r.cache_write_5m, write1h: r.cache_write_1h,
});
const hitRate = (read: number, context: number) => context ? read / context : null;

export function buildTokenReport(db: Db, featureId?: number | null) {
  const rows = db.all<Row>(`SELECT u.*, f.name AS feature_name, t.code AS task_code, te.name AS test_name, e.type AS event_type
    FROM usage_requests u
    LEFT JOIN features f ON f.id = u.feature_id
    LEFT JOIN tests te ON te.id = u.test_id
    LEFT JOIN tasks t ON t.id = te.task_id
    LEFT JOIN events e ON e.id = u.event_id
    ${featureId ? 'WHERE u.feature_id = ?' : ''}
    ORDER BY u.ts, u.message_id`, ...(featureId ? [featureId] : []));
  const items = db.all<ItemRow>('SELECT ts, category, label, tokens FROM usage_items ORDER BY ts');
  const main = rows.filter(r => !r.is_sidechain && r.kind === 'request');
  const side = rows.filter(r => r.is_sidechain && r.kind === 'request');
  const compacts = rows.filter(r => r.kind === 'compact');

  let actual = 0, as5m = 0, cacheRead = 0, cacheWrite = 0, contextSum = 0, peak = 0;
  let ttlRescued = 0, expired = 0;
  const requests = main.map((r, i) => {
    const gapMs = i ? Date.parse(r.ts) - Date.parse(main[i - 1].ts) : 0;
    const write = r.cache_write_5m + r.cache_write_1h;
    const context = contextOf(r);
    const cost = costOf(r);
    actual += cost;
    cacheRead += r.cache_read_tokens;
    cacheWrite += write;
    contextSum += context;
    peak = Math.max(peak, context);
    const base = r.input_tokens * TOKEN_RATES.input + r.output_tokens * TOKEN_RATES.output;
    as5m += base + (gapMs > FIVE_MIN
      ? (r.cache_read_tokens + write) * TOKEN_RATES.write5m
      : write * TOKEN_RATES.write5m + r.cache_read_tokens * TOKEN_RATES.read);
    const rescued = gapMs > FIVE_MIN && gapMs <= ONE_HOUR && r.cache_read_tokens > 0;
    const isExpired = gapMs > ONE_HOUR && write > 0 && (hitRate(r.cache_read_tokens, context) ?? 0) < 0.5;
    if (rescued) ttlRescued++;
    if (isExpired) expired++;
    return {
      at: r.ts, model: r.model, gapMs, input: r.input_tokens, output: r.output_tokens,
      cacheRead: r.cache_read_tokens, write5m: r.cache_write_5m, write1h: r.cache_write_1h,
      context, cost: Math.round(cost), hitRate: hitRate(r.cache_read_tokens, context),
      kind: isExpired ? 'expired' : rescued ? 'ttl-rescued' : r.cache_read_tokens > 0 ? 'hit' : 'write',
      featureId: r.feature_id, testId: r.test_id, phase: r.phase, event: r.event_type,
    };
  });
  const subagentCost = side.reduce((n, r) => n + costOf(r), 0);

  // auto-compact 反事實：沿用 token-report 的模擬（摘要＋重寫新前綴的成本要扣掉）
  const compactSaving = (() => {
    if (!main.length) return 0;
    const fresh = contextOf(main[0]) + SUMMARY_TOKENS + STATE_TOKENS;
    let saved = 0, base = 0;
    for (const r of main) {
      const context = contextOf(r);
      if (context < base) base = 0;
      const simulated = context - base;
      if (simulated > COMPACT_WINDOW) {
        saved -= simulated * TOKEN_RATES.read + SUMMARY_TOKENS * TOKEN_RATES.output + fresh * TOKEN_RATES.write1h;
        base = context - fresh;
      }
      if (!base) continue;
      saved += Math.min(base, r.cache_read_tokens) * TOKEN_RATES.read
        + Math.max(0, base - r.cache_read_tokens) * TOKEN_RATES.write1h;
    }
    return Math.max(0, Math.round(saved));
  })();

  // 每一步：同歸屬的連續 request 合併；沒歸屬的用 session 分組，標示推測／未歸屬
  const steps: any[] = [];
  for (const r of main) {
    const key = [r.feature_id ?? '', r.test_id ?? '', r.phase ?? '', r.event_id ?? '', r.session_id ?? ''].join('|');
    const last = steps[steps.length - 1];
    const step = last?.key === key ? last : null;
    const target = step ?? {
      key, at: r.ts, requests: 0, cost: 0, cacheRead: 0, context: 0, output: 0,
      feature: r.feature_name, task: r.task_code, test: r.test_name, phase: r.phase,
      event: r.event_type, attribution: r.attribution,
      label: r.task_code ? `Task ${r.task_code}${r.test_name ? ` · ${r.test_name}` : ''}${r.phase ? ` · ${r.phase}` : ''}`
        : r.feature_name ? `${r.feature_name}${r.event_type ? ` · ${r.event_type}` : ''}`
        : '未歸屬（更新前的歷史或回填）',
    };
    if (!step) steps.push(target);
    target.requests++;
    target.cost += costOf(r);
    target.cacheRead += r.cache_read_tokens;
    target.context += contextOf(r);
    target.output += r.output_tokens;
  }
  for (const s of steps) {
    s.cost = Math.round(s.cost);
    s.hitRate = hitRate(s.cacheRead, s.context);
    s.cacheSaving = Math.round(s.cacheRead * (TOKEN_RATES.input - TOKEN_RATES.read));
    delete s.key; delete s.context;
  }

  // 消耗熱點：內容 × 之後被重讀的 request 數（到下一次 compact 為止）
  const compactTimes = compacts.map(c => Date.parse(c.ts));
  const carriedOf = (item: ItemRow) => {
    const at = Date.parse(item.ts);
    const end = compactTimes.find(t => t > at) ?? Infinity;
    return main.filter(r => Date.parse(r.ts) > at && Date.parse(r.ts) < end).length;
  };
  const byCategory = new Map<string, { category: string; count: number; tokens: number; carried: number }>();
  for (const item of items) {
    const entry = byCategory.get(item.category) ?? { category: item.category, count: 0, tokens: 0, carried: 0 };
    entry.count++;
    entry.tokens += item.tokens;
    entry.carried += item.tokens * carriedOf(item);
    byCategory.set(item.category, entry);
  }
  const categories = [...byCategory.values()].sort((a, b) => b.carried - a.carried);
  const carriedSum = categories.reduce((n, c) => n + c.carried, 0) || 1;
  for (const c of categories) (c as any).share = c.carried / carriedSum;

  // 異常：哪裡多消耗了，要能下鑽到時間與步驟
  const anomalies: any[] = [];
  requests.forEach((r, i) => {
    if (r.kind === 'expired') anomalies.push({
      at: r.at, kind: 'cache-expired', impact: Math.round((r.write5m + r.write1h) * TOKEN_RATES.write1h),
      detail: `閒置 ${Math.round(r.gapMs / 60000)} 分鐘，快取過期重寫 ${(r.write5m + r.write1h).toLocaleString()} tokens`,
    });
    if (i && r.context - requests[i - 1].context > 30_000) anomalies.push({
      at: r.at, kind: 'context-jump', impact: r.context - requests[i - 1].context,
      detail: `context 一次增加 ${(r.context - requests[i - 1].context).toLocaleString()} tokens`,
    });
  });
  for (const item of items.filter(x => x.tokens >= 15_000)) anomalies.push({
    at: item.ts, kind: 'large-item', impact: item.tokens * carriedOf(item),
    detail: `${item.category}${item.label ? `（${item.label}）` : ''} 一次塞入 ${item.tokens.toLocaleString()} tokens，之後被重讀 ${carriedOf(item)} 次`,
  });
  const readCounts = new Map<string, number>();
  for (const item of items.filter(x => x.category === 'Read 讀檔' && x.label))
    readCounts.set(item.label, (readCounts.get(item.label) ?? 0) + 1);
  for (const [label, n] of readCounts) if (n >= 3) anomalies.push({
    at: items.filter(x => x.label === label).at(-1)?.ts ?? '', kind: 'repeated-read', impact: n,
    detail: `${label} 被 Read 了 ${n} 次`,
  });
  if (actual && subagentCost / (actual + subagentCost) > 0.2) anomalies.push({
    at: side.at(-1)?.ts ?? '', kind: 'subagent-share', impact: Math.round(subagentCost),
    detail: `subagent 佔總等價成本 ${Math.round(subagentCost / (actual + subagentCost) * 100)}%`,
  });
  anomalies.sort((a, b) => b.impact - a.impact);

  // 固定前綴只能估計：每個 session 第一個 request 的 context 近似 system prompt＋工具定義＋CLAUDE.md
  const firstBySession = new Map<string, number>();
  for (const r of main) if (!firstBySession.has(r.session_id ?? '')) firstBySession.set(r.session_id ?? '', contextOf(r));
  const fixedPrefix = firstBySession.size
    ? Math.round([...firstBySession.values()].sort((a, b) => a - b)[Math.floor(firstBySession.size / 2)])
    : null;

  return {
    generatedAt: new Date().toISOString(),
    source: rows.length ? 'maester.db' : 'empty',
    assumptions: { rates: TOKEN_RATES, summaryTokens: SUMMARY_TOKENS, stateTokens: STATE_TOKENS, compactWindow: COMPACT_WINDOW },
    summary: {
      requests: main.length,
      sessions: new Set(main.map(r => r.session_id)).size,
      actualEquivalent: Math.round(actual),
      subagentEquivalent: Math.round(subagentCost),
      cacheRead, cacheWrite,
      hitRate: hitRate(cacheRead, contextSum),
      cacheSavingEquivalent: Math.round(cacheRead * (TOKEN_RATES.input - TOKEN_RATES.read)),
      ttlRescued, ttlSavingEstimate: Math.max(0, Math.round(as5m - actual)),
      expired, compactions: compacts.length, compactSavingEstimate: compactSaving,
      peakContext: peak, fixedPrefixEstimate: fixedPrefix,
      unattributed: main.filter(r => r.attribution !== 'snapshot').length,
    },
    requests: requests.slice(-500),
    steps: steps.slice(-200),
    categories,
    anomalies: anomalies.slice(0, 50),
  };
}
