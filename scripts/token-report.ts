// 用法：node scripts/token-report.ts [--project <路徑片段>] [--since YYYY-MM-DD] [--sessions] [--detail <類別>]
// 掃 ~/.claude/projects 下用過 maester 的 session，回答：每個事件花多少、context 被什麼佔掉、快取 TTL 與 /clear 各能省多少。
// token 數是估計（ASCII 4 字元 1 token、其他字元 1 字 1 token）；費用以等價 input token 計：
// input 1、cache write 5m 1.25、1h 2、cache read 0.1、output 5。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TEST_COMMAND = /\b(dotnet\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|vitest|jest|pytest|python3?\s+-m\s+(?:pytest|unittest)|mvnw?\b[^|;&]*\btest\b|gradlew?\b[^|;&]*\btest\b|go\s+test|cargo\s+test|node\s+[^|;&]*--test\b|rspec|phpunit)\b/;
const isTestCommand = (command: string) => TEST_COMMAND.test(command);

const RATE = { input: 1, write5m: 1.25, write1h: 2, read: 0.1, output: 5 };
const FIVE_MIN = 5 * 60_000, ONE_HOUR = 60 * 60_000;
const REENTRY_TOKENS = 15_000; // /clear 後重新 show、載入 skill 的估計
const SUMMARY_TOKENS = 6_000, STATE_TOKENS = 45_000; // compact 的摘要輸出；compact 後重新附上的摘要、檔案、skill 與狀態（實測新前綴比固定前綴多 50–85k）
const WINDOWS = [150_000, 200_000, 300_000];

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const projectFilter = flag('--project'), since = flag('--since'), detail = flag('--detail'), perSession = args.includes('--sessions');
const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');

const estimateTokens = (text: string) => {
  let ascii = 0, other = 0;
  for (const ch of text) ch.charCodeAt(0) < 128 ? ascii++ : other++;
  return Math.round(ascii / 4 + other);
};
const textOf = (content: unknown): string =>
  typeof content === 'string' ? content
    : Array.isArray(content) ? content.map(c => c?.type === 'text' ? c.text : c?.type === 'tool_use' ? JSON.stringify(c.input) : c?.type === 'tool_result' ? textOf(c.content) : '').join('\n')
      : '';

type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } };
type Request = { time: number; usage: Usage };
type Item = { category: string; tokens: number; position: number; label?: string };

const cost = (u: Usage) => {
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w5m = u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens ?? 0) : (u.cache_creation_input_tokens ?? 0);
  return (u.input_tokens ?? 0) * RATE.input + w5m * RATE.write5m + w1h * RATE.write1h
    + (u.cache_read_input_tokens ?? 0) * RATE.read + (u.output_tokens ?? 0) * RATE.output;
};

// 指令的前兩個字，去掉 cd 與 maester 的路徑，方便把同類的呼叫加總
const labelOf = (name: string, command: string) => {
  const cmd = command.replace(/^cd [^&;]+(&&|;)\s*/, '').replace(/^.*?maester\.mjs"?\s*"?\$@"?;?\s*\}?\s*/s, 'maester ').replace(/node \S*maester\.mjs"?/g, 'maester').replace(/\$M\b/g, 'maester');
  return `${name} ${cmd.split(/\s+/).filter(Boolean).slice(0, 2).join(' ')}`.trim();
};

function categorize(tool: { name: string; command: string } | undefined): string {
  if (!tool) return '其他 tool 結果';
  const { name, command } = tool;
  if (name === 'Bash' || name === 'PowerShell') {
    if (command.includes('maester.mjs')) {
      if (/\bshow\b/.test(command)) return 'maester show';
      if (/\bwait\b/.test(command)) return 'maester wait';
      if (isTestCommand(command)) return '跑測試';
      return 'maester 其他指令';
    }
    return isTestCommand(command) ? '跑測試' : 'Bash 其他';
  }
  if (name === 'Read') return 'Read 讀檔';
  if (name === 'Skill') return 'Skill';
  if (/^(Grep|Glob)$/.test(name)) return 'Grep/Glob';
  if (/^(Edit|Write|MultiEdit)$/.test(name)) return 'Edit/Write';
  if (name === 'Agent' || name === 'Task') return 'subagent 回報';
  return '其他 tool 結果';
}

