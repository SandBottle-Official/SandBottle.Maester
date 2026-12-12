import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db.ts';
import { currentFeature } from './features.ts';
import { currentStep } from './tdd.ts';

// Token 可觀測性：只存原始計數與去敏後的分類，不存 prompt／tool 結果／完整指令。
// 命中率、等價成本、節省與異常都在讀取時用版本化公式計算，歷史可重算。
export const USAGE_PARSER_VERSION = 1;
export const TOKEN_RATES = { input: 1, write5m: 1.25, write1h: 2, read: 0.1, output: 5 } as const;

export type UsageRecord = {
  messageId: string;
  sessionId: string;
  ts: string;
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  write5m: number;
  write1h: number;
  sidechain: boolean;
  kind: 'request' | 'compact';
};

export type UsageItem = {
  itemKey: string;
  sessionId: string;
  ts: string;
  category: string;
  label: string;
  tokens: number;
};

const obj = (v: unknown): Record<string, any> => v && typeof v === 'object' ? v as Record<string, any> : {};
const count = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
const hash = (text: string) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);

export const estimateTokens = (text: string) => {
  let ascii = 0, other = 0;
  for (const ch of text) ch.charCodeAt(0) < 128 ? ascii++ : other++;
  return Math.round(ascii / 4 + other);
};

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content
    : Array.isArray(content) ? content.map(c => c?.type === 'text' ? String(c.text ?? '')
      : c?.type === 'tool_use' ? JSON.stringify(c.input ?? {})
      : c?.type === 'tool_result' ? textOf(c.content) : '').join('\n')
    : '';

const TEST_COMMAND = /\b(dotnet\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|vitest|jest|pytest|go\s+test|cargo\s+test|rspec|phpunit)\b/;

function categorize(name: string, command: string): string {
  if (name === 'Bash' || name === 'PowerShell') {
    if (command.includes('maester.mjs')) {
      if (/\bshow\b/.test(command)) return 'maester show';
      if (/\bwait\b/.test(command)) return 'maester wait';
      return 'maester 其他指令';
    }
    return TEST_COMMAND.test(command) ? '跑測試' : 'Bash 其他';
  }
  if (name === 'Read') return 'Read 讀檔';
  if (name === 'Skill') return 'Skill';
  if (/^(Grep|Glob)$/.test(name)) return 'Grep/Glob';
  if (/^(Edit|Write|MultiEdit)$/.test(name)) return 'Edit/Write';
  if (name === 'Agent' || name === 'Task') return 'subagent 回報';
  return '其他 tool 結果';
}

// label 只留工具名與檔名／指令首字，不留路徑、參數或內容
function labelOf(name: string, input: Record<string, any>): string {
  const file = typeof input.file_path === 'string' ? path.basename(input.file_path) : '';
  const cmd = typeof input.command === 'string'
    ? input.command.replace(/^cd [^&;]+(&&|;)\s*/, '').split(/\s+/).filter(Boolean)[0] ?? ''
    : '';
  const detail = (file || cmd).replace(/[^\w.\-]/g, '').slice(0, 40);
  return `${name}${detail ? ` ${detail}` : ''}`.slice(0, 60);
}

