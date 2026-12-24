import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA = 8;

const DDL = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE features(id INTEGER PRIMARY KEY, name TEXT NOT NULL, stage TEXT NOT NULL CHECK(stage IN ('roundtable','tdd','done')),
  scale TEXT, rt_state TEXT, rt_note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE tasks(id INTEGER PRIMARY KEY, feature_id INTEGER NOT NULL REFERENCES features(id), code TEXT NOT NULL, title TEXT NOT NULL, layer TEXT, ord INTEGER NOT NULL,
  UNIQUE(feature_id, code));
CREATE TABLE tests(id INTEGER PRIMARY KEY, feature_id INTEGER NOT NULL REFERENCES features(id), task_id INTEGER NOT NULL REFERENCES tasks(id),
  name TEXT NOT NULL, rule TEXT, layer TEXT, ord INTEGER NOT NULL);
CREATE TABLE steps(id INTEGER PRIMARY KEY, feature_id INTEGER NOT NULL REFERENCES features(id), test_id INTEGER NOT NULL UNIQUE REFERENCES tests(id),
  phase TEXT CHECK(phase IN ('red','green','refactor')), title TEXT, story TEXT, layer TEXT, rule_ref TEXT,
  test_file TEXT, test_lang TEXT, test_code TEXT, failure TEXT, green_file TEXT, green_lang TEXT, green_code TEXT, green_added TEXT, test_files TEXT, green_files TEXT,
  refactor TEXT, refactor_files TEXT, hint TEXT, lesson TEXT, problem TEXT, completed_at TEXT, commit_sha TEXT, binding TEXT CHECK(binding IN ('explicit','inferred')), updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX one_current_step ON steps(feature_id) WHERE completed_at IS NULL;
CREATE UNIQUE INDEX one_explicit_binding ON steps(commit_sha) WHERE binding = 'explicit';
CREATE TABLE rt_docs(id INTEGER PRIMARY KEY, feature_id INTEGER NOT NULL REFERENCES features(id), seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('discover','round','codex','candidates','decisionTable','design')), n INTEGER, summary TEXT, created_at TEXT NOT NULL,
  UNIQUE(feature_id, seq));
CREATE TABLE rt_items(id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL REFERENCES rt_docs(id), ord INTEGER NOT NULL, section TEXT,
  who TEXT, name TEXT, text TEXT, why TEXT, chosen INTEGER, mockup TEXT);
CREATE TABLE rt_responses(item_id INTEGER NOT NULL REFERENCES rt_items(id), ord INTEGER NOT NULL, who TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('accept','reject','ask')));
CREATE TABLE dt_conditions(doc_id INTEGER NOT NULL REFERENCES rt_docs(id), ord INTEGER NOT NULL, label TEXT NOT NULL);
CREATE TABLE dt_rules(id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL REFERENCES rt_docs(id), ord INTEGER NOT NULL, code TEXT NOT NULL,
  action TEXT, given TEXT, when_ TEXT, then_ TEXT);
CREATE TABLE dt_values(rule_id INTEGER NOT NULL REFERENCES dt_rules(id), ord INTEGER NOT NULL, value TEXT);
CREATE TABLE decisions(id INTEGER PRIMARY KEY, feature_id INTEGER NOT NULL REFERENCES features(id), code TEXT NOT NULL, question TEXT NOT NULL,
  free_text INTEGER NOT NULL DEFAULT 1, answer TEXT, ord INTEGER NOT NULL, UNIQUE(feature_id, code));