function analyzeSession(file: string) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
  const requests = new Map<string, Request>();
  const tools = new Map<string, { name: string; command: string }>();
  const items: Item[] = [];
  const compactions: number[] = [];
  let version = '', events = 0;
  const tddStarts: number[] = [], completes: number[] = [];

  for (const d of lines) {
    if (d.isSidechain) continue;
    if (d.type === 'system' && d.subtype === 'compact_boundary') compactions.push(requests.size);
    const content = d.message?.content;
    if (d.type === 'assistant' && d.message?.usage) {
      const id = d.message.id ?? d.uuid;
      if (!requests.has(id)) requests.set(id, { time: Date.parse(d.timestamp), usage: d.message.usage });
      else requests.get(id)!.usage = d.message.usage;
      for (const c of Array.isArray(content) ? content : []) {
        if (c.type === 'tool_use') {
          if (tools.has(c.id)) continue;
          const command = String(c.input?.command ?? '');
          tools.set(c.id, { name: c.name, command });
          version ||= command.match(/maester\/maester\/([\d.]+)\/bin/)?.[1] ?? '';
          if (command.includes('maester.mjs') || /\$M\b|\bm (tdd|complete)\b/.test(command)) {
            events += command.match(/(?:^|[\s;&|])done\s+[\w-]+/gm)?.length ?? 0;
            if (/(?:maester(?:\.mjs)?"?|\$M"?|\bm)\s+tdd\b/.test(command)) tddStarts.push(requests.size);
            if (/(?:maester(?:\.mjs)?"?|\$M"?|\bm)\s+complete\s+\d+/.test(command)) completes.push(requests.size);
          }
        }
        const tokens = c.type === 'text' ? estimateTokens(c.text) : c.type === 'tool_use' ? estimateTokens(JSON.stringify(c.input)) : 0;
        if (tokens) items.push({ category: c.type === 'tool_use' ? 'AI 的 tool 參數（phase JSON 等）' : 'AI 的回覆文字', tokens, position: requests.size, label: c.type === 'tool_use' ? labelOf(c.name, String(c.input?.command ?? c.input?.file_path ?? '')) : '' });
      }
      continue;
    }
    if (d.type !== 'user') continue;
    if (typeof content === 'string' || d.isMeta) {
      const text = textOf(content);
      const category = d.isMeta ? 'skill 內容／系統注入' : text.includes('<task-notification>') ? '背景工作通知' : '使用者訊息';
      items.push({ category, tokens: estimateTokens(text), position: requests.size });
      continue;
    }
    for (const c of Array.isArray(content) ? content : []) {
      if (c.type === 'text') { items.push({ category: d.isMeta ? 'skill 內容／系統注入' : '使用者訊息', tokens: estimateTokens(c.text), position: requests.size }); continue; }
      if (c.type !== 'tool_result') continue;
      const tool = tools.get(c.tool_use_id), text = textOf(c.content);
      items.push({ category: categorize(tool), tokens: estimateTokens(text), position: requests.size, label: labelOf(tool?.name ?? '', tool?.command ?? '') });
    }
  }

  const ordered = [...requests.values()].sort((a, b) => a.time - b.time);
  // 一段內容從出現到下一次 compact／session 結束，每個 request 都要再讀一次
  const carryOf = (item: Item) => {
    const end = compactions.find(c => c > item.position) ?? ordered.length;
    return Math.max(0, end - item.position);
  };

  const byCategory = new Map<string, { tokens: number; carried: number; count: number; }>();
  for (const item of items) {
    const entry = byCategory.get(item.category) ?? { tokens: 0, carried: 0, count: 0 };
    const carry = carryOf(item);
    entry.tokens += item.tokens; entry.count++; entry.carried += item.tokens * carry;
    byCategory.set(item.category, entry);
  }

  // 反事實：同一份流量在 5m 或 1h TTL 下各要多少（間隔超過 TTL 的 cache read 變成整段重寫）
  let actual = 0, as5m = 0, as1h = 0, idleOver5m = 0, idleOver1h = 0, peak = 0;
  ordered.forEach((r, i) => {
    const u = r.usage, gap = i ? r.time - ordered[i - 1].time : 0;
    const read = u.cache_read_input_tokens ?? 0, write = u.cache_creation_input_tokens ?? 0;
    const base = (u.input_tokens ?? 0) * RATE.input + (u.output_tokens ?? 0) * RATE.output;
    actual += cost(u);
    peak = Math.max(peak, (u.input_tokens ?? 0) + read + write);
    if (gap > FIVE_MIN) idleOver5m++;
    if (gap > ONE_HOUR) idleOver1h++;
    as5m += base + (gap > FIVE_MIN ? (read + write) * RATE.write5m : write * RATE.write5m + read * RATE.read);
    as1h += base + (gap > ONE_HOUR ? (read + write) * RATE.write1h : write * RATE.write1h + read * RATE.read);
  });

  const subDir = file.replace(/\.jsonl$/, ''), subFiles = fs.existsSync(path.join(subDir, 'subagents'))
    ? fs.readdirSync(path.join(subDir, 'subagents')).filter(f => f.endsWith('.jsonl')).map(f => path.join(subDir, 'subagents', f)) : [];
  let subagents = 0;
  for (const sub of subFiles) {
    const seen = new Map<string, Usage>();
    for (const l of fs.readFileSync(sub, 'utf8').split('\n')) {
      if (!l.includes('"usage"')) continue;
      try { const d = JSON.parse(l); if (d.message?.usage) seen.set(d.message.id ?? d.uuid, d.message.usage); } catch {}
    }
    for (const u of seen.values()) subagents += cost(u);
  }

  // 反事實：在這些位置 /clear，之後每個 request 少讀「清掉當下的 context − 重新進入的成本」
  const contextOf = (r: Request) => (r.usage.input_tokens ?? 0) + (r.usage.cache_read_input_tokens ?? 0) + (r.usage.cache_creation_input_tokens ?? 0);
  const reentry = (ordered[0] ? contextOf(ordered[0]) : 0) + REENTRY_TOKENS;
  const clearSaving = (resets: number[]) => {
    let saved = 0, base = 0;
    ordered.forEach((r, i) => {
      if (resets.includes(i) && contextOf(r) > reentry) { base = contextOf(r) - reentry; saved -= reentry * RATE.write1h; }
      if (!base) return;
      const delta = Math.min(base, Math.max(0, contextOf(r) - reentry));
      const read = r.usage.cache_read_input_tokens ?? 0;
      saved += Math.min(delta, read) * RATE.read + Math.max(0, delta - read) * RATE.write1h;
    });
    return saved;
  };
  // 反事實：auto-compact window 設成 w，context 超過就摘要；成本是讀一次整段＋摘要輸出＋重寫新前綴
  const compactSaving = (w: number) => {
    const fresh = (ordered[0] ? contextOf(ordered[0]) : 0) + SUMMARY_TOKENS + STATE_TOKENS;
    let saved = 0, base = 0, count = 0;
    for (const r of ordered) {
      if (contextOf(r) < base) base = 0; // 實際 session 自己 compact 或縮小了
      const simulated = contextOf(r) - base;
      if (simulated > w) { count++; saved -= simulated * RATE.read + SUMMARY_TOKENS * RATE.output + fresh * RATE.write1h; base = contextOf(r) - fresh; }
      if (!base) continue;
      const read = r.usage.cache_read_input_tokens ?? 0;
      saved += Math.min(base, read) * RATE.read + Math.max(0, base - read) * RATE.write1h;
    }
    return { saved, count };
  };
  const compacts = WINDOWS.map(compactSaving);
  const clearAtTdd = clearSaving(tddStarts), clearAtComplete = clearSaving([...new Set([...tddStarts, ...completes])]);
  const ttl1h = ordered.reduce((n, r) => n + (r.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0), 0);
  const ttl5m = ordered.reduce((n, r) => n + (r.usage.cache_creation?.ephemeral_5m_input_tokens ?? 0), 0);
  const labels = new Map<string, number>();
  for (const item of items) if (item.category === detail && item.label !== undefined) labels.set(item.label, (labels.get(item.label) ?? 0) + item.tokens * carryOf(item));
  return { compacts, clearAtTdd, clearAtComplete, tddCount: tddStarts.length, completeCount: completes.length, labels, file, version: version || '?', events, requests: ordered.length, actual, subagents, as5m, as1h, idleOver5m, idleOver1h, peak, byCategory, ttl1h, ttl5m, start: ordered[0]?.time ?? 0 };
}