function validTs(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** 解析一段 transcript JSONL。壞行、型別不對的 usage 一律跳過，不讓一筆壞資料污染整批。 */
export function parseTranscript(text: string, fallbackSession = ''): { records: UsageRecord[]; items: UsageItem[] } {
  const records = new Map<string, UsageRecord>();
  const items = new Map<string, UsageItem>();
  const tools = new Map<string, { name: string; input: Record<string, any> }>();

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let d: Record<string, any>;
    try { d = obj(JSON.parse(line)); } catch { continue; }
    const ts = validTs(d.timestamp);
    if (!ts) continue;
    const sessionId = String(d.sessionId ?? d.session_id ?? fallbackSession).slice(0, 80);
    const sidechain = !!d.isSidechain;

    if (d.type === 'system' && d.subtype === 'compact_boundary' && !sidechain) {
      const messageId = `compact:${hash(`${sessionId}|${ts}`)}`;
      records.set(messageId, { messageId, sessionId, ts, model: null, input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0, sidechain: false, kind: 'compact' });
      continue;
    }

    const message = obj(d.message);
    const content = Array.isArray(message.content) ? message.content : [];

    if (d.type === 'assistant') {
      for (const c of content) {
        if (c?.type === 'tool_use' && c.id) tools.set(String(c.id), { name: String(c.name ?? ''), input: obj(c.input) });
      }
      const usage = obj(message.usage);
      const input = count(usage.input_tokens), output = count(usage.output_tokens);
      const cacheRead = count(usage.cache_read_input_tokens), cacheWrite = count(usage.cache_creation_input_tokens);
      if (message.model !== '<synthetic>' && [input, output, cacheRead, cacheWrite].every(v => v !== null)) {
        const creation = obj(usage.cache_creation);
        const write1h = count(creation.ephemeral_1h_input_tokens) ?? 0;
        const write5m = creation.ephemeral_5m_input_tokens !== undefined
          ? count(creation.ephemeral_5m_input_tokens) ?? 0
          : Math.max(0, (cacheWrite ?? 0) - write1h);
        const messageId = String(message.id ?? d.uuid ?? '').slice(0, 120);
        if (messageId) {
          // streaming 會為同一 message 寫多行，後來的 usage 是最終值，覆蓋即可
          records.set(messageId, {
            messageId, sessionId, ts,
            model: typeof message.model === 'string' ? message.model.slice(0, 80) : null,
            input: input!, output: output!, cacheRead: cacheRead!, write5m, write1h,
            sidechain, kind: 'request',
          });
        }
      }
      if (!sidechain) {
        content.forEach((c: any, i: number) => {
          const tokens = c?.type === 'text' ? estimateTokens(String(c.text ?? ''))
            : c?.type === 'tool_use' ? estimateTokens(JSON.stringify(c.input ?? {})) : 0;
          if (!tokens) return;
          const itemKey = hash(`${sessionId}|${message.id ?? d.uuid}|${i}`);
          items.set(itemKey, {
            itemKey, sessionId, ts, tokens,
            category: c.type === 'tool_use' ? 'AI 的 tool 參數' : 'AI 的回覆文字',
            label: c.type === 'tool_use' ? labelOf(String(c.name ?? ''), obj(c.input)) : '',
          });
        });
      }
      continue;
    }

    if (d.type !== 'user' || sidechain) continue;
    if (typeof message.content === 'string' || d.isMeta) {
      const tokens = estimateTokens(textOf(message.content));
      if (tokens) {
        const itemKey = hash(`${sessionId}|${d.uuid ?? ts}|user`);
        items.set(itemKey, { itemKey, sessionId, ts, tokens, category: d.isMeta ? 'skill 內容／系統注入' : '使用者訊息', label: '' });
      }
      continue;
    }
    for (const c of content) {
      if (c?.type === 'text') {
        const tokens = estimateTokens(String(c.text ?? ''));
        if (!tokens) continue;
        const itemKey = hash(`${sessionId}|${d.uuid ?? ts}|${items.size}`);
        items.set(itemKey, { itemKey, sessionId, ts, tokens, category: d.isMeta ? 'skill 內容／系統注入' : '使用者訊息', label: '' });
      } else if (c?.type === 'tool_result') {
        const tool = tools.get(String(c.tool_use_id));
        const tokens = estimateTokens(textOf(c.content));
        if (!tokens) continue;
        const itemKey = hash(`${sessionId}|tool|${c.tool_use_id}`);
        items.set(itemKey, {
          itemKey, sessionId, ts, tokens,
          category: categorize(tool?.name ?? '', String(tool?.input.command ?? '')),
          label: tool ? labelOf(tool.name, tool.input) : '',
        });
      }
    }
  }
  return { records: [...records.values()], items: [...items.values()] };
}

type Attribution = { featureId: number | null; testId: number | null; phase: string | null; eventId: string | null; kind: string };

// 歸屬由 DB 當下狀態決定，不接受 AI 宣稱；太舊的回填紀錄不硬套目前步驟
function attributionNow(db: Db): Attribution {
  const feature = currentFeature(db);
  if (!feature) return { featureId: null, testId: null, phase: null, eventId: null, kind: 'unattributed' };
  const step = currentStep(db, feature.id);
  const event = db.get<{ id: string; ctx_test_id: number | null; ctx_phase: string | null }>(
    "SELECT id, ctx_test_id, ctx_phase FROM events WHERE feature_id = ? AND status = 'processing' ORDER BY ts DESC LIMIT 1", feature.id);
  return {
    featureId: feature.id,
    testId: event?.ctx_test_id ?? step?.test_id ?? null,
    phase: event?.ctx_phase ?? step?.phase ?? null,
    eventId: event?.id ?? null,
    kind: 'snapshot',
  };
}

const RECENT_MS = 10 * 60_000;
const MAX_CHUNK_BYTES = 4_000_000;