CREATE TABLE decision_options(decision_id INTEGER NOT NULL REFERENCES decisions(id), ord INTEGER NOT NULL, label TEXT NOT NULL, by_who TEXT);
CREATE TABLE events(id TEXT PRIMARY KEY, feature_id INTEGER NOT NULL REFERENCES features(id), ts TEXT NOT NULL, type TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','processing','done')), ctx_stage TEXT, ctx_test_id INTEGER, ctx_phase TEXT, text TEXT, scope TEXT);
CREATE TABLE event_answers(event_id TEXT NOT NULL REFERENCES events(id), ord INTEGER NOT NULL, decision TEXT NOT NULL, value TEXT NOT NULL,
  free INTEGER NOT NULL DEFAULT 0);
CREATE TABLE adaptations(id INTEGER PRIMARY KEY, topic TEXT NOT NULL, stage TEXT, feature_id INTEGER REFERENCES features(id), test_id INTEGER,
  maester_way TEXT NOT NULL, user_way TEXT NOT NULL, why TEXT, council TEXT, created_at TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'repo', replaces TEXT);
`;

const UPGRADES: Record<number, string> = {
  1: 'ALTER TABLE steps ADD COLUMN lesson TEXT;',
  2: 'ALTER TABLE steps ADD COLUMN test_files TEXT; ALTER TABLE steps ADD COLUMN green_files TEXT;',
  3: 'ALTER TABLE events ADD COLUMN text TEXT;',
  4: 'ALTER TABLE steps ADD COLUMN refactor_files TEXT;',
  5: 'ALTER TABLE steps ADD COLUMN problem TEXT;',
  6: `CREATE TABLE adaptations(id INTEGER PRIMARY KEY, topic TEXT NOT NULL, stage TEXT, feature_id INTEGER REFERENCES features(id), test_id INTEGER,
  maester_way TEXT NOT NULL, user_way TEXT NOT NULL, why TEXT, council TEXT, created_at TEXT NOT NULL);`,
  7: 'ALTER TABLE events ADD COLUMN scope TEXT;',
};

// 只加有預設值的欄位、舊版照樣能讀寫的改動不升 user_version：升了，更新時還開著的舊版 session（背景 wait）與退版都會打不開 DB
const ADDITIVE_COLUMNS: [table: string, column: string, definition: string][] = [
  ['adaptations', 'scope', "TEXT NOT NULL DEFAULT 'repo'"],
  ['adaptations', 'replaces', 'TEXT'],
  ['rt_items', 'mockup', 'TEXT'],
];

function addMissingColumns(connection: DatabaseSync) {
  for (const [table, column, definition] of ADDITIVE_COLUMNS) {
    const columns = (connection.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);
    if (!columns.includes(column)) connection.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

// Token 可觀測性的表是 additive：新版打開舊 DB 自動建表、不升 user_version，
// 舊版 session 與退版照樣能開同一個 DB（只是看不到 Token 分頁），使用者更新不用做任何遷移。
function addUsageTables(connection: DatabaseSync) {
  connection.exec(`
CREATE TABLE IF NOT EXISTS usage_requests(message_id TEXT PRIMARY KEY, session_id TEXT, ts TEXT NOT NULL, model TEXT,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
  cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL, is_sidechain INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'request', feature_id INTEGER, test_id INTEGER, phase TEXT, event_id TEXT,
  attribution TEXT NOT NULL DEFAULT 'unattributed', source TEXT NOT NULL DEFAULT 'transcript', parser_version INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS usage_requests_ts ON usage_requests(ts);
CREATE INDEX IF NOT EXISTS usage_requests_feature ON usage_requests(feature_id, ts);
CREATE TABLE IF NOT EXISTS usage_items(item_key TEXT PRIMARY KEY, session_id TEXT, ts TEXT NOT NULL,
  category TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', tokens INTEGER NOT NULL, parser_version INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS usage_items_ts ON usage_items(ts);
CREATE TABLE IF NOT EXISTS usage_cursors(transcript_key TEXT PRIMARY KEY, offset INTEGER NOT NULL,
  size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, updated_at TEXT NOT NULL);`);
}

export function migrateSchema(connection: DatabaseSync, version: number) {
  if (version === 0) {
    connection.exec(`BEGIN; ${DDL}; PRAGMA user_version = ${SCHEMA}; COMMIT;`);
    addUsageTables(connection);
    return;
  }
  for (let from = version; from < SCHEMA; from++) connection.exec(`BEGIN; ${UPGRADES[from]} PRAGMA user_version = ${from + 1}; COMMIT;`);
  addMissingColumns(connection);
  addUsageTables(connection);
}