const sessionFiles = fs.readdirSync(root)
  .filter(dir => !projectFilter || dir.includes(projectFilter.replaceAll('/', '-')))
  .flatMap(dir => fs.readdirSync(path.join(root, dir)).filter(f => f.endsWith('.jsonl')).map(f => path.join(root, dir, f)))
  .filter(f => (!since || fs.statSync(f).mtime >= new Date(since)) && fs.readFileSync(f, 'utf8').includes('bin/maester.mjs'));

const sessions = sessionFiles.map(analyzeSession).filter(s => s.events > 0).sort((a, b) => a.start - b.start);
const k = (n: number) => `${(n / 1000).toFixed(0)}k`;
const pct = (a: number, b: number) => b ? `${((a / b) * 100).toFixed(1)}%` : '-';

if (!sessions.length) { console.log('找不到處理過 maester 事件的 session'); process.exit(0); }

if (perSession) {
  console.log('\n## 每個 session');
  console.log('| 開始 | 版本 | 事件 | request | 每事件 | context 峰值 | 閒置>5分 | 專案 |');
  console.log('|---|---|---:|---:|---:|---:|---:|---|');
  for (const s of sessions) console.log(`| ${new Date(s.start).toISOString().slice(0, 16)} | ${s.version} | ${s.events} | ${s.requests} | ${k((s.actual + s.subagents) / s.events)} | ${k(s.peak)} | ${s.idleOver5m} | ${path.basename(path.dirname(s.file)).replace(/^-Users-[^-]+-/, '')} |`);
}