function ingestChunk(db: Db, text: string, fallbackSession: string, nowMs: number) {
  const { records, items } = parseTranscript(text, fallbackSession);
  if (!records.length && !items.length) return { records: 0, items: 0 };
  const snapshot = attributionNow(db);
  db.transaction(() => {
    for (const r of records) {
      const recent = nowMs - Date.parse(r.ts) <= RECENT_MS && Date.parse(r.ts) <= nowMs + 60_000;
      const a = recent ? snapshot : { featureId: null, testId: null, phase: null, eventId: null, kind: 'unattributed' };
      db.run(`INSERT INTO usage_requests(message_id, session_id, ts, model, input_tokens, output_tokens, cache_read_tokens,
          cache_write_5m, cache_write_1h, is_sidechain, kind, feature_id, test_id, phase, event_id, attribution, source, parser_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'transcript', ?)
        ON CONFLICT(message_id) DO UPDATE SET ts = excluded.ts, model = excluded.model,
          input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
          cache_read_tokens = excluded.cache_read_tokens, cache_write_5m = excluded.cache_write_5m,
          cache_write_1h = excluded.cache_write_1h,
          feature_id = COALESCE(usage_requests.feature_id, excluded.feature_id),
          test_id = COALESCE(usage_requests.test_id, excluded.test_id),
          phase = COALESCE(usage_requests.phase, excluded.phase),
          event_id = COALESCE(usage_requests.event_id, excluded.event_id),
          attribution = CASE WHEN usage_requests.attribution = 'snapshot' THEN 'snapshot' ELSE excluded.attribution END,
          parser_version = excluded.parser_version`,
        r.messageId, r.sessionId, r.ts, r.model, r.input, r.output, r.cacheRead, r.write5m, r.write1h,
        r.sidechain ? 1 : 0, r.kind, a.featureId, a.testId, a.phase, a.eventId, a.kind, USAGE_PARSER_VERSION);
    }
    for (const item of items) {
      db.run(`INSERT INTO usage_items(item_key, session_id, ts, category, label, tokens, parser_version)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(item_key) DO UPDATE SET tokens = excluded.tokens`,
        item.itemKey, item.sessionId, item.ts, item.category, item.label, item.tokens, USAGE_PARSER_VERSION);
    }
  });
  return { records: records.length, items: items.length };
}

/**
 * 增量讀 transcript 並寫 DB。由 hook 的本地程式呼叫，不經 AI、不印任何東西。
 * 一次最多讀一段，舊 session 的歷史會在後續 hook 逐段補齊，不卡住使用者。
 */
export function ingestTranscript(db: Db, transcriptPath: string, nowMs = Date.now()) {
  const files = [transcriptPath];
  const subDir = transcriptPath.replace(/\.jsonl$/, '');
  try {
    for (const name of fs.readdirSync(path.join(subDir, 'subagents')).filter(f => f.endsWith('.jsonl')).sort())
      files.push(path.join(subDir, 'subagents', name));
  } catch { /* 沒有 subagent 目錄是常態 */ }

  let total = { records: 0, items: 0 };
  for (const file of files) {
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { continue; }
    const key = hash(path.resolve(file));
    const cursor = db.get<{ offset: number }>('SELECT offset FROM usage_cursors WHERE transcript_key = ?', key);
    let offset = cursor?.offset ?? 0;
    if (offset > stat.size) offset = 0; // 檔案被截斷／輪替，從頭讀，靠 message_id 去重
    if (offset === stat.size) continue;
    const length = Math.min(stat.size - offset, MAX_CHUNK_BYTES);
    const fd = fs.openSync(file, 'r');
    let text: string;
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, offset);
      text = buffer.toString('utf8');
    } finally { fs.closeSync(fd); }
    const lastNewline = text.lastIndexOf('\n');
    if (lastNewline < 0) continue; // 半行先不讀，等它寫完
    const complete = text.slice(0, lastNewline + 1);
    const session = path.basename(file, '.jsonl');
    const done = ingestChunk(db, complete, session, nowMs);
    total = { records: total.records + done.records, items: total.items + done.items };
    db.run(`INSERT INTO usage_cursors(transcript_key, offset, size, mtime_ms, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(transcript_key) DO UPDATE SET offset = excluded.offset, size = excluded.size,
        mtime_ms = excluded.mtime_ms, updated_at = excluded.updated_at`,
      key, offset + Buffer.byteLength(complete), stat.size, Math.floor(stat.mtimeMs), new Date(nowMs).toISOString());
  }
  return total;
}

export const equivalentCost = (r: { input: number; output: number; cacheRead: number; write5m: number; write1h: number }) =>
  r.input * TOKEN_RATES.input + r.write5m * TOKEN_RATES.write5m + r.write1h * TOKEN_RATES.write1h
  + r.cacheRead * TOKEN_RATES.read + r.output * TOKEN_RATES.output;