console.log('\n## 每個版本的每事件成本（等價 input token）');
console.log('| 版本 | session | 事件 | 主 session | subagent | 每事件 |');
console.log('|---|---:|---:|---:|---:|---:|');
const versions = [...new Set(sessions.map(s => s.version))];
for (const v of versions) {
  const group = sessions.filter(s => s.version === v);
  const events = group.reduce((n, s) => n + s.events, 0), main = group.reduce((n, s) => n + s.actual, 0), sub = group.reduce((n, s) => n + s.subagents, 0);
  console.log(`| ${v} | ${group.length} | ${events} | ${k(main)} | ${k(sub)} | ${k((main + sub) / events)} |`);
}

const total = new Map<string, { tokens: number; carried: number; count: number; }>();
for (const s of sessions) for (const [cat, e] of s.byCategory) {
  const t = total.get(cat) ?? { tokens: 0, carried: 0, count: 0 };
  t.tokens += e.tokens; t.carried += e.carried; t.count += e.count; 
  total.set(cat, t);
}
const carriedSum = [...total.values()].reduce((n, e) => n + e.carried, 0);
console.log('\n## context 被什麼佔掉（內容 × 之後被重讀的次數）');
console.log('| 類別 | 次數 | 內容本身 | 被重讀累計 | 佔比 |');
console.log('|---|---:|---:|---:|---:|');
for (const [cat, e] of [...total].sort((a, b) => b[1].carried - a[1].carried))
  console.log(`| ${cat} | ${e.count} | ${k(e.tokens)} | ${k(e.carried)} | ${pct(e.carried, carriedSum)} |`);
console.log('（system prompt、工具定義、CLAUDE.md 等每個 request 都有的固定前綴不在這張表裡）');

const sum = (pick: (s: typeof sessions[number]) => number) => sessions.reduce((n, s) => n + pick(s), 0);
const actual = sum(s => s.actual), events = sum(s => s.events);
console.log('\n## 快取 TTL：同一份流量換算');
console.log(`實際寫入：1h ${k(sum(s => s.ttl1h))}、5m ${k(sum(s => s.ttl5m))}（看出這些 session 實際用哪種 TTL）`);
console.log(`request 間隔超過 5 分鐘：${sum(s => s.idleOver5m)} 次；超過 1 小時：${sum(s => s.idleOver1h)} 次（共 ${sum(s => s.requests)} 個 request）`);
console.log(`全用 5m：${k(sum(s => s.as5m))}（每事件 ${k(sum(s => s.as5m) / events)}）`);
console.log(`全用 1h：${k(sum(s => s.as1h))}（每事件 ${k(sum(s => s.as1h) / events)}）`);

console.log('\n## 自動 compact：autoCompactWindow 設成多少（在同樣的 session 上模擬）');
WINDOWS.forEach((w, i) => console.log(`${k(w)}：compact ${sum(s => s.compacts[i].count)} 次，省 ${k(sum(s => s.compacts[i].saved))}，占 ${pct(sum(s => s.compacts[i].saved), actual)}`));

console.log('\n## /clear 的效果：在同樣的 session 上模擬');
console.log(`council 轉 TDD 時清（${sum(s => s.tddCount)} 次）：省 ${k(sum(s => s.clearAtTdd))}，占 ${pct(sum(s => s.clearAtTdd), actual)}`);
console.log(`再加上每個測試 complete 後清（${sum(s => s.completeCount)} 次）：省 ${k(sum(s => s.clearAtComplete))}，占 ${pct(sum(s => s.clearAtComplete), actual)}`);


if (detail) {
  const labels = new Map<string, number>();
  for (const s of sessions) for (const [l, n] of s.labels) labels.set(l, (labels.get(l) ?? 0) + n);
  const all = [...labels.values()].reduce((a, b) => a + b, 0);
  console.log(`\n## 「${detail}」裡最重的（被重讀累計）`);
  for (const [l, n] of [...labels].sort((a, b) => b[1] - a[1]).slice(0, 20)) console.log(`${k(n).padStart(8)}  ${pct(n, all).padStart(6)}  ${l}`);
}
