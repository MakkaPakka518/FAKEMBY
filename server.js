#!/usr/bin/env node
'use strict';
/* FAKEMBY — zero-dependency Node >=22.5 service.
   Maps api.changzhang.tv MacCMS provide API onto the Emby REST surface
   that Infuse / VidHub / SenPlayer use: auth, views, items, search,
   seasons/episodes, images, PlaybackInfo (m3u8 direct), sessions.

   Incremental sync (like Emby library scan):
   - First run: full sync of every library's metadata into a local
     SQLite DB (node:sqlite built-in, no npm deps), resumable via
     per-library page checkpoints. While a library is still syncing,
     list/search requests serve whatever is already in the local DB;
     live czzy fallback only for scopes with nothing synced yet
     (live queries under sync load timed players out).
   - Afterwards: every SYNC_INTERVAL_MIN minutes, only the recently
     changed head pages of each library are fetched (source lists are
     ordered by vod_time desc; fetching stops once a page is older
     than the watermark minus overlap). New vod_ids are "newly added"
     and drive Items/Latest ordering; changed rows are updated and
     their cached detail/play data invalidated.
   - List/detail/search/genre queries are served from the local DB.
     Episode/play URLs are fetched on demand (detail cache with TTL;
     PlaybackInfo always live) so stream URLs stay fresh. */
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const updater = require('./updater.js');

const PORT = Number(process.env.PORT || 8096);
const HOST = process.env.HOST || '0.0.0.0';
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';
const SEED_USERNAME = process.env.EMBY_USERNAME || '';
const SEED_PASSWORD = process.env.EMBY_PASSWORD || '';
/* 面板里可改显示名；SERVER_ID / SECRET 仍用启动时的基准名，
   避免改个名字就把已有客户端的服务器 ID 和登录 token 全换掉。 */
const BASE_SERVER_NAME = process.env.SERVER_NAME || 'czzy';
let SERVER_NAME = BASE_SERVER_NAME;
const CZZY_API = (process.env.SOURCE_API || process.env.CZZY_API || 'https://api.changzhang.tv/api.php/provide/vod/').replace(/\?$/, '');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SERVER_VERSION = updater.currentVersion(__dirname) || require('./package.json').version || '0.0.0';
const SECRET = process.env.TOKEN_SECRET || ('fakemby:' + PANEL_PASSWORD + ':' + BASE_SERVER_NAME);
const TOKEN_TTL_DAYS = Math.max(1, Number(process.env.TOKEN_TTL_DAYS || 180));
const LEGACY_TOKEN_GRACE_DAYS = Math.max(0, Number(process.env.LEGACY_TOKEN_GRACE_DAYS ?? 7));
let LEGACY_TOKEN_DEADLINE = 0;
const ALLOW_PUBLIC_USERS = process.env.ALLOW_PUBLIC_USERS === '1';
const IMAGE_MAX_BYTES = Math.min(30 * 1024 * 1024, Math.max(1024 * 1024, Number(process.env.IMAGE_MAX_BYTES || 10 * 1024 * 1024)));
const IMAGE_TIMEOUT_MS = Math.max(2000, Number(process.env.IMAGE_TIMEOUT_MS || 15000));
const SERVICE_NAME = process.env.FAKEMBY_SERVICE || 'fakemby';
const SYNC_INTERVAL_MIN = Math.max(1, Number(process.env.SYNC_INTERVAL_MIN || 30));
const SYNC_CONCURRENCY = Math.min(16, Math.max(1, Number(process.env.SYNC_CONCURRENCY || 4)));
const SYNC_OVERLAP_MIN = Math.max(0, Number(process.env.SYNC_OVERLAP_MIN || 60));
const SYNC_MAX_PAGES = Math.max(1, Number(process.env.SYNC_MAX_PAGES || 50)); // incremental cap per library
const SYNC_FULL_INTERVAL_HOURS = Math.max(0, Number(process.env.SYNC_FULL_INTERVAL_HOURS || 168)); // 0 = never re-full (deletions not reconciled)
const DETAIL_CACHE_MIN = Math.max(0, Number(process.env.DETAIL_CACHE_MIN || 60));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
const SERVER_ID = crypto.createHash('md5').update('fakemby:' + BASE_SERVER_NAME).digest('hex');

/* 源站配置：默认 czzy；可用 DATA_DIR/source-config.json 或 SOURCE_CONFIG_JSON 覆盖，
   方便接入其它 MacCMS 源（库分类/子分类/Referer/播放地址改写规则）。
   playRewrite: [{ pattern: "正则", replace: "替换串，可用 $1" }]，按顺序匹配，
   留空时使用内置的 czzyplay /share|/play -> /play/<id>/<key>/index.m3u8 规则。 */
const DEFAULT_SOURCE_CONFIG = {
  referer: (() => { try { return new URL(CZZY_API).origin + '/'; } catch { return 'https://changzhang.tv/'; } })(),
  playDomains: ['czzyplay.com'],
  playRewrite: [],
  libraries: [
    { type: 1, name: '电影', collection: 'movies', tmdb: true },
    { type: 2, name: '连续剧', collection: 'tvshows', tmdb: true },
    { type: 4, name: '动漫', collection: 'tvshows', tmdb: true },
    { type: 3, name: '综艺', collection: 'tvshows', tmdb: true },
    { type: 5, name: '短剧', collection: 'tvshows', tmdb: false },
    { type: 8, name: '体育', collection: 'tvshows', tmdb: false },
  ],
  subgenres: {
    1: [[101,'动作片'],[102,'喜剧片'],[103,'科幻片'],[104,'恐怖片'],[105,'爱情片'],[106,'剧情片'],[107,'战争片'],[6,'纪录片'],[108,'动画片'],[109,'伦理片']],
    2: [[201,'国产剧'],[202,'欧美剧'],[203,'香港剧'],[204,'韩国剧'],[205,'台湾剧'],[206,'日本剧'],[207,'海外剧'],[208,'泰国剧']],
    4: [[401,'国产动漫'],[402,'日韩动漫'],[403,'欧美动漫'],[404,'港台动漫'],[405,'海外动漫']],
    3: [[301,'大陆综艺'],[302,'港台综艺'],[303,'日韩综艺'],[304,'欧美综艺']],
    5: [[501,'都市脑洞'],[502,'古装仙侠'],[503,'反转爽文'],[504,'重生民国'],[505,'穿越年代'],[506,'现代言情'],[507,'闪婚离婚'],[508,'女恋总裁']],
    8: [[801,'足球'],[802,'篮球']],
  },
};
function loadSourceConfig() {
  let cfg = JSON.parse(JSON.stringify(DEFAULT_SOURCE_CONFIG));
  const merge = raw => {
    if (!raw || typeof raw !== 'object') return;
    if (raw.referer) cfg.referer = String(raw.referer);
    if (Array.isArray(raw.playDomains)) cfg.playDomains = raw.playDomains.map(String).filter(Boolean);
    if (Array.isArray(raw.playRewrite)) cfg.playRewrite = raw.playRewrite.filter(r => r && r.pattern && r.replace)
      .map(r => ({ pattern: String(r.pattern), replace: String(r.replace), flags: String(r.flags || 'i') }));
    if (Array.isArray(raw.libraries) && raw.libraries.length) cfg.libraries = raw.libraries;
    if (raw.subgenres && typeof raw.subgenres === 'object') cfg.subgenres = raw.subgenres;
  };
  try {
    const file = path.join(DATA_DIR, 'source-config.json');
    if (fs.existsSync(file)) merge(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (e) { console.error('[config] source-config.json 读取失败:', e.message); }
  if (process.env.SOURCE_CONFIG_JSON) {
    try { merge(JSON.parse(process.env.SOURCE_CONFIG_JSON)); }
    catch (e) { console.error('[config] SOURCE_CONFIG_JSON 解析失败:', e.message); }
  }
  if (process.env.SOURCE_REFERER) cfg.referer = process.env.SOURCE_REFERER;
  if (process.env.SOURCE_PLAY_DOMAINS) cfg.playDomains = process.env.SOURCE_PLAY_DOMAINS.split(',').map(x => x.trim()).filter(Boolean);
  if (process.env.SOURCE_PLAY_REWRITE_JSON) {
    try { merge({ playRewrite: JSON.parse(process.env.SOURCE_PLAY_REWRITE_JSON) }); }
    catch (e) { console.error('[config] SOURCE_PLAY_REWRITE_JSON 解析失败:', e.message); }
  }
  return cfg;
}
const SOURCE_CONFIG = loadSourceConfig();
const SITE_REFERER = SOURCE_CONFIG.referer;
const PLAY_DOMAINS = SOURCE_CONFIG.playDomains.map(d => String(d).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const PLAY_REWRITE_RULES = [];
for (const rule of (SOURCE_CONFIG.playRewrite || [])) {
  try { PLAY_REWRITE_RULES.push({ re: new RegExp(rule.pattern, String(rule.flags || 'i').replace(/g/g, '')), replace: rule.replace }); }
  catch (e) { console.error('[config] playRewrite 正则无效:', e.message); }
}
if (!PLAY_REWRITE_RULES.length && PLAY_DOMAINS.length) {
  const hostRe = '(?:[A-Za-z0-9-]+\\.)*(?:' + PLAY_DOMAINS.join('|') + ')';
  PLAY_REWRITE_RULES.push({
    re: new RegExp('^https:\\/\\/(' + hostRe + ')\\/(?:share|play)\\/([1-9]\\d*)\\/([A-Za-z0-9_-]{1,64})(?:\\/index\\.m3u8)?\\/?(?:[?#].*)?$', 'i'),
    replace: 'https://$1/play/$2/$3/index.m3u8',
  });
}
const LIBRARIES = SOURCE_CONFIG.libraries.map(l => ({ type: Number(l.type), name: String(l.name), collection: l.collection === 'movies' ? 'movies' : 'tvshows' }));
const MOVIE_TYPES = new Set(LIBRARIES.filter(l => l.collection === 'movies').map(l => l.type));
const SUBGENRES = SOURCE_CONFIG.subgenres;
const TMDB_TYPES = SOURCE_CONFIG.libraries.filter(l => l.tmdb !== false).map(l => Number(l.type));
const SYNC_ONLY = (process.env.SYNC_ONLY_TYPES || '').split(',').map(s => Number(s.trim())).filter(Boolean);
const SYNC_LIBS = SYNC_ONLY.length ? LIBRARIES.filter(l => SYNC_ONLY.includes(l.type)) : LIBRARIES;
/* 缺父类的旧条目归位时只认配置里的库本体和子分类映射，不把所有 type_id<100 都当库本身：
   默认配置里 type_id=6 是电影库下的“纪录片”子分类，不是库本体。 */
const LIB_TYPE_SET = new Set(LIBRARIES.map(l => l.type));
const SUBGENRE_PARENT = new Map();
for (const [parent, subs] of Object.entries(SUBGENRES || {})) {
  for (const entry of (Array.isArray(subs) ? subs : [])) {
    const sub = Number(Array.isArray(entry) ? entry[0] : entry);
    if (sub > 0 && !SUBGENRE_PARENT.has(sub)) SUBGENRE_PARENT.set(sub, Number(parent));
  }
}
const FALLBACK_PARENT_TYPES = new Map();
for (const lib of LIBRARIES) if (lib.type > 0 && lib.type < 100) FALLBACK_PARENT_TYPES.set(lib.type, lib.type);
for (const [sub, parent] of SUBGENRE_PARENT) {
  if (sub > 0 && sub < 100 && !LIB_TYPE_SET.has(sub)) FALLBACK_PARENT_TYPES.set(sub, parent);
}

/* ---------------- local DB (node:sqlite, zero deps) ---------------- */
let db = null;
let ftsEnabled = false;
try {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(path.join(DATA_DIR, 'czzy.db'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS items(
      vod_id INTEGER PRIMARY KEY, type_id INTEGER, type_id_1 INTEGER,
      name TEXT, sub TEXT, year INTEGER, vod_time TEXT, vod_time_add INTEGER,
      first_seen_at INTEGER, json TEXT);
    CREATE INDEX IF NOT EXISTS idx_items_lib ON items(type_id_1, vod_time DESC, vod_id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_genre ON items(type_id, vod_time DESC, vod_id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_latest ON items(first_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_items_type_seen ON items(type_id_1, first_seen_at DESC, vod_id DESC);
    /* 首页/Rex 的 Items 请求通常没有 ParentId，只按 vod_time 排序。
       没有这个索引时 SQLite 会扫描整张 items（含 json）再临时排序，
       十万级条目在 EBS 上会把磁盘读满，请求 backlog 后表现为“连不上”。 */
    CREATE INDEX IF NOT EXISTS idx_items_time ON items(vod_time DESC, vod_id DESC);
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS detail_cache(vod_id INTEGER PRIMARY KEY, json TEXT, fetched_at INTEGER);
    CREATE TABLE IF NOT EXISTS userdata(item_id TEXT PRIMARY KEY, json TEXT);
    CREATE TABLE IF NOT EXISTS tmdb_matches(
      vod_id INTEGER PRIMARY KEY, tmdb_id INTEGER NOT NULL, media_type TEXT NOT NULL,
      season INTEGER, source TEXT, title TEXT, year INTEGER, matched_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_tmdb_matches_tmdb ON tmdb_matches(tmdb_id);
    CREATE TABLE IF NOT EXISTS users(
      id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL,
      salt TEXT NOT NULL, pass_hash TEXT NOT NULL, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS sessions(
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, client TEXT, device_id TEXT, device_name TEXT,
      ip TEXT, created_at INTEGER, last_seen_at INTEGER, expires_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS tmdb_failed(
      vod_id INTEGER PRIMARY KEY, error TEXT, attempts INTEGER DEFAULT 1, updated_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_tmdb_failed_updated ON tmdb_failed(updated_at);
    CREATE TABLE IF NOT EXISTS full_seen(
      lib_type INTEGER NOT NULL, vod_id INTEGER NOT NULL, PRIMARY KEY(lib_type, vod_id));`);
  /* 旧版把短剧等库本体（如 type_id=5）算成 type_id_1=0，掉进孤儿库浏览不到；
     按配置把已掉进孤儿库的存量归位（type_id=6 这类子分类按配置归回所属库）。 */
  const repairParent = db.prepare('UPDATE items SET type_id_1=? WHERE (type_id_1=0 OR type_id_1 IS NULL) AND type_id=?');
  for (const [typeId, parentId] of FALLBACK_PARENT_TYPES) repairParent.run(parentId, typeId);
  // migrate legacy userdata (item_id PK) to per-user rows
  const udCols = db.prepare("PRAGMA table_info(userdata)").all().map(c => c.name);
  if (!udCols.includes('user_id')) {
    db.exec(`CREATE TABLE userdata_v2(user_id TEXT, item_id TEXT, json TEXT, PRIMARY KEY(user_id,item_id));
      INSERT OR IGNORE INTO userdata_v2 SELECT 'legacy', item_id, json FROM userdata;
      DROP TABLE userdata; ALTER TABLE userdata_v2 RENAME TO userdata;`);
  }
  const itemCols = db.prepare("PRAGMA table_info(items)").all().map(c => c.name);
  if (!itemCols.includes('score')) db.exec('ALTER TABLE items ADD COLUMN score REAL');
  if (!itemCols.includes('play_hash')) db.exec('ALTER TABLE items ADD COLUMN play_hash TEXT');
  const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
  if (!userCols.includes('legacy_revoked')) db.exec('ALTER TABLE users ADD COLUMN legacy_revoked INTEGER DEFAULT 0');
  // FTS5 trigram 中文子串索引；SQLite 不支持时降级为 LIKE
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
        name, sub, content='items', content_rowid='vod_id', tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS items_fts_ai AFTER INSERT ON items BEGIN
        INSERT INTO items_fts(rowid,name,sub) VALUES(new.vod_id,new.name,new.sub); END;
      CREATE TRIGGER IF NOT EXISTS items_fts_ad AFTER DELETE ON items BEGIN
        INSERT INTO items_fts(items_fts,rowid,name,sub) VALUES('delete',old.vod_id,old.name,old.sub); END;
      CREATE TRIGGER IF NOT EXISTS items_fts_au AFTER UPDATE OF name,sub ON items BEGIN
        INSERT INTO items_fts(items_fts,rowid,name,sub) VALUES('delete',old.vod_id,old.name,old.sub);
        INSERT INTO items_fts(rowid,name,sub) VALUES(new.vod_id,new.name,new.sub); END;`);
    // 注意：FTS5 外部内容表的 SELECT COUNT(*) 读的是 content 表(items)，不是索引本身；
    // 必须看 items_fts_docsize 影子表判断索引是否真的建好，否则空索引在 UPDATE/DELETE 触发器
    // 执行 'delete' 时会报 database disk image is malformed。
    const itemCount = Number(db.prepare('SELECT COUNT(*) c FROM items').get().c);
    const indexedCount = Number(db.prepare('SELECT COUNT(*) c FROM items_fts_docsize').get().c);
    let needFtsRebuild = itemCount > 0 && indexedCount !== itemCount;
    if (!needFtsRebuild && itemCount > 0) {
      try { db.exec("INSERT INTO items_fts(items_fts) VALUES('integrity-check')"); }
      catch (e) { needFtsRebuild = true; }
    }
    if (needFtsRebuild) db.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')");
    ftsEnabled = true;
  } catch (e) {
    console.error('[db] FTS5 trigram 不可用，搜索将回退 LIKE:', e.message);
  }
} catch (e) {
  console.error('[db] node:sqlite unavailable (' + e.message + '), running live-only mode; use Node >=22.5 for incremental sync');
  db = null;
}
const metaGet = k => { if (!db) return null; const r = db.prepare('SELECT value FROM meta WHERE key=?').get(k); return r ? r.value : null; };
const metaSet = (k, v) => { if (db) db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v)); };
const metaDel = k => { if (db) db.prepare('DELETE FROM meta WHERE key=?').run(k); };
if (db) { const savedServerName = metaGet('server_name'); if (savedServerName) SERVER_NAME = savedServerName; }
if (db) {
  const savedDeadline = Number(metaGet('legacy_token_deadline') || 0);
  if (savedDeadline > 0) LEGACY_TOKEN_DEADLINE = savedDeadline;
  else {
    LEGACY_TOKEN_DEADLINE = Date.now() + LEGACY_TOKEN_GRACE_DAYS * 86400000;
    metaSet('legacy_token_deadline', LEGACY_TOKEN_DEADLINE);
  }
} else {
  LEGACY_TOKEN_DEADLINE = Date.now() + LEGACY_TOKEN_GRACE_DAYS * 86400000;
}

/* ---------------- TMDB aggregation matching state ---------------- */
const TMDB_BASE = process.env.TMDB_BASE || 'https://api.themoviedb.org/3';
const TMDB_DELAY_MS = Math.max(120, Number(process.env.TMDB_DELAY_MS || 320));
const TMDB_KEY_ENV = String(process.env.TMDB_API_KEY || '').trim();
function tmdbCryptoKey() {
  return crypto.scryptSync(SECRET, 'fakemby-tmdb-key-v1', 32);
}
function encryptMetaSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', tmdbCryptoKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}
function decryptMetaSecret(value) {
  const buf = Buffer.from(String(value || ''), 'base64');
  if (buf.length < 29) throw new Error('密文损坏');
  const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', tmdbCryptoKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}
function loadStoredTmdbKey() {
  if (!db) return '';
  const enc = metaGet('tmdb_api_key_enc');
  if (enc) {
    try { return decryptMetaSecret(enc); }
    catch (e) { console.error('[tmdb] 已保存的 API Key 无法解密（TOKEN_SECRET 变更？），请重新填写'); return ''; }
  }
  const legacy = String(metaGet('tmdb_api_key') || '');
  if (legacy) {
    try {
      metaSet('tmdb_api_key_enc', encryptMetaSecret(legacy));
      db.prepare('DELETE FROM meta WHERE key=?').run('tmdb_api_key');
    } catch (e) { console.error('[tmdb] API Key 加密迁移失败:', e.message); }
  }
  return legacy;
}
let TMDB_KEY = TMDB_KEY_ENV || loadStoredTmdbKey();
let TMDB_ENABLED = !!db && metaGet('tmdb_enabled') === '1';
const tmdbMap = new Map();
/* tmdbId -> Set<vod_id>，仅供 tv 匹配使用；列表/季查询按索引取兄弟季，避免每页全量扫描 tmdbMap。 */
const tmdbTvIndex = new Map();
function indexTmdbMatch(vodId, rec) {
  if (!rec || rec.mediaType !== 'tv' || !rec.tmdbId) return;
  const tid = Number(rec.tmdbId);
  let set = tmdbTvIndex.get(tid);
  if (!set) tmdbTvIndex.set(tid, set = new Set());
  set.add(Number(vodId));
}
function setTmdbMapEntry(vodId, rec) {
  const id = Number(vodId);
  const old = tmdbMap.get(id);
  if (old && old.mediaType === 'tv' && old.tmdbId) {
    const oldSet = tmdbTvIndex.get(Number(old.tmdbId));
    if (oldSet) { oldSet.delete(id); if (!oldSet.size) tmdbTvIndex.delete(Number(old.tmdbId)); }
  }
  tmdbMap.set(id, rec);
  indexTmdbMatch(id, rec);
}
function deleteTmdbMapEntry(vodId) {
  const id = Number(vodId);
  const old = tmdbMap.get(id);
  if (old && old.mediaType === 'tv' && old.tmdbId) {
    const set = tmdbTvIndex.get(Number(old.tmdbId));
    if (set) { set.delete(id); if (!set.size) tmdbTvIndex.delete(Number(old.tmdbId)); }
  }
  tmdbMap.delete(id);
}
if (db) {
  for (const r of db.prepare('SELECT vod_id,tmdb_id,media_type,season,source,title,year,matched_at FROM tmdb_matches').all()) {
    const rec = {
      tmdbId: Number(r.tmdb_id), mediaType: r.media_type, season: Number(r.season) || 0,
      source: r.source || 'auto', title: r.title || '', year: Number(r.year) || 0, matchedAt: Number(r.matched_at) || 0,
    };
    tmdbMap.set(Number(r.vod_id), rec);
    indexTmdbMatch(r.vod_id, rec);
  }
}
function readTmdbCursor() {
  try { const v = JSON.parse(metaGet('tmdb_full_cursor') || 'null'); return v && Number(v.firstSeen) >= 0 && Number(v.vodId) > 0 ? { firstSeen: Number(v.firstSeen), vodId: Number(v.vodId) } : null; }
  catch { return null; }
}
let tmdbFull = { running: false, stopRequested: false, started: metaGet('tmdb_full_started') === '1',
  done: metaGet('tmdb_full_done') === '1', cursor: readTmdbCursor(), processed: 0, matched: 0,
  failed: 0, skipped: 0, total: 0, current: '', startedAt: null, finishedAt: null, error: '' };
let tmdbInc = { running: false, stopRequested: false, cursor: readTmdbIncCursor(),
  since: Number(metaGet('tmdb_incremental_since') || 0),
  processed: 0, matched: 0, failed: 0, lastRunAt: null, error: '' };
const tmdbInFlight = new Map();
let tmdbIncTimer = null;
const tmdbRetry = { running: false, stopRequested: false, processed: 0, matched: 0,
  failed: 0, total: 0, current: '', startedAt: null, finishedAt: null, error: '' };
function tmdbMarkFailed(vodId, err) {
  if (!db) return;
  db.prepare(`INSERT INTO tmdb_failed(vod_id,error,attempts,updated_at) VALUES(?,?,1,?)
    ON CONFLICT(vod_id) DO UPDATE SET error=excluded.error, attempts=tmdb_failed.attempts+1, updated_at=excluded.updated_at`)
    .run(Number(vodId), String(err || '未匹配').slice(0, 300), Date.now());
}
function tmdbClearFailed(vodId) {
  if (db) db.prepare('DELETE FROM tmdb_failed WHERE vod_id=?').run(Number(vodId));
}
function tmdbFailedCount() {
  if (!db) return 0;
  return Number(db.prepare('SELECT COUNT(*) c FROM tmdb_failed').get().c);
}
function tmdbFailedItems(limit = 20) {
  if (!db) return [];
  return db.prepare(`SELECT f.vod_id, f.error, f.attempts, f.updated_at, i.name, i.year
    FROM tmdb_failed f LEFT JOIN items i ON i.vod_id=f.vod_id
    ORDER BY f.updated_at DESC LIMIT ?`).all(Math.max(1, Math.min(100, Number(limit) || 20))).map(r => ({
      vodId: Number(r.vod_id), name: r.name || ('#' + r.vod_id), year: r.year || undefined,
      error: r.error || '未匹配', attempts: Number(r.attempts) || 0, updatedAt: r.updated_at,
    }));
}
const libComplete = type => !!db && metaGet('full_done_' + type) === '1';
/* COUNT(*) on 12 万条 items 仍会扫一遍索引；首页会并发打很多
   Items 请求，逐个 count 会把本来已经变小的 I/O 又叠起来。
   查询计数按 SQL+参数缓存，同步写入新数据后统一失效。 */
const countCache = new Map();
const libraryCoverCache = new Map();
function localCount(clause, args = []) {
  const key = clause + JSON.stringify(args);
  if (countCache.has(key)) return countCache.get(key);
  const n = Number(db.prepare(`SELECT COUNT(*) c FROM items ${clause}`).get(...args).c);
  if (countCache.size > 500) countCache.clear();
  countCache.set(key, n);
  return n;
}
const libCount = type => db ? localCount('WHERE type_id_1=?', [type]) : 0;

/* ---------------- Emby users (multi-user, managed in panel) ---------------- */
const memUsers = new Map(); // fallback when sqlite unavailable
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
function listUsers() {
  if (db) return db.prepare('SELECT id, username, salt, pass_hash, created_at, legacy_revoked FROM users ORDER BY created_at').all();
  return [...memUsers.values()];
}
function findUser(username) {
  if (db) return db.prepare('SELECT id, username, salt, pass_hash, created_at, legacy_revoked FROM users WHERE username=?').get(String(username)) || null;
  return memUsers.get(String(username)) || null;
}
function createUser(username, password) {
  username = String(username || '').trim();
  if (!username || username.length > 64) throw Object.assign(new Error('用户名不能为空且不超过 64 字'), { status: 400 });
  if (!password || String(password).length < 1) throw Object.assign(new Error('密码不能为空'), { status: 400 });
  if (findUser(username)) throw Object.assign(new Error('用户名已存在'), { status: 409 });
  const salt = crypto.randomBytes(16).toString('hex');
  const user = { id: 'czzy-user-' + crypto.randomUUID().slice(0, 8), username, salt,
    pass_hash: hashPassword(password, salt), created_at: Date.now() };
  if (db) db.prepare('INSERT INTO users(id,username,salt,pass_hash,created_at) VALUES(?,?,?,?,?)')
    .run(user.id, user.username, user.salt, user.pass_hash, user.created_at);
  else memUsers.set(username, user);
  return user;
}
function deleteUser(id) {
  if (db) { db.prepare('DELETE FROM sessions WHERE user_id=?').run(id); db.prepare('DELETE FROM users WHERE id=?').run(id); db.prepare('DELETE FROM userdata WHERE user_id=?').run(id); }
  for (const [name, u] of memUsers) if (u.id === id) memUsers.delete(name);
  for (const k of [...userData.keys()]) if (k.startsWith(id + '|')) userData.delete(k);
}
function resetUserPassword(id, password) {
  if (!password) throw Object.assign(new Error('密码不能为空'), { status: 400 });
  const salt = crypto.randomBytes(16).toString('hex');
  const passHash = hashPassword(password, salt);
  if (db) {
    db.prepare('UPDATE users SET salt=?, pass_hash=?, legacy_revoked=1 WHERE id=?').run(salt, passHash, id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
  }
  for (const u of memUsers.values()) if (u.id === id) { u.salt = salt; u.pass_hash = passHash; u.legacy_revoked = 1; }
}
function verifyUser(username, password) {
  const u = findUser(username);
  if (!u) return null;
  const got = Buffer.from(hashPassword(password, u.salt), 'hex');
  const want = Buffer.from(u.pass_hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want) ? u : null;
}
const tokenFor = u => crypto.createHmac('sha256', SECRET).update(u.id + ':' + u.username + ':' + u.pass_hash).digest('hex');
const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const sessionTouch = new Map();
function createSession(u, info = {}) {
  if (!db) return tokenFor(u);
  const raw = 'sess_' + crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  db.prepare(`INSERT INTO sessions(token_hash,user_id,client,device_id,device_name,ip,created_at,last_seen_at,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(hashToken(raw), u.id, String(info.client || '').slice(0, 80),
    String(info.deviceId || '').slice(0, 120), String(info.deviceName || '').slice(0, 120),
    String(info.ip || '').slice(0, 64), now, now, now + TOKEN_TTL_DAYS * 86400000);
  return raw;
}
function listSessions(userId) {
  if (!db) return [];
  const rows = userId
    ? db.prepare(`SELECT s.token_hash,s.user_id,u.username,s.client,s.device_id,s.device_name,s.ip,s.created_at,s.last_seen_at,s.expires_at
        FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.user_id=? ORDER BY s.last_seen_at DESC`).all(userId)
    : db.prepare(`SELECT s.token_hash,s.user_id,u.username,s.client,s.device_id,s.device_name,s.ip,s.created_at,s.last_seen_at,s.expires_at
        FROM sessions s JOIN users u ON u.id=s.user_id ORDER BY s.last_seen_at DESC`).all();
  return rows.map(r => ({ id: String(r.token_hash).slice(0, 12), tokenHash: r.token_hash, userId: r.user_id,
    username: r.username, client: r.client || '', deviceId: r.device_id || '', deviceName: r.device_name || '',
    ip: r.ip || '', createdAt: r.created_at, lastSeenAt: r.last_seen_at, expiresAt: r.expires_at }));
}
function revokeSession(idOrHash) {
  if (!db) return false;
  const raw = String(idOrHash || '');
  if (raw.length === 64) return db.prepare('DELETE FROM sessions WHERE token_hash=?').run(raw).changes > 0;
  const rows = db.prepare('SELECT token_hash FROM sessions WHERE token_hash LIKE ?').all(raw + '%');
  if (rows.length !== 1) return false;
  return db.prepare('DELETE FROM sessions WHERE token_hash=?').run(rows[0].token_hash).changes > 0;
}
function revokeUserSessions(id) {
  if (!db) return 0;
  const n = db.prepare('DELETE FROM sessions WHERE user_id=?').run(id).changes;
  db.prepare('UPDATE users SET legacy_revoked=1 WHERE id=?').run(id);
  for (const k of [...sessionTouch.keys()]) if (k.startsWith(id + ':')) sessionTouch.delete(k);
  return n;
}
function userByToken(token) {
  if (!token) return null;
  if (String(token).startsWith('sess_') && db) {
    const th = hashToken(token);
    const row = db.prepare(`SELECT s.user_id,s.expires_at,s.last_seen_at,u.id,u.username,u.salt,u.pass_hash,u.created_at,u.legacy_revoked
      FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`).get(th);
    if (!row) return null;
    const now = Date.now();
    if (Number(row.expires_at || 0) <= now) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(th); return null; }
    const key = row.user_id + ':' + th;
    if (now - (sessionTouch.get(key) || 0) > 300000) {
      sessionTouch.set(key, now);
      const exp = now + TOKEN_TTL_DAYS * 86400000;
      try { db.prepare('UPDATE sessions SET last_seen_at=?, expires_at=? WHERE token_hash=?').run(now, exp, th); } catch {}
    }
    return { id: row.id, username: row.username, salt: row.salt, pass_hash: row.pass_hash, created_at: row.created_at, legacy_revoked: row.legacy_revoked };
  }
  // 旧版无时间戳的 HMAC token 只在迁移宽限期内兼容，过期后必须重新登录拿 sess_ 会话
  if (!LEGACY_TOKEN_DEADLINE || Date.now() > LEGACY_TOKEN_DEADLINE) return null;
  for (const u of listUsers()) {
    if (u.legacy_revoked) continue;
    const want = tokenFor(u);
    if (token.length === want.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(want))) return u;
  }
  return null;
}
/* 登录失败限流：按来源 IP / 账号计数，避免面板与 Emby 登录被暴力尝试。 */
const loginFailures = new Map();
function clientIp(req) { return String((req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/, ''); }
function loginLimitRetry(key) {
  const e = loginFailures.get(key);
  if (!e) return 0;
  const now = Date.now();
  if (e.blockedUntil && e.blockedUntil > now) return Math.ceil((e.blockedUntil - now) / 1000);
  if (now - e.first > 15 * 60000) { loginFailures.delete(key); return 0; }
  return 0;
}
function recordLoginFailure(key, maxFails = 8, blockMs = 10 * 60000) {
  const now = Date.now();
  let e = loginFailures.get(key);
  if (!e || now - e.first > 15 * 60000) e = { count: 0, first: now, blockedUntil: 0 };
  e.count++;
  if (e.count >= maxFails) e.blockedUntil = now + blockMs;
  loginFailures.set(key, e);
  if (loginFailures.size > 2000) { for (const [k, v] of loginFailures) if (v.blockedUntil < now && now - v.first > 900000) loginFailures.delete(k); }
}
function clearLoginFailures(key) { loginFailures.delete(key); }
if (SEED_USERNAME && SEED_PASSWORD && !findUser(SEED_USERNAME)) {
  try { createUser(SEED_USERNAME, SEED_PASSWORD); console.log('[users] seeded Emby user from env:', SEED_USERNAME); }
  catch (e) { console.error('[users] seed failed:', e.message); }
}

/* metadata fields kept locally (vod_play_url/content excluded: play data
   is fetched on demand; full rows averaged 2-17KB, trimmed ~0.6KB) */
const KEEP = ['vod_id','vod_name','vod_sub','vod_en','type_id','type_id_1','type_name','vod_time','vod_time_add',
  'vod_year','vod_pubdate','vod_score','vod_class','vod_actor','vod_director','vod_area','vod_lang','vod_pic',
  'vod_pic_slide','vod_douban_id','vod_isend','vod_remarks','vod_total','vod_serial','vod_blurb'];
function trimVod(v) { const o = {}; for (const k of KEEP) if (v[k] !== undefined) o[k] = v[k]; return o; }
const playHashOf = v => crypto.createHash('sha1').update(String((v && v.vod_play_url) || '')).digest('hex');
function rowToVod(row) { const v = JSON.parse(row.json); v._first_seen_at = row.first_seen_at; return v; }
function localVod(id) {
  if (!db) return null;
  const row = db.prepare('SELECT json, first_seen_at FROM items WHERE vod_id=?').get(Number(id));
  return row ? rowToVod(row) : null;
}
/* Library 封面：取该库最新、且确实有海报的条目，作为 Emby 文件夹封面。 */
function libraryCover(type) {
  if (!db) return {};
  if (libraryCoverCache.has(type)) return libraryCoverCache.get(type);
  const rows = db.prepare('SELECT json FROM items WHERE type_id_1=? ORDER BY vod_time DESC LIMIT 60').all(type);
  let cover = {};
  for (const row of rows) {
    try {
      const vod = JSON.parse(row.json);
      if (vod.vod_pic) { cover = { pic: vod.vod_pic, slide: vod.vod_pic_slide || '' }; break; }
    } catch {}
  }
  libraryCoverCache.set(type, cover);
  return cover;
}

/* ---------------- czzy source ---------------- */
const cache = new Map();
/* opts.timeout/attempts: user-facing calls pass shorter values so a slow
   source fails fast instead of hanging the player past its timeout;
   sync keeps the patient defaults. */
async function czzy(fields, ttl = 300000, opts = {}) {
  const timeout = opts.timeout || 20000;
  const attempts = opts.attempts || 3;
  const key = JSON.stringify(fields);
  if (ttl > 0) { const hit = cache.get(key); if (hit && Date.now() - hit.at < ttl) return hit.data; }
  const qs = Object.entries(fields).filter(([, v]) => v !== '' && v != null)
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(CZZY_API + '?' + qs, {
        headers: { 'User-Agent': UA, Referer: SITE_REFERER },
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) throw new Error('czzy HTTP ' + res.status);
      const data = await res.json();
      if (!data || Number(data.code) !== 1 || !Array.isArray(data.list)) throw new Error('czzy bad payload');
      if (ttl > 0) { if (cache.size > 500) cache.clear(); cache.set(key, { at: Date.now(), data }); }
      return data;
    } catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 600 * (attempt + 1))); }
  }
  throw lastErr;
}
const clean = v => String(v == null ? '' : v).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
function shareToPlay(url) {
  const raw = String(url || '').trim();
  if (!PLAY_REWRITE_RULES.length) return raw;
  for (const rule of PLAY_REWRITE_RULES) {
    if (rule.re.test(raw)) return raw.replace(rule.re, rule.replace);
  }
  return raw;
}
function parseGroups(vod) {
  const names = String(vod.vod_play_from || '').split('$$$');
  const blocks = String(vod.vod_play_url || '').split('$$$');
  const groups = [];
  blocks.forEach((block, i) => {
    const entries = [];
    for (const raw of block.split('#')) {
      const text = String(raw || '').trim(); if (!text) continue;
      const cut = text.indexOf('$');
      const label = clean(cut >= 0 ? text.slice(0, cut) : '正片') || ('第' + (entries.length + 1) + '集');
      const url = shareToPlay(clean(cut >= 0 ? text.slice(cut + 1) : text));
      if (/^https?:\/\//.test(url)) entries.push({ label, url });
    }
    if (entries.length) groups.push({ name: clean(names[i]) || ('线路' + (groups.length + 1)), entries });
  });
  return groups;
}
function episodesOf(vod) {
  const groups = parseGroups(vod);
  if (!groups.length) return [];
  let base = groups[0];
  for (const g of groups) if (g.entries.length > base.entries.length) base = g;
  return base.entries.map((entry, index) => {
    const sources = [];
    for (const g of groups) {
      const pos = g.entries[index];
      const cand = pos && pos.label === entry.label ? pos
        : (g.entries.length === base.entries.length ? pos : g.entries.find(e => e.label === entry.label));
      if (cand) sources.push({ name: g.name, url: cand.url });
    }
    const num = /(?:第\s*)?(\d+)\s*(?:集|话|話|回|期)/.exec(entry.label) || /^(\d+)$/.exec(entry.label);
    return { label: entry.label, index, number: num ? Number(num[1]) : index + 1, sources };
  }).filter(e => e.sources.length);
}
/* 父类优先取源站 type_id_1；缺失/为 0（包括字符串 "0"）时按配置还原：
   库本体（如短剧 type_id=5）父类为自身，子分类（如电影下的 6=纪录片）归回所属库，
   旧的 type_id>=100 约定仍按 floor(type_id/100)。 */
function parentTypeOf(vod) {
  const t = Number(vod.type_id || 0);
  const p = Number(vod.type_id_1 || 0);
  if (Number.isFinite(p) && p > 0) return p;
  if (FALLBACK_PARENT_TYPES.has(t)) return FALLBACK_PARENT_TYPES.get(t);
  return t >= 100 ? Math.floor(t / 100) : t;
}
function isMovie(vod) {
  const parent = parentTypeOf(vod);
  return MOVIE_TYPES.size ? MOVIE_TYPES.has(parent) : parent === 1;
}
function epCount(vod) {
  if (vod.vod_play_url) return episodesOf(vod).length;
  return Number(vod.vod_serial) || Number(vod.vod_total) || undefined;
}

/* ---------------- TMDB aggregation matching ----------------
   只在显式开启且配置 Key 后运行。匹配结果写入 tmdb_matches，
   Emby 的 Movie/Series 通过 ProviderIds.Tmdb 暴露，Forward/Rex 才能做聚合。
   全量扫描按 first_seen_at DESC 从新入库向旧库走，可随时停止；
   增量游标独立保存，不受全量停止影响。 */
const tmdbSleep = ms => new Promise(r => setTimeout(r, ms));
const tmdbSearchCache = new Map();
const tmdbSeasonCache = new Map();

function tmdbKeyOf(k) {
  const key = String(k == null ? TMDB_KEY : k).trim().replace(/^Bearer\s+/i, '').trim();
  if (!key) throw Object.assign(new Error('请先填写 TMDB API Key'), { status: 400 });
  return key;
}
async function tmdbGet(path, params = {}, key = TMDB_KEY, attempt = 0) {
  const apiKey = tmdbKeyOf(key);
  const u = new URL(TMDB_BASE + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  const headers = { accept: 'application/json' };
  if (apiKey.startsWith('eyJ')) headers.Authorization = 'Bearer ' + apiKey;
  else u.searchParams.set('api_key', apiKey);
  let res;
  try {
    res = await fetch(u, { headers, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    const err = new Error('TMDB 请求失败：' + (e && e.message ? e.message : '网络错误'));
    err.status = 502; throw err;
  }
  if (res.status === 429 && attempt < 2) {
    const retry = Number(res.headers.get('retry-after')) || (attempt + 1) * 3;
    await tmdbSleep(Math.min(10000, retry * 1000));
    return tmdbGet(path, params, key, attempt + 1);
  }
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = d.status_message || d.message || ''; } catch {}
    const err = new Error('TMDB HTTP ' + res.status + (detail ? '：' + detail : ''));
    err.status = res.status === 401 ? 401 : (res.status === 404 ? 404 : 502);
    throw err;
  }
  return await res.json();
}
async function tmdbValidateKey(key) {
  try { await tmdbGet('/configuration', {}, key); return true; }
  catch (e) {
    if (e.status === 401) throw Object.assign(new Error('TMDB API Key 无效或无权限'), { status: 400 });
    throw e;
  }
}
async function tmdbSaveKey(key) {
  const k = String(key || '').trim().replace(/^Bearer\s+/i, '').trim();
  if (!k) return false;
  await tmdbValidateKey(k);
  if (db) {
    metaSet('tmdb_api_key_enc', encryptMetaSecret(k));
    db.prepare('DELETE FROM meta WHERE key=?').run('tmdb_api_key');
  }
  TMDB_KEY = k;
  return true;
}
function readTmdbIncCursor() {
  try {
    const v = JSON.parse(metaGet('tmdb_incremental_cursor') || 'null');
    if (v && Number(v.firstSeen) >= 0 && Number(v.vodId) >= 0) return { firstSeen: Number(v.firstSeen), vodId: Number(v.vodId) };
  } catch {}
  const since = Number(metaGet('tmdb_incremental_since') || 0);
  return since > 0 ? { firstSeen: since, vodId: 0 } : null;
}
function tmdbIncCursor() {
  if (!tmdbInc.cursor) tmdbInc.cursor = readTmdbIncCursor();
  return tmdbInc.cursor;
}
function setTmdbIncCursor(cursor) {
  tmdbInc.cursor = cursor;
  if (db) {
    metaSet('tmdb_incremental_cursor', JSON.stringify(cursor));
    metaSet('tmdb_incremental_since', cursor.firstSeen);
  }
}
const tmdbTypeSql = () => 'IN (' + (TMDB_TYPES.length ? TMDB_TYPES : [1,2,3,4]).join(',') + ')';
function tmdbEligibleCount() { return db ? localCount('WHERE type_id_1 ' + tmdbTypeSql()) : 0; }
function tmdbMatchedCount() {
  if (!db) return 0;
  return Number(db.prepare(`SELECT COUNT(*) c FROM tmdb_matches m JOIN items i ON i.vod_id=m.vod_id WHERE i.type_id_1 ${tmdbTypeSql()}`).get().c);
}
function tmdbStatus() {
  return {
    enabled: TMDB_ENABLED, keySet: !!TMDB_KEY, keyFromEnv: !!TMDB_KEY_ENV,
    eligible: tmdbEligibleCount(), matched: tmdbMatchedCount(), failedCount: tmdbFailedCount(),
    failedItems: tmdbFailedItems(20),
    retry: { running: tmdbRetry.running, processed: tmdbRetry.processed, matched: tmdbRetry.matched,
      failed: tmdbRetry.failed, total: tmdbRetry.total, current: tmdbRetry.current,
      startedAt: tmdbRetry.startedAt, finishedAt: tmdbRetry.finishedAt, error: tmdbRetry.error },
    full: { running: tmdbFull.running, stopRequested: tmdbFull.stopRequested, started: tmdbFull.started,
      done: tmdbFull.done, cursor: !!tmdbFull.cursor, processed: tmdbFull.processed, matched: tmdbFull.matched,
      failed: tmdbFull.failed, skipped: tmdbFull.skipped, total: tmdbFull.total,
      current: tmdbFull.current, startedAt: tmdbFull.startedAt, finishedAt: tmdbFull.finishedAt, error: tmdbFull.error },
    incremental: { running: tmdbInc.running, since: tmdbInc.cursor ? tmdbInc.cursor.firstSeen : 0,
      processed: tmdbInc.processed, matched: tmdbInc.matched, failed: tmdbInc.failed,
      lastRunAt: tmdbInc.lastRunAt, error: tmdbInc.error },
  };
}
function tmdbNormTitle(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}
function tmdbStripQuality(value) {
  return String(value == null ? '' : value)
    .replace(/普通话版?|国语版?|粤语版?|日语版?|英语版?|中配版?|原声版?|台配版?|港配版?/g, '')
    .replace(/未删减版?|修复版?|重映版?|完整版|导演剪辑版|加更版|会员版|抢先版|高清版?|超清版?|蓝光版?|tc版?/gi, '')
    .replace(/\b(?:hd|bluray|blu-ray|web-?dl|hdtv|4k|2160p|1080p|720p)\b/gi, '');
}
function tmdbBaseTitle(value) {
  return tmdbNormTitle(tmdbStripQuality(value).replace(/第\s*(?:[0-9]+|[一二三四五六七八九十]+)\s*[季部篇]/g, ''));
}
function tmdbSeasonOf(value) {
  const m = /第\s*([0-9]+|[一二三四五六七八九十]+)\s*[季部期]/.exec(String(value || ''));
  if (!m) return 1;
  if (/^\d+$/.test(m[1])) return Number(m[1]);
  const digits = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  if (m[1] === '十') return 10;
  if (m[1].length === 1) return digits[m[1]] || 1;
  if (m[1][0] === '十') return 10 + (digits[m[1][1]] || 0);
  if (m[1][1] === '十') return (digits[m[1][0]] || 0) * 10 + (digits[m[1][2]] || 0);
  return 1;
}
function tmdbTitleScore(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.6 + 0.35 * Math.min(a.length, b.length) / Math.max(a.length, b.length);
  const grams = text => { const out = new Set(); for (let i = 0; i < text.length - 1; i++) out.add(text.slice(i, i + 2)); if (text.length === 1) out.add(text); return out; };
  const ga = grams(a), gb = grams(b); let shared = 0;
  for (const g of ga) if (gb.has(g)) shared++;
  return ga.size && gb.size ? shared / (ga.size + gb.size - shared) : 0;
}
function tmdbYearOf(value) { return Number(String(value || '').slice(0, 4)) || 0; }
function tmdbSourceYear(vod) {
  return tmdbYearOf(vod.vod_year) || tmdbYearOf(vod.vod_pubdate) || 0;
}
function tmdbSourceType(vod) { return isMovie(vod) ? 'movie' : 'tv'; }
function tmdbSourceSeason(vod) { return isMovie(vod) ? 0 : tmdbSeasonOf(vod.vod_name); }
async function tmdbSeasonYear(tvId, season) {
  if (!season) return 0;
  const key = String(tvId) + ':' + String(season);
  if (tmdbSeasonCache.has(key)) return tmdbSeasonCache.get(key);
  let year = 0;
  try {
    const d = await tmdbGet('/tv/' + tvId + '/season/' + season, { language: 'zh-CN' });
    year = tmdbYearOf(d && d.air_date);
  } catch (e) { if (e.status !== 404) throw e; }
  if (tmdbSeasonCache.size > 500) tmdbSeasonCache.clear();
  tmdbSeasonCache.set(key, year);
  return year;
}
async function tmdbSearchCandidates(vod, type) {
  const queries = [];
  const base = tmdbBaseTitle(vod.vod_name);
  if (base) queries.push(base);
  const full = clean(vod.vod_name);
  if (full && full !== base) queries.push(full);
  const endpoint = type === 'movie' ? '/search/movie' : '/search/tv';
  const out = new Map();
  for (const query of queries) {
    const cacheKey = type + '|' + query;
    let data;
    if (tmdbSearchCache.has(cacheKey)) data = tmdbSearchCache.get(cacheKey);
    else {
      const params = { query, language: 'zh-CN', include_adult: 'false' };
      data = await tmdbGet(endpoint, params);
      if (tmdbSearchCache.size > 300) tmdbSearchCache.clear();
      tmdbSearchCache.set(cacheKey, data);
    }
    for (const item of (data.results || [])) {
      const names = [item.title, item.name, item.original_title, item.original_name].filter(Boolean);
      let score = 0;
      for (const n of names) score = Math.max(score, tmdbTitleScore(base || full, tmdbBaseTitle(n)));
      if (score < 0.72) continue;
      const old = out.get(item.id);
      if (!old || score > old.score) out.set(item.id, { item, score });
    }
    if (out.size >= 8) break;
  }
  return [...out.values()].sort((a, b) => b.score - a.score ||
    (Number(b.item.popularity || 0) - Number(a.item.popularity || 0))).slice(0, 8);
}
async function tmdbAutoMatch(vod) {
  const type = tmdbSourceType(vod);
  const season = type === 'tv' ? tmdbSourceSeason(vod) : 0;
  const year = tmdbSourceYear(vod);
  const candidates = await tmdbSearchCandidates(vod, type);
  let best = null, bestScore = 0, bestYearDiff = Infinity;
  for (const { item, score } of candidates) {
    const firstYear = tmdbYearOf(type === 'movie' ? item.release_date : item.first_air_date);
    let expectedYear = firstYear;
    if (type === 'tv') {
      if (item.number_of_seasons && season > Number(item.number_of_seasons)) continue;
      if (season > 1) expectedYear = await tmdbSeasonYear(item.id, season);
      if (expectedYear && year && Math.abs(year - expectedYear) > 1) continue;
      if (!expectedYear && firstYear && year && year < firstYear - 1) continue;
    } else if (firstYear && year && Math.abs(year - firstYear) > 1) continue;
    const diff = year && expectedYear ? Math.abs(year - expectedYear) : 999;
    if (score > bestScore || (score === bestScore && diff < bestYearDiff)) {
      bestScore = score; bestYearDiff = diff; best = item;
    }
  }
  if (!best) return null;
  return { tmdbId: Number(best.id), mediaType: type, season,
    title: clean(best.title || best.name || best.original_title || best.original_name),
    year: tmdbYearOf(type === 'movie' ? best.release_date : best.first_air_date), score: bestScore };
}
async function tmdbManualMatch(vod, id, mediaType) {
  const n = Number(String(id || '').replace(/[^0-9]/g, ''));
  if (!n) throw Object.assign(new Error('TMDB ID 必须是正整数'), { status: 400 });
  const preferred = mediaType === 'movie' || mediaType === 'tv' ? mediaType : tmdbSourceType(vod);
  const types = mediaType ? [preferred] : [preferred, preferred === 'movie' ? 'tv' : 'movie'];
  let lastErr = null, chosen = null, details = null;
  for (const type of types) {
    try {
      details = await tmdbGet('/' + type + '/' + n, { language: 'zh-CN' });
      chosen = type; break;
    } catch (e) { lastErr = e; if (e.status !== 404) throw e; }
  }
  if (!chosen) throw Object.assign(new Error('TMDB ID 不存在，或类型不匹配'), { status: 404 });
  return { tmdbId: n, mediaType: chosen, season: chosen === 'tv' ? tmdbSourceSeason(vod) : 0,
    title: clean(details.title || details.name || details.original_title || details.original_name),
    year: tmdbYearOf(chosen === 'movie' ? details.release_date : details.first_air_date), score: 1 };
}
function saveTmdbMatch(vod, match, source) {
  const id = Number(vod.vod_id);
  const rec = { tmdbId: Number(match.tmdbId), mediaType: match.mediaType,
    season: Number(match.season) || 0, source: source || 'auto', title: clean(match.title || ''),
    year: Number(match.year) || 0, matchedAt: Date.now() };
  if (db) db.prepare(`INSERT INTO tmdb_matches(vod_id,tmdb_id,media_type,season,source,title,year,matched_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(vod_id) DO UPDATE SET tmdb_id=excluded.tmdb_id,
    media_type=excluded.media_type, season=excluded.season, source=excluded.source,
    title=excluded.title, year=excluded.year, matched_at=excluded.matched_at`)
    .run(id, rec.tmdbId, rec.mediaType, rec.season, rec.source, rec.title, rec.year, rec.matchedAt);
  setTmdbMapEntry(id, rec);
  return rec;
}
async function tmdbMatchVod(vod, opts = {}) {
  if (!TMDB_ENABLED) throw Object.assign(new Error('TMDB 聚合匹配未开启'), { status: 400 });
  if (!TMDB_KEY) throw Object.assign(new Error('请先填写 TMDB API Key'), { status: 400 });
  const id = Number(vod.vod_id);
  const existing = tmdbMap.get(id);
  if (existing && !opts.force) return existing;
  // 同一作品正在后台匹配时，手动匹配等它结束再执行，而不是直接返回“匹配失败”。
  if (tmdbInFlight.has(id)) {
    try { await tmdbInFlight.get(id); } catch {}
    if (!opts.force) return tmdbMap.get(id) || null;
  }
  const job = (async () => {
    const match = opts.manualId
      ? await tmdbManualMatch(vod, opts.manualId, opts.manualType)
      : await tmdbAutoMatch(vod);
    if (!match) { if (!opts.manualId) tmdbMarkFailed(id, '未匹配到可靠的 TMDB 条目'); return null; }
    tmdbClearFailed(id);
    return saveTmdbMatch(vod, match, opts.manualId ? 'manual' : 'auto');
  })();
  tmdbInFlight.set(id, job);
  try { return await job; }
  finally { if (tmdbInFlight.get(id) === job) tmdbInFlight.delete(id); }
}
function startTmdbFull(reset = false) {
  if (!TMDB_ENABLED) throw Object.assign(new Error('TMDB 聚合匹配未开启'), { status: 400 });
  if (!TMDB_KEY) throw Object.assign(new Error('请先填写 TMDB API Key'), { status: 400 });
  if (tmdbFull.running) return false;
  if (tmdbFull.done && !reset) return false;
  if (reset) {
    tmdbFull.cursor = null; tmdbFull.done = false; tmdbFull.error = '';
    metaSet('tmdb_full_done', '0'); metaSet('tmdb_full_cursor', '');
  }
  tmdbFull.started = true;
  metaSet('tmdb_full_started', '1');
  runTmdbFull().catch(e => { console.error('[tmdb] full failed:', e.message); });
  return true;
}
function stopTmdbFull() { tmdbFull.stopRequested = true; }
async function runTmdbFull() {
  if (tmdbFull.running) return;
  tmdbFull.running = true; tmdbFull.stopRequested = false;
  tmdbFull.startedAt = new Date().toISOString(); tmdbFull.finishedAt = null;
  tmdbFull.processed = 0; tmdbFull.matched = 0; tmdbFull.failed = 0; tmdbFull.skipped = 0; tmdbFull.error = '';
  tmdbFull.total = tmdbEligibleCount();
  console.log('[tmdb] full scan start: eligible=' + tmdbFull.total);
  try {
    while (TMDB_ENABLED && !tmdbFull.stopRequested) {
      const args = [];
      let where = 'WHERE type_id_1 ' + tmdbTypeSql();
      if (tmdbFull.cursor) {
        where += ' AND (first_seen_at < ? OR (first_seen_at = ? AND vod_id < ?))';
        args.push(tmdbFull.cursor.firstSeen, tmdbFull.cursor.firstSeen, tmdbFull.cursor.vodId);
      }
      const rows = db.prepare(`SELECT vod_id, first_seen_at, json FROM items ${where}
        ORDER BY first_seen_at DESC, vod_id DESC LIMIT 20`).all(...args);
      if (!rows.length) break;
      for (const row of rows) {
        if (!TMDB_ENABLED || tmdbFull.stopRequested) break;
        const vod = rowToVod(row);
        tmdbFull.current = clean(vod.vod_name);
        tmdbFull.processed++;
        try {
          if (tmdbMap.has(Number(row.vod_id))) { tmdbFull.skipped++; tmdbClearFailed(row.vod_id); }
          else if (await tmdbMatchVod(vod)) { tmdbFull.matched++; tmdbClearFailed(row.vod_id); }
          else tmdbFull.failed++;
        } catch (e) {
          tmdbFull.failed++;
          tmdbFull.error = e.message;
          tmdbMarkFailed(row.vod_id, e.message);
          if (e.status === 401) tmdbFull.stopRequested = true;
          console.error('[tmdb] match failed #' + row.vod_id + ':', e.message);
        }
        const cursor = { firstSeen: Number(row.first_seen_at) || 0, vodId: Number(row.vod_id) };
        tmdbFull.cursor = cursor;
        metaSet('tmdb_full_cursor', JSON.stringify(cursor));
        await tmdbSleep(TMDB_DELAY_MS);
      }
    }
    if (!tmdbFull.stopRequested && TMDB_ENABLED) {
      tmdbFull.done = true;
      metaSet('tmdb_full_done', '1');
      console.log('[tmdb] full scan done: processed=' + tmdbFull.processed + ' matched=' + tmdbFull.matched + ' failed=' + tmdbFull.failed);
    } else {
      console.log('[tmdb] full scan paused: processed=' + tmdbFull.processed);
    }
  } catch (e) {
    tmdbFull.error = e.message;
    console.error('[tmdb] full scan error:', e.message);
  } finally {
    tmdbFull.running = false; tmdbFull.stopRequested = false; tmdbFull.current = '';
    tmdbFull.finishedAt = new Date().toISOString();
  }
}
function scheduleTmdbIncremental() {
  if (!TMDB_ENABLED || !TMDB_KEY) return;
  clearTimeout(tmdbIncTimer);
  tmdbIncTimer = setTimeout(() => { runTmdbIncremental().catch(e => console.error('[tmdb] incremental failed:', e.message)); }, 1500);
  if (tmdbIncTimer.unref) tmdbIncTimer.unref();
}
async function runTmdbIncremental() {
  if (!TMDB_ENABLED || !TMDB_KEY || tmdbInc.running) return;
  tmdbInc.running = true; tmdbInc.stopRequested = false;
  tmdbInc.processed = 0; tmdbInc.matched = 0; tmdbInc.failed = 0; tmdbInc.error = '';
  tmdbInc.lastRunAt = new Date().toISOString();
  let cursor = tmdbIncCursor();
  if (!cursor) { cursor = { firstSeen: Date.now(), vodId: 0 }; setTmdbIncCursor(cursor); }
  console.log('[tmdb] incremental start from ' + cursor.firstSeen);
  try {
    while (TMDB_ENABLED && !tmdbInc.stopRequested) {
      const rows = db.prepare(`SELECT vod_id, first_seen_at, json FROM items
        WHERE type_id_1 ${tmdbTypeSql()}
          AND (first_seen_at > ? OR (first_seen_at = ? AND vod_id > ?))
        ORDER BY first_seen_at ASC, vod_id ASC LIMIT 50`)
        .all(cursor.firstSeen, cursor.firstSeen, cursor.vodId);
      if (!rows.length) break;
      for (const row of rows) {
        if (!TMDB_ENABLED || tmdbInc.stopRequested) break;
        const vod = rowToVod(row);
        try {
          if (tmdbMap.has(Number(row.vod_id))) { tmdbInc.processed++; tmdbClearFailed(row.vod_id); }
          else if (await tmdbMatchVod(vod)) { tmdbInc.matched++; tmdbInc.processed++; tmdbClearFailed(row.vod_id); }
          else tmdbInc.failed++;
        } catch (e) {
          tmdbInc.failed++; tmdbInc.error = e.message;
          tmdbMarkFailed(row.vod_id, e.message);
          if (e.status === 401) tmdbInc.stopRequested = true;
          console.error('[tmdb] incremental match failed #' + row.vod_id + ':', e.message);
        }
        cursor = { firstSeen: Number(row.first_seen_at) || 0, vodId: Number(row.vod_id) };
        setTmdbIncCursor(cursor);
        await tmdbSleep(TMDB_DELAY_MS);
      }
    }
    console.log('[tmdb] incremental done: processed=' + tmdbInc.processed + ' matched=' + tmdbInc.matched + ' failed=' + tmdbInc.failed);
  } catch (e) {
    tmdbInc.error = e.message;
    console.error('[tmdb] incremental error:', e.message);
  } finally { tmdbInc.running = false; tmdbInc.stopRequested = false; }
}
async function runTmdbRetryFailed() {
  if (!db || !TMDB_ENABLED || !TMDB_KEY || tmdbRetry.running) return;
  tmdbRetry.running = true; tmdbRetry.stopRequested = false;
  tmdbRetry.processed = 0; tmdbRetry.matched = 0; tmdbRetry.failed = 0;
  tmdbRetry.error = ''; tmdbRetry.startedAt = new Date().toISOString(); tmdbRetry.finishedAt = null;
  tmdbRetry.total = tmdbFailedCount();
  console.log('[tmdb] retry failed start: total=' + tmdbRetry.total);
  try {
    while (TMDB_ENABLED && !tmdbRetry.stopRequested) {
      const rows = db.prepare(`SELECT i.vod_id, i.json FROM tmdb_failed f JOIN items i ON i.vod_id=f.vod_id
        ORDER BY f.updated_at ASC LIMIT 30`).all();
      if (!rows.length) break;
      for (const row of rows) {
        if (!TMDB_ENABLED || tmdbRetry.stopRequested) break;
        const vod = rowToVod({ json: row.json, first_seen_at: Date.now() });
        tmdbRetry.current = clean(vod.vod_name);
        tmdbRetry.processed++;
        try {
          if (tmdbMap.has(Number(row.vod_id))) { tmdbClearFailed(row.vod_id); continue; }
          const match = await tmdbMatchVod(vod);
          if (match) { tmdbRetry.matched++; tmdbClearFailed(row.vod_id); }
          else tmdbRetry.failed++;
        } catch (e) {
          tmdbRetry.failed++; tmdbRetry.error = e.message;
          tmdbMarkFailed(row.vod_id, e.message);
          if (e.status === 401) tmdbRetry.stopRequested = true;
          console.error('[tmdb] retry failed #' + row.vod_id + ':', e.message);
        }
        await tmdbSleep(TMDB_DELAY_MS);
      }
    }
    console.log('[tmdb] retry failed done: processed=' + tmdbRetry.processed + ' matched=' + tmdbRetry.matched);
  } catch (e) {
    tmdbRetry.error = e.message;
    console.error('[tmdb] retry failed error:', e.message);
  } finally {
    tmdbRetry.running = false; tmdbRetry.stopRequested = false; tmdbRetry.current = '';
    tmdbRetry.finishedAt = new Date().toISOString();
  }
}
async function setTmdbEnabled(enabled, key) {
  if (enabled) {
    if (key) await tmdbSaveKey(key);
    if (!TMDB_KEY) throw Object.assign(new Error('请先填写 TMDB API Key'), { status: 400 });
    await tmdbValidateKey(TMDB_KEY);
    TMDB_ENABLED = true;
    metaSet('tmdb_enabled', '1');
    if (!tmdbIncCursor()) setTmdbIncCursor({ firstSeen: Date.now(), vodId: 0 });
    if (!tmdbFull.started && !tmdbFull.done) startTmdbFull(false);
    scheduleTmdbIncremental();
  } else {
    TMDB_ENABLED = false;
    metaSet('tmdb_enabled', '0');
    tmdbFull.stopRequested = true;
    tmdbInc.stopRequested = true;
  }
  return tmdbStatus();
}
/* metadata: local DB first, live fallback (library still syncing / unknown id) */
async function vodById(id) {
  const local = localVod(id);
  if (local) return local;
  const data = await czzy({ ac: 'videolist', ids: String(id) }, 300000, { timeout: 10000, attempts: 2 });
  const vod = data.list.find(v => String(v.vod_id) === String(id));
  if (!vod) throw Object.assign(new Error('not found'), { status: 404 });
  return vod;
}
/* full detail incl. play URLs: on-demand fetch + TTL cache; force = always live */
async function vodDetailById(id, force = false) {
  if (db && !force && DETAIL_CACHE_MIN > 0) {
    const row = db.prepare('SELECT json, fetched_at FROM detail_cache WHERE vod_id=?').get(Number(id));
    if (row && Date.now() - row.fetched_at < DETAIL_CACHE_MIN * 60000) return JSON.parse(row.json);
  }
  const data = await czzy({ ac: 'videolist', ids: String(id) }, 0, { timeout: 10000, attempts: 2 });
  const vod = data.list.find(v => String(v.vod_id) === String(id));
  if (!vod) throw Object.assign(new Error('not found'), { status: 404 });
  if (db) db.prepare('INSERT INTO detail_cache(vod_id,json,fetched_at) VALUES(?,?,?) ON CONFLICT(vod_id) DO UPDATE SET json=excluded.json, fetched_at=excluded.fetched_at')
    .run(Number(id), JSON.stringify(vod), Date.now());
  return vod;
}
/* fetch a window [start, start+limit) from a paged (20/page) czzy query
   (live fallback). Pages are fetched in parallel with a short timeout:
   sequential fetching made Limit=99 home queries take 5 page-latencies
   back to back and blow past player timeouts while sync was running. */
async function windowOf(fields, start, limit) {
  const pageSize = 20;
  const firstPage = Math.floor(start / pageSize) + 1;
  const pagesNeeded = Math.min(10, Math.ceil((start % pageSize + limit) / pageSize));
  const datas = await Promise.all(Array.from({ length: pagesNeeded }, (_, i) =>
    czzy({ ...fields, pg: firstPage + i }, 300000, { timeout: 10000, attempts: 2 })));
  const all = datas.flatMap(d => d.list);
  return { list: all.slice(start % pageSize, start % pageSize + limit), total: Number(datas[0].total || all.length) };
}

/* ---------------- incremental sync ---------------- */
const syncState = { running: false, startedAt: null, lastFinishedAt: null, lastStats: null, timer: null };
function upsertPage(list, firstSeenMode, scanLibType) {
  // firstSeenMode: 'source' (full sync: first_seen = vod_time_add) | 'now' (incremental new items)
  const stats = { added: 0, updated: 0, unchanged: 0 };
  const sel = db.prepare('SELECT vod_time, json, play_hash FROM items WHERE vod_id=?');
  const ins = db.prepare(`INSERT INTO items(vod_id,type_id,type_id_1,name,sub,year,vod_time,vod_time_add,first_seen_at,json,score,play_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  const upd = db.prepare(`UPDATE items SET type_id=?,type_id_1=?,name=?,sub=?,year=?,vod_time=?,vod_time_add=?,json=?,score=?,play_hash=? WHERE vod_id=?`);
  const seenIns = scanLibType ? db.prepare('INSERT OR IGNORE INTO full_seen(lib_type,vod_id) VALUES(?,?)') : null;
  const delDetail = db.prepare('DELETE FROM detail_cache WHERE vod_id=?');
  db.exec('BEGIN');
  try {
    for (const v of list) {
      const id = Number(v.vod_id); if (!id) continue;
      const parent = parentTypeOf(v);
      const year = Number(String(v.vod_year || '').slice(0, 4)) || null;
      const score = Number(v.vod_score) || null;
      const json = JSON.stringify(trimVod(v));
      const playHash = playHashOf(v);
      if (seenIns) seenIns.run(scanLibType, id);
      const old = sel.get(id);
      if (!old) {
        const firstSeen = firstSeenMode === 'source' && Number(v.vod_time_add) > 0
          ? Number(v.vod_time_add) * 1000 : Date.now();
        ins.run(id, Number(v.type_id) || null, parent, clean(v.vod_name), clean(v.vod_sub), year,
          String(v.vod_time || ''), Number(v.vod_time_add) || null, firstSeen, json, score, playHash);
        stats.added++;
      } else if (old.vod_time !== String(v.vod_time || '') || old.json !== json || (old.play_hash || '') !== playHash) {
        upd.run(Number(v.type_id) || null, parent, clean(v.vod_name), clean(v.vod_sub), year,
          String(v.vod_time || ''), Number(v.vod_time_add) || null, json, score, playHash, id);
        delDetail.run(id); // 元数据或播放地址可能变化，失效缓存
        stats.updated++;
      } else stats.unchanged++;
    }
    db.exec('COMMIT');
    countCache.clear();
    libraryCoverCache.clear();
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return stats;
}
const addStats = (a, b) => { a.added += b.added; a.updated += b.updated; a.unchanged += b.unchanged; a.pages = (a.pages || 0) + (b.pages || 0); return a; };

function deleteMissingForLib(libType) {
  const gone = db.prepare(`SELECT vod_id FROM items WHERE type_id_1=?
    AND NOT EXISTS (SELECT 1 FROM full_seen s WHERE s.lib_type=? AND s.vod_id=items.vod_id)`).all(libType, libType)
    .map(r => Number(r.vod_id));
  if (!gone.length) return 0;
  const delItem = db.prepare('DELETE FROM items WHERE vod_id=?');
  const delDetail = db.prepare('DELETE FROM detail_cache WHERE vod_id=?');
  const delMatch = db.prepare('DELETE FROM tmdb_matches WHERE vod_id=?');
  const delFailed = db.prepare('DELETE FROM tmdb_failed WHERE vod_id=?');
  const delUd = db.prepare('DELETE FROM userdata WHERE item_id=? OR item_id=? OR item_id LIKE ?');
  db.exec('BEGIN');
  try {
    for (const id of gone) {
      delItem.run(id); delDetail.run(id); delMatch.run(id); delFailed.run(id);
      delUd.run('czzy-vod-' + id, 'czzy-season-' + id, 'czzy-ep-' + id + '-%');
      deleteTmdbMapEntry(id);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  const goneSet = new Set(gone);
  for (const key of [...userData.keys()]) {
    const itemId = key.slice(key.indexOf('|') + 1);
    const m = /^czzy-(?:vod|season|ep)-(\d+)/.exec(itemId);
    if (m && goneSet.has(Number(m[1]))) userData.delete(key);
  }
  countCache.clear(); libraryCoverCache.clear();
  return gone.length;
}

async function syncLibFull(lib) {
  const stats = { added: 0, updated: 0, unchanged: 0, pages: 0, deleted: 0 };
  let page = Math.max(1, Number(metaGet('full_next_page_' + lib.type) || 1));
  let pagecount = Number(metaGet('full_pagecount_' + lib.type) || 0) || Infinity;
  const wasActive = metaGet('full_scan_active_' + lib.type) === '1';
  // 新的一轮全量从第 1 页开始清空“本轮见过”集合；从旧版检查点续跑时无法补齐前面的 seen，跳过本次删除对账。
  const reconcile = page === 1 || wasActive;
  if (page === 1) db.prepare('DELETE FROM full_seen WHERE lib_type=?').run(lib.type);
  metaSet('full_scan_active_' + lib.type, '1');
  const t0 = Date.now();
  let sawData = false, emptySeen = false;
  console.log(`[sync] full ${lib.name} (t=${lib.type}) from page ${page}${pagecount !== Infinity ? '/' + pagecount : ''}`);
  while (page <= pagecount) {
    const batch = [];
    for (let i = 0; i < SYNC_CONCURRENCY && page + i <= pagecount; i++) batch.push(page + i);
    const datas = await Promise.all(batch.map(pg => czzy({ ac: 'videolist', t: lib.type, pg }, 0)));
    for (const data of datas) {
      pagecount = Number(data.pagecount || pagecount);
      if (data.list.length) sawData = true; else emptySeen = true;
      addStats(stats, upsertPage(data.list, 'source', reconcile ? lib.type : null));
      stats.pages++;
    }
    page += batch.length;
    await new Promise(r => setImmediate(r)); // never starve request handling between batches
    metaSet('full_next_page_' + lib.type, page);
    metaSet('full_pagecount_' + lib.type, pagecount);
    if (stats.pages % 100 < SYNC_CONCURRENCY)
      console.log(`[sync] full ${lib.name} page ${Math.min(page - 1, pagecount)}/${pagecount} added=${stats.added} updated=${stats.updated} ${Math.round((Date.now() - t0) / 1000)}s`);
    if (datas.some(d => !d.list.length)) break;
  }
  const finished = page > pagecount || (emptySeen && pagecount === Infinity);
  if (finished && reconcile && sawData) {
    stats.deleted = deleteMissingForLib(lib.type);
    if (stats.deleted) console.log(`[sync] full ${lib.name} reconciled deletions: ${stats.deleted}`);
  }
  if (finished) {
    metaSet('full_done_' + lib.type, '1');
    metaSet('full_next_page_' + lib.type, 1);
    metaSet('full_scan_active_' + lib.type, '0');
    db.prepare('DELETE FROM full_seen WHERE lib_type=?').run(lib.type);
    const wm = db.prepare('SELECT MAX(vod_time) w FROM items WHERE type_id_1=?').get(lib.type).w;
    if (wm) metaSet('watermark_' + lib.type, wm);
    // 全量扫描结束后清掉旧的增量续跑状态
    metaDel('inc_resume_page_' + lib.type); metaDel('inc_resume_cutoff_' + lib.type); metaDel('inc_resume_max_' + lib.type);
  }
  console.log(`[sync] full ${lib.name} ${finished ? 'done' : 'paused'}: pages=${stats.pages} added=${stats.added} updated=${stats.updated} deleted=${stats.deleted} total=${libCount(lib.type)} ${Math.round((Date.now() - t0) / 1000)}s`);
  return stats;
}
async function syncLibIncremental(lib) {
  const stats = { added: 0, updated: 0, unchanged: 0, pages: 0 };
  const watermark = metaGet('watermark_' + lib.type) || '';
  const resumePage = Number(metaGet('inc_resume_page_' + lib.type) || 0);
  // 超页数上限时保存续跑页码/截止时间/本轮见过的最新 vod_time，下一轮从断点继续，水位线只在追平后推进。
  const baseCutoff = watermark ? Date.parse(watermark.replace(' ', 'T')) - SYNC_OVERLAP_MIN * 60000 : 0;
  const cutoffMs = resumePage > 0 ? Number(metaGet('inc_resume_cutoff_' + lib.type) || 0) : baseCutoff;
  let maxSeen = metaGet('inc_resume_max_' + lib.type) || watermark;
  let pg = resumePage > 0 ? resumePage : 1;
  let fetched = 0, hitCap = false;
  while (fetched < SYNC_MAX_PAGES) {
    const data = await czzy({ ac: 'videolist', t: lib.type, pg }, 0);
    if (!data.list.length) break;
    addStats(stats, upsertPage(data.list, 'now'));
    stats.pages++; fetched++;
    for (const v of data.list) if (String(v.vod_time || '') > maxSeen) maxSeen = String(v.vod_time);
    const oldest = data.list[data.list.length - 1].vod_time;
    const oldestMs = Date.parse(String(oldest).replace(' ', 'T'));
    const pageCount = Number(data.pagecount || 1);
    if ((cutoffMs && oldestMs <= cutoffMs) || pg >= pageCount) break;
    if (fetched >= SYNC_MAX_PAGES) { hitCap = true; break; }
    pg++;
  }
  if (hitCap) {
    metaSet('inc_resume_page_' + lib.type, pg + 1);
    metaSet('inc_resume_cutoff_' + lib.type, cutoffMs);
    metaSet('inc_resume_max_' + lib.type, maxSeen || watermark);
    console.log(`[sync] incremental ${lib.name} hit SYNC_MAX_PAGES=${SYNC_MAX_PAGES}, resume page ${pg + 1} next round`);
  } else {
    if (maxSeen) metaSet('watermark_' + lib.type, maxSeen);
    metaDel('inc_resume_page_' + lib.type); metaDel('inc_resume_cutoff_' + lib.type); metaDel('inc_resume_max_' + lib.type);
    console.log(`[sync] incremental ${lib.name}: pages=${stats.pages} added=${stats.added} updated=${stats.updated} watermark=${maxSeen}`);
  }
  return stats;
}
async function runSync(reason) {
  if (!db || syncState.running) return syncState.lastStats;
  syncState.running = true; syncState.startedAt = new Date().toISOString();
  const t0 = Date.now();
  const total = { reason, added: 0, updated: 0, unchanged: 0, pages: 0, libraries: {} };
  try {
    const fullDue = SYNC_FULL_INTERVAL_HOURS > 0 &&
      Date.now() - Number(metaGet('last_full_at') || 0) > SYNC_FULL_INTERVAL_HOURS * 3600000;
    for (const lib of SYNC_LIBS) {
      const s = (!libComplete(lib.type) || fullDue)
        ? await syncLibFull(lib) : await syncLibIncremental(lib);
      total.libraries[lib.name] = s; addStats(total, s);
    }
    if (fullDue || SYNC_LIBS.every(l => libComplete(l.type)) && !metaGet('last_full_at'))
      metaSet('last_full_at', Date.now());
    total.durationSec = Math.round((Date.now() - t0) / 1000);
    metaSet('last_sync_at', new Date().toISOString());
    metaSet('last_sync_stats', JSON.stringify(total));
    syncState.lastStats = total; syncState.lastFinishedAt = new Date().toISOString();
    console.log(`[sync] ${reason} done: pages=${total.pages} added=${total.added} updated=${total.updated} ${total.durationSec}s`);
  } catch (e) {
    console.error('[sync] failed:', e && e.stack ? e.stack : e.message, '(checkpoints kept; will resume next round)');
    total.error = e.message; syncState.lastStats = total;
  } finally { syncState.running = false; scheduleTmdbIncremental(); }
  return total;
}
function syncStatus() {
  const libraries = {};
  for (const lib of LIBRARIES) libraries[lib.name] = {
    type: lib.type, count: libCount(lib.type), fullSyncDone: libComplete(lib.type),
    nextPage: Number(metaGet('full_next_page_' + lib.type) || 1),
    pagecount: Number(metaGet('full_pagecount_' + lib.type) || 0) || null,
    watermark: metaGet('watermark_' + lib.type),
  };
  let lastStats = syncState.lastStats;
  if (!lastStats && metaGet('last_sync_stats')) { try { lastStats = JSON.parse(metaGet('last_sync_stats')); } catch {} }
  return { dbEnabled: !!db, running: syncState.running, startedAt: syncState.startedAt,
    lastSyncAt: metaGet('last_sync_at'), lastFinishedAt: syncState.lastFinishedAt,
    intervalMin: SYNC_INTERVAL_MIN, overlapMin: SYNC_OVERLAP_MIN, maxPagesPerLibrary: SYNC_MAX_PAGES,
    totalItems: db ? Number(db.prepare('SELECT COUNT(*) c FROM items').get().c) : 0,
    libraries, lastStats };
}

/* local queries */
function orderClause(sortBy, sortOrder) {
  const raw = String(sortBy || '').split(',')[0].trim().toLowerCase().replace(/[^a-z]/g, '');
  const order = /^asc/i.test(String(sortOrder || '')) ? 'ASC' : 'DESC';
  switch (raw) {
    case 'sortname': case 'name': return `name COLLATE NOCASE ${order}, vod_id ${order}`;
    case 'datecreated': return `first_seen_at ${order}, vod_id ${order}`;
    case 'communityrating': case 'score': return `COALESCE(score, 0) ${order}, vod_id DESC`;
    case 'productionyear': case 'year': return `COALESCE(year, 0) ${order}, vod_id DESC`;
    case 'premieredate': case 'datemodified': return `vod_time ${order}, vod_id DESC`;
    case 'random': return 'RANDOM()';
    default: return 'vod_time DESC, vod_id DESC';
  }
}
function queryLocal({ libType, genreType, search, year, types, filters = [], uid, start, limit, sortBy, sortOrder }) {
  const where = [], args = [];
  if (libType) { where.push('i.type_id_1=?'); args.push(libType); }
  if (genreType) { where.push('i.type_id=?'); args.push(genreType); }
  if (search) {
    const term = String(search).trim();
    if (ftsEnabled && Array.from(term).length >= 3) {
      where.push('i.vod_id IN (SELECT rowid FROM items_fts WHERE items_fts MATCH ?)');
      args.push('"' + term.replace(/"/g, '""') + '"');
    } else {
      where.push('(i.name LIKE ? ESCAPE \'\\\' OR i.sub LIKE ? ESCAPE \'\\\')');
      const like = '%' + term.replace(/[%_\\]/g, '\\$&') + '%'; args.push(like, like);
    }
  }
  if (year) { where.push('i.year=?'); args.push(Number(year)); }
  const wantMovie = types && types.length === 1 && types[0] === 'Movie';
  const wantSeries = types && types.length === 1 && types[0] === 'Series';
  if (wantMovie) {
    if (MOVIE_TYPES.size) { where.push('i.type_id_1 IN (' + [...MOVIE_TYPES].map(() => '?').join(',') + ')'); args.push(...MOVIE_TYPES); }
    else where.push('i.type_id_1=1');
  }
  if (wantSeries) {
    if (MOVIE_TYPES.size) { where.push('i.type_id_1 NOT IN (' + [...MOVIE_TYPES].map(() => '?').join(',') + ')'); args.push(...MOVIE_TYPES); }
    else where.push('i.type_id_1<>1');
  }
  /* Emby 的 Filters 之前被完全忽略，导致“我的收藏”直接返回全库。
     先按当前用户的 userdata 建 vod_id 集合，再把过滤条件下推到 SQL。 */
  const wanted = new Set(filters || []);
  let include = null;
  const addInclude = (set) => {
    if (!include) include = new Set(set);
    else for (const id of [...include]) if (!set.has(id)) include.delete(id);
  };
  if (wanted.has('IsFavorite')) addInclude(userFlagVodIds(uid, 'IsFavorite'));
  if (wanted.has('IsPlayed')) addInclude(userFlagVodIds(uid, 'Played'));
  if (wanted.has('IsResumable')) addInclude(userFlagVodIds(uid, 'IsResumable'));
  if (wanted.has('IsPlayed') && wanted.has('IsUnplayed')) return { list: [], total: 0 };
  if (include && include.size === 0) return { list: [], total: 0 };
  if (include) {
    const ids = [...include];
    where.push('i.vod_id IN (' + ids.map(() => '?').join(',') + ')');
    args.push(...ids);
  }
  if (wanted.has('IsUnplayed')) {
    const played = userFlagVodIds(uid, 'Played');
    if (played.size) {
      const ids = [...played];
      where.push('i.vod_id NOT IN (' + ids.map(() => '?').join(',') + ')');
      args.push(...ids);
    }
  }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  /* 先按查询命中的候选集合并同库同 TMDB 的多季，再分页，TotalRecordCount 也按合并后的
     组数统计；否则一页里多季被合并后数量变少、总数仍是原始行数，翻页会重复或空页。
     分组键包含 type_id_1：同一部剧若同时出现在不同库，各库仍保留自己的条目和父目录。 */
  const filtered = `SELECT i.vod_id,
      CASE WHEN m.media_type='tv' AND m.tmdb_id IS NOT NULL
        THEN 'tv:' || COALESCE(i.type_id_1, 0) || ':' || m.tmdb_id
        ELSE 'vod:' || i.vod_id END AS merge_key,
      CASE WHEN m.media_type='tv' AND m.tmdb_id IS NOT NULL
        THEN CASE WHEN COALESCE(m.season, 0) > 0 THEN m.season ELSE 1 END
        ELSE 0 END AS merge_season
    FROM items i LEFT JOIN tmdb_matches m ON m.vod_id=i.vod_id ${clause}`;
  const total = Number(db.prepare(`WITH filtered AS (${filtered})
    SELECT COUNT(DISTINCT merge_key) c FROM filtered`).get(...args).c) || 0;
  const rows = db.prepare(`WITH filtered AS (${filtered}),
    ranked AS (
      SELECT vod_id, ROW_NUMBER() OVER (PARTITION BY merge_key ORDER BY merge_season ASC, vod_id ASC) rn
      FROM filtered
    )
    SELECT json, first_seen_at FROM items
    WHERE vod_id IN (SELECT vod_id FROM ranked WHERE rn=1)
    ORDER BY ${orderClause(sortBy, sortOrder)} LIMIT ? OFFSET ?`).all(...args, limit, start);
  return { list: rows.map(rowToVod), total };
}
function latestLocal(libType, limit) {
  const rows = libType
    ? db.prepare('SELECT json, first_seen_at FROM items WHERE type_id_1=? ORDER BY first_seen_at DESC, vod_time_add DESC LIMIT ?').all(libType, limit)
    : db.prepare('SELECT json, first_seen_at FROM items ORDER BY first_seen_at DESC, vod_time_add DESC LIMIT ?').all(limit);
  return rows.map(rowToVod);
}
const allLibsComplete = () => !!db && SYNC_LIBS.every(l => libComplete(l.type));
const totalCount = () => db ? localCount('') : 0;
const genreCount = type => db ? localCount('WHERE type_id=?', [type]) : 0;
/* Serve from the local DB as soon as it holds rows for the scope, even
   while the first full sync is still running: partial local data beats
   live source queries, which under sync load took tens of seconds and
   timed players out (Rex home: Recursive Limit=99 with no ParentId).
   Live fallback remains only for scopes with nothing synced yet. */
function localReadyFor({ libType, genreType }) {
  if (!db) return false;
  if (genreType) return libComplete((LIBRARIES.find(l => (SUBGENRES[l.type] || []).some(([t]) => t === genreType)) || {}).type) || genreCount(genreType) > 0;
  if (libType) return libComplete(libType) || libCount(libType) > 0;
  return allLibsComplete() || totalCount() > 0;
}

/* ---------------- Emby item mapping ----------------
   Stable ids: czzy-lib-<type> / czzy-vod-<vod_id> /
   czzy-season-<vod_id> / czzy-ep-<vod_id>-<index> / czzy-genre-<type> */
const userData = new Map(); // "userId|itemId" -> {Played, IsFavorite, PlaybackPositionTicks, PlayCount}
if (db) for (const r of db.prepare('SELECT user_id, item_id, json FROM userdata').all()) {
  try { userData.set(r.user_id + '|' + r.item_id, JSON.parse(r.json)); } catch {}
}
function saveUserData(uid, id) {
  if (db) db.prepare('INSERT INTO userdata(user_id,item_id,json) VALUES(?,?,?) ON CONFLICT(user_id,item_id) DO UPDATE SET json=excluded.json')
    .run(uid, id, JSON.stringify(userData.get(uid + '|' + id) || {}));
}
function userFlagVodIds(uid, flag) {
  const out = new Set();
  if (!uid) return out;
  const prefix = uid + '|';
  for (const [key, d] of userData) {
    if (!key.startsWith(prefix) || !d) continue;
    const hit = flag === 'IsResumable'
      ? Number(d.PlaybackPositionTicks || 0) > 0 && !d.Played
      : !!d[flag];
    if (!hit) continue;
    const id = key.slice(prefix.length);
    let m = /^czzy-vod-(\d+)$/.exec(id);
    if (m) { out.add(Number(m[1])); continue; }
    m = /^czzy-ep-(\d+)-\d+$/.exec(id);
    if (m) { out.add(Number(m[1])); continue; }
    m = /^czzy-season-(\d+)$/.exec(id);
    if (m) out.add(Number(m[1]));
  }
  return out;
}
function ud(id, uid) {
  const d = userData.get((uid || 'legacy') + '|' + id) || {};
  const runtime = Number(d.RunTimeTicks || 0);
  const pos = Number(d.PlaybackPositionTicks || 0);
  const result = { PlaybackPositionTicks: pos, PlayCount: d.PlayCount || 0,
    IsFavorite: !!d.IsFavorite, Played: !!d.Played, LastPlayedDate: d.LastPlayedDate || null };
  if (runtime > 0 && pos > 0 && !d.Played) result.PlayedPercentage = Math.min(99.9, Math.round(pos * 1000 / runtime) / 10);
  return result;
}
function storedRuntime(uid, id) {
  const n = Number((userData.get((uid || 'legacy') + '|' + id) || {}).RunTimeTicks || 0);
  return n > 0 ? n : undefined;
}

/* ---------------- playback progress (继续观看) ----------------
   以前 /Sessions/Playing* 直接吞掉请求不落库，Resume 又固定返回空，
   所以所有播放器都看不到“继续观看”。这里把上报的位置/时长落进
   userdata，Resume / NextUp 再按最近观看时间倒序吐回来。
   剧集上报同时镜像到 Series，剧集卡片也能显示进度。 */
const playSessionItem = new Map(); // PlaySessionId -> { itemId, at }
function recordPlayReport(uid, body, kind) {
  const np = (body && body.NowPlayingItem) || {};
  const psid = String((body && body.PlaySessionId) || '');
  const rawId = String((body && body.ItemId) || np.Id || '');
  const pos = Number((body && body.PositionTicks != null) ? body.PositionTicks
    : ((body && body.PlayState || {}).PositionTicks || 0)) || 0;
  const runtime = Number(np.RunTimeTicks || (body && body.RunTimeTicks) || 0) || 0;
  if (psid && rawId) playSessionItem.set(psid, { itemId: rawId, at: Date.now() });
  let id = rawId || ((playSessionItem.get(psid) || {}).itemId || '');
  if (id.startsWith('czzy-season-')) id = 'czzy-vod-' + id.slice('czzy-season-'.length);
  if (!/^(czzy-(vod|season)-\d+|czzy-ep-\d+-\d+)$/.test(id)) return false;
  const key = uid + '|' + id;
  const d = { ...(userData.get(key) || {}) };
  const now = new Date().toISOString();
  d.LastPlayedDate = now; d.LastPlayedAt = Date.now();
  if (runtime > 0) d.RunTimeTicks = runtime;
  if (kind === 'stop') {
    if (pos > 0 && runtime > 0 && pos >= runtime * 0.9) {
      d.Played = true; d.PlaybackPositionTicks = 0;
      d.PlayCount = Number(d.PlayCount || 0) + 1;
    } else {
      d.PlaybackPositionTicks = pos > 0 ? pos : 0;
      d.Played = false;
    }
    if (psid) playSessionItem.delete(psid);
  } else if (pos > 0) {
    d.PlaybackPositionTicks = pos;
    d.Played = false;
  }
  userData.set(key, d); saveUserData(uid, id);
  console.log('[play]', kind, id, pos + (runtime ? '/' + runtime : ''));
  const ep = /^czzy-ep-(\d+)-\d+$/.exec(id);
  if (ep) {
    const seriesId = 'czzy-vod-' + ep[1];
    const skey = uid + '|' + seriesId;
    const sd = { ...(userData.get(skey) || {}) };
    sd.Played = false;
    sd.PlaybackPositionTicks = d.Played ? 0 : (Number(d.PlaybackPositionTicks || 0) || 0);
    sd.LastPlayedDate = now; sd.LastPlayedAt = Date.now();
    userData.set(skey, sd); saveUserData(uid, seriesId);
  }
  return true;
}

async function resumeEntries(uid, start, limit) {
  const prefix = (uid || 'legacy') + '|';
  const episodes = new Map(); // vodId -> { id, at }
  const series = [];
  const movies = [];
  for (const [key, d] of userData) {
    if (!key.startsWith(prefix) || !d) continue;
    if (d.Played) continue;
    if (!Number(d.PlaybackPositionTicks || 0)) continue;
    const id = key.slice(prefix.length);
    const at = Number(d.LastPlayedAt || Date.parse(d.LastPlayedDate || '') || 0);
    let m = /^czzy-ep-(\d+)-\d+$/.exec(id);
    if (m) {
      const old = episodes.get(m[1]);
      if (!old || at > old.at) episodes.set(m[1], { id, at });
      continue;
    }
    m = /^czzy-vod-(\d+)$/.exec(id);
    if (!m) continue;
    const vod = db ? localVod(m[1]) : null;
    if (vod && !isMovie(vod)) series.push({ id, at, vodId: m[1] });
    else movies.push({ id, at });
  }
  const bySeries = [...episodes.entries()].map(([vodId, v]) => ({ id: v.id, at: v.at, vodId }));
  const seriesOnly = series.filter(s => !episodes.has(s.vodId));
  const merged = [...movies, ...bySeries, ...seriesOnly].sort((a, b) => b.at - a.at);
  const picked = merged.slice(0, Math.max(0, start) + Math.max(1, limit));
  const items = [];
  for (const e of picked) { try { items.push(await itemById(e.id, uid)); } catch {} }
  return { items: items.slice(Math.max(0, start), Math.max(0, start) + Math.max(1, limit)), total: merged.length };
}

/* Rex / Forward 聚合时按外部 ID 反查：AnyProviderIdEquals=tmdb.300451,imdb.tt46080257
   真实 Emby 会只返回命中的条目；以前我们忽略该参数，返回整库列表，
   Rex 在几十个结果里匹配不上就表现为“没有聚合到”。 */
/* 同一 TMDB tv 的多季在源站是多个 vod。聚合时合成一个 Series，
   /Shows/:id/Seasons 一次返回全部季，免得 Rex 逐季发几十个请求。
   兄弟季只在同一媒体库（type_id_1）内聚合，避免把连续剧库和动漫库里的同名条目混在一起。 */
function siblingSeasonVods(vodId) {
  const rec = tmdbMap.get(Number(vodId));
  if (!rec || rec.mediaType !== 'tv' || !rec.tmdbId) return null;
  const base = localVod(vodId);
  if (!base) return null;
  const parent = parentTypeOf(base);
  const bySeason = new Map();
  const ids = tmdbTvIndex.get(Number(rec.tmdbId)) || [];
  for (const id of ids) {
    const r = tmdbMap.get(Number(id));
    if (!r || r.mediaType !== 'tv' || Number(r.tmdbId) !== Number(rec.tmdbId)) continue;
    const vod = localVod(id);
    if (!vod || parentTypeOf(vod) !== parent) continue;
    const season = Number(r.season) || 1;
    const prev = bySeason.get(season);
    if (!prev || (epCount(vod) || 0) > (epCount(prev) || 0)) bySeason.set(season, vod);
  }
  if (!bySeason.size) return null;
  return [...bySeason.entries()].sort((a, b) => a[0] - b[0]).map(([, vod]) => vod);
}
const SEASON_SUFFIX_RE = /第[一二三四五六七八九十百零\d]+季$/;
function stripSeasonSuffix(name) {
  const raw = String(name || '');
  return raw.replace(SEASON_SUFFIX_RE, '').trim() || raw;
}
function seriesInfoForVod(vod) {
  const base = vod && typeof vod === 'object' ? vod : localVod(vod);
  const vodId = Number(base ? base.vod_id : vod);
  const siblings = Number.isFinite(vodId) ? siblingSeasonVods(vodId) : null;
  const rep = siblings && siblings.length ? siblings[0] : (base || vod);
  const merged = !!(siblings && siblings.length > 1);
  const name = clean(rep && rep.vod_name);
  return {
    id: 'czzy-vod-' + (rep && rep.vod_id),
    name: merged ? stripSeasonSuffix(name) : name,
    siblings: siblings || [],
  };
}
function applyMergedSeriesMeta(item, siblings) {
  if (!siblings || siblings.length <= 1) return item;
  item.Name = stripSeasonSuffix(item.Name);
  item.ChildCount = siblings.length;
  item.RecursiveItemCount = siblings.reduce((n, v) => n + (epCount(v) || 0), 0) || undefined;
  return item;
}
/* 列表/搜索里同库同 TMDB 多季只出一条（queryLocal 已在分页前分组，这里补齐系列名/季数/总集数；
   非本地列表仍按当前条目去重，且保留查询命中的那个条目，避免年份/库筛选被第一季覆盖）。 */
function mergedVodItems(list, uid, opts = {}) {
  const seen = new Set();
  const items = [];
  for (const vod of list) {
    const mapped = tmdbMap.get(Number(vod.vod_id));
    const siblings = mapped && mapped.mediaType === 'tv' && mapped.tmdbId ? siblingSeasonVods(vod.vod_id) : null;
    if (siblings && siblings.length > 1) {
      const key = parentTypeOf(vod) + ':' + Number(mapped.tmdbId);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const rep = opts.canonical && siblings && siblings.length ? siblings[0] : vod;
    items.push(applyMergedSeriesMeta(vodItem(rep, uid), siblings));
  }
  return items;
}
async function itemsByProviderIds(values, types, uid) {
  const vodIds = new Set();
  for (const raw of values) {
    const m = /^tmdb\.(\d+)$/i.exec(String(raw).trim());
    if (!m) continue;
    const tmdbId = Number(m[1]);
    if (db) for (const r of db.prepare('SELECT vod_id FROM tmdb_matches WHERE tmdb_id=?').all(tmdbId)) vodIds.add(Number(r.vod_id));
  }
  const items = [];
  const seenTv = new Set();
  for (const vodId of vodIds) {
    let vod = db ? localVod(vodId) : null;
    if (!vod) { try { vod = await vodById(vodId); } catch { continue; } }
    const mapped = tmdbMap.get(Number(vodId));
    if (mapped && mapped.mediaType === 'tv' && mapped.tmdbId) {
      const siblings = siblingSeasonVods(vodId);
      const rep = siblings && siblings.length ? siblings[0] : vod;
      const item = applyMergedSeriesMeta(vodItem(rep, uid), siblings);
      item.ProviderIds = { ...(item.ProviderIds || {}), Tmdb: String(mapped.tmdbId) };
      if (types.length && !types.includes(item.Type)) continue;
      const key = parentTypeOf(rep) + ':' + Number(mapped.tmdbId);
      if (seenTv.has(key)) continue;
      seenTv.add(key);
      items.push(item);
      continue;
    }
    const item = vodItem(vod, uid);
    if (mapped && mapped.tmdbId) item.ProviderIds = { ...(item.ProviderIds || {}), Tmdb: String(mapped.tmdbId) };
    if (types.length && !types.includes(item.Type)) continue;
    items.push(item);
  }
  return items;
}

/* 观看历史：Emby 的“已看”列表会带 IncludeItemTypes=Movie,Episode +
   Filters=IsPlayed + SortBy=DatePlayed。按 userdata 里的播放/标记时间倒序，
   电影和单集都还原成条目（剧集级历史由单集历史自然体现）。 */
async function historyItems(uid, wantEpisodes, wantMovies, start, limit) {
  const prefix = (uid || 'legacy') + '|';
  const picked = [];
  for (const [key, d] of userData) {
    if (!key.startsWith(prefix) || !d || !d.Played) continue;
    const id = key.slice(prefix.length);
    if (wantEpisodes && /^czzy-ep-\d+-\d+$/.test(id)) picked.push({ id, at: Number(d.LastPlayedAt || Date.parse(d.LastPlayedDate || '') || 0) });
    else if (wantMovies && /^czzy-vod-\d+$/.test(id)) {
      const vod = db ? localVod(id.slice('czzy-vod-'.length)) : null;
      if (vod && isMovie(vod)) picked.push({ id, at: Number(d.LastPlayedAt || Date.parse(d.LastPlayedDate || '') || 0) });
    }
  }
  picked.sort((a, b) => b.at - a.at);
  const items = [];
  for (const e of picked.slice(0, Math.max(0, start) + Math.max(1, limit))) {
    try { items.push(await itemById(e.id, uid)); } catch {}
  }
  return { items: items.slice(Math.max(0, start), Math.max(0, start) + Math.max(1, limit)), total: picked.length };
}

async function nextUpItems(uid, limit) {
  const prefix = (uid || 'legacy') + '|';
  const byVod = new Map();
  for (const [key, d] of userData) {
    if (!key.startsWith(prefix) || !d) continue;
    const m = /^czzy-ep-(\d+)-(\d+)$/.exec(key.slice(prefix.length));
    if (!m) continue;
    if (!Number(d.PlaybackPositionTicks || 0) && !d.Played) continue;
    const at = Number(d.LastPlayedAt || Date.parse(d.LastPlayedDate || '') || 0);
    const old = byVod.get(m[1]);
    if (!old || at > old.at) byVod.set(m[1], { index: Number(m[2]), at });
  }
  const items = [];
  for (const [vodId, info] of [...byVod.entries()].sort((a, b) => b[1].at - a[1].at)) {
    if (items.length >= limit) break;
    try {
      const vod = await vodDetailById(vodId);
      const eps = episodesOf(vod);
      const nextEp = eps[info.index + 1];
      if (nextEp) items.push(episodeItem(vod, nextEp, uid, seriesInfoForVod(vod)));
    } catch {}
  }
  return items;
}
function imageTags(vod) {
  return vod.vod_pic ? { Primary: crypto.createHash('md5').update(vod.vod_pic).digest('hex') } : {};
}
function baseItem(vod) {
  const year = Number(String(vod.vod_year || '').slice(0, 4)) || undefined;
  const score = Number(vod.vod_score);
  const genres = clean(vod.vod_class).split(/[,，/]/).map(s => s.trim()).filter(Boolean);
  const people = [];
  clean(vod.vod_actor).split(/[,，]/).map(s => s.trim()).filter(Boolean).slice(0, 20)
    .forEach(n => people.push({ Name: n, Type: 'Actor', Id: 'czzy-person-' + crypto.createHash('md5').update(n).digest('hex').slice(0, 12) }));
  clean(vod.vod_director).split(/[,，]/).map(s => s.trim()).filter(Boolean)
    .forEach(n => people.push({ Name: n, Type: 'Director', Id: 'czzy-person-' + crypto.createHash('md5').update(n).digest('hex').slice(0, 12) }));
  return {
    Name: clean(vod.vod_name), OriginalTitle: clean(vod.vod_sub) || undefined,
    ServerId: SERVER_ID, Overview: clean(vod.vod_content || vod.vod_blurb) || undefined,
    ProductionYear: year,
    PremiereDate: /^\d{4}-\d{2}-\d{2}/.test(vod.vod_pubdate || '') ? vod.vod_pubdate + 'T00:00:00.0000000Z' : undefined,
    // DateCreated = when it entered our library (first_seen), like Emby入库时间
    DateCreated: vod._first_seen_at ? new Date(vod._first_seen_at).toISOString()
      : (vod.vod_time ? String(vod.vod_time).replace(' ', 'T') + '.0000000Z' : undefined),
    CommunityRating: score > 0 ? score : undefined,
    Genres: genres.length ? genres : undefined, People: people.length ? people : undefined,
    Studios: clean(vod.vod_area) ? [{ Name: clean(vod.vod_area) }] : undefined,
    ImageTags: imageTags(vod), BackdropImageTags: vod.vod_pic_slide ? [crypto.createHash('md5').update(vod.vod_pic_slide).digest('hex')] : [],
    ProviderIds: Number(vod.vod_douban_id) > 0 ? { Douban: String(vod.vod_douban_id) } : {},
    IsFolder: false, LocationType: 'FileSystem',
  };
}
function vodItem(vod, uid) {
  const movie = isMovie(vod);
  const parentType = parentTypeOf(vod);
  const id = 'czzy-vod-' + vod.vod_id;
  const count = movie ? undefined : epCount(vod);
  const item = {
    ...baseItem(vod), Id: id, Type: movie ? 'Movie' : 'Series', MediaType: 'Video',
    IsFolder: !movie, ParentId: 'czzy-lib-' + parentType,
    ChildCount: count, RecursiveItemCount: count,
    Status: movie ? undefined : (Number(vod.vod_isend) ? 'Ended' : 'Continuing'),
    UserData: ud(id, uid), RunTimeTicks: storedRuntime(uid, id),
  };
  if (TMDB_ENABLED) {
    const mapped = tmdbMap.get(Number(vod.vod_id));
    if (mapped && mapped.tmdbId) item.ProviderIds = { ...(item.ProviderIds || {}), Tmdb: String(mapped.tmdbId) };
  }
  return item;
}
function withTmdbId(item, vod) {
  const mapped = tmdbMap.get(Number(vod.vod_id));
  if (mapped && mapped.tmdbId) item.ProviderIds = { ...(item.ProviderIds || {}), Tmdb: String(mapped.tmdbId) };
  return item;
}
function tmdbSeasonFor(vod) {
  const mapped = tmdbMap.get(Number(vod.vod_id));
  const s = mapped && mapped.mediaType === 'tv' ? Number(mapped.season || 0) : 0;
  return s > 0 ? s : 1;
}
function seasonItem(vod, uid, series = null) {
  const id = 'czzy-season-' + vod.vod_id;
  const season = tmdbSeasonFor(vod);
  const seriesId = series && series.id ? series.id : 'czzy-vod-' + vod.vod_id;
  const seriesName = series && series.name ? series.name : clean(vod.vod_name);
  return withTmdbId({ ...baseItem(vod), Id: id, Name: '第 ' + season + ' 季', Type: 'Season', MediaType: 'Video', IsFolder: true,
    IndexNumber: season, ParentId: seriesId, SeriesId: seriesId,
    SeriesName: seriesName, ChildCount: epCount(vod), UserData: ud(id, uid) }, vod);
}
function episodeItem(vod, ep, uid, series = null) {
  const id = 'czzy-ep-' + vod.vod_id + '-' + ep.index;
  const sources = mediaSources(id, ep);
  const season = tmdbSeasonFor(vod);
  const seriesId = series && series.id ? series.id : 'czzy-vod-' + vod.vod_id;
  const seriesName = series && series.name ? series.name : clean(vod.vod_name);
  const item = { ...baseItem(vod), Id: id, Name: ep.label, Type: 'Episode', MediaType: 'Video',
    IndexNumber: ep.number, ParentIndexNumber: season,
    ParentId: 'czzy-season-' + vod.vod_id, SeasonId: 'czzy-season-' + vod.vod_id, SeasonName: '第 ' + season + ' 季',
    SeriesId: seriesId, SeriesName: seriesName,
    SeriesPrimaryImageTag: imageTags(vod).Primary, UserData: ud(id, uid),
    RunTimeTicks: storedRuntime(uid, id) || (sources[0] && sources[0].RunTimeTicks) || undefined,
    /* Rex 在剧集详情页直接看 MediaSources 判断“有没有资源”，
       不像 SenPlayer 会再调 PlaybackInfo；这里提前带上播放源。 */
    Container: 'm3u8', Path: sources[0] ? sources[0].Path : undefined,
    MediaSources: sources, MediaStreams: sources[0] ? sources[0].MediaStreams : undefined };
  return withTmdbId(item, vod);
}
function libraryItem(lib, uid) {
  const cover = libraryCover(lib.type);
  const primary = cover.pic ? crypto.createHash('md5').update(cover.pic).digest('hex') : undefined;
  const backdrop = cover.slide ? crypto.createHash('md5').update(cover.slide).digest('hex') : undefined;
  return { Name: lib.name, ServerId: SERVER_ID, Id: 'czzy-lib-' + lib.type, Type: 'CollectionFolder',
    CollectionType: lib.collection, IsFolder: true,
    ImageTags: primary ? { Primary: primary } : {},
    BackdropImageTags: backdrop ? [backdrop] : [],
    ChildCount: db ? libCount(lib.type) : undefined,
    UserData: ud('czzy-lib-' + lib.type, uid) };
}
const queryResult = (items, total, start) => ({
  Items: items, TotalRecordCount: total != null ? total : items.length, StartIndex: start || 0,
});

/* ---------------- HTTP plumbing ---------------- */
function send(res, status, body, type) {
  if (body == null) { res.writeHead(status); return res.end(); }
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': type || 'application/json; charset=utf-8', 'Content-Length': buf.length });
  res.end(buf);
}
function isPrivateIp(ip) {
  const raw = String(ip || '').trim().toLowerCase();
  const v6 = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (net.isIPv4(v6)) {
    const p = v6.split('.').map(Number);
    if (p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (!net.isIPv6(v6)) return true;
  if (v6 === '::' || v6 === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped) return isPrivateIp(mapped[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
    return isPrivateIp([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  if (v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9') ||
      v6.startsWith('fea') || v6.startsWith('feb') || v6.startsWith('ff')) return true;
  return false;
}
function pinnedRequest(u, addrs, timeoutMs) {
  // Node 22/24 的 net/tls 会用 lookup(..., { all: true }) 做 Happy Eyeballs；
  // 此时回调必须返回地址数组，返回 (err, ip, family) 会报 Invalid IP address: undefined。
  const list = (Array.isArray(addrs) ? addrs : [addrs])
    .filter(a => a && a.address).map(a => ({ address: a.address, family: a.family }));
  if (!list.length) return Promise.reject(new Error('图片域名无解析结果'));
  const first = list[0];
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET',
      headers: { 'User-Agent': UA, Referer: SITE_REFERER, Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' },
      lookup: (hostname, opts, cb) => {
        if (opts && opts.all) return cb(null, list);
        return cb(null, first.address, first.family);
      },
      timeout: timeoutMs,
      servername: u.protocol === 'https:' ? u.hostname : undefined,
    }, res => {
      const status = Number(res.statusCode || 0);
      const headers = res.headers || {};
      if ([301, 302, 303, 307, 308].includes(status) || status !== 200) {
        res.resume();
        return finish(resolve, { status, headers, body: null });
      }
      const ctype = String(headers['content-type'] || '').toLowerCase();
      if (!ctype.startsWith('image/')) {
        res.resume();
        return finish(resolve, { status, headers, body: null });
      }
      const clen = Number(headers['content-length'] || 0);
      if (clen > IMAGE_MAX_BYTES) { res.destroy(); return finish(reject, new Error('图片超过大小上限')); }
      const chunks = []; let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > IMAGE_MAX_BYTES) { res.destroy(); finish(reject, new Error('图片超过大小上限')); return; }
        chunks.push(Buffer.from(c));
      });
      res.on('end', () => finish(resolve, { status, headers, body: Buffer.concat(chunks) }));
      res.on('error', err => finish(reject, err));
      res.on('aborted', () => finish(reject, new Error('图片传输中断')));
    });
    req.on('timeout', () => req.destroy(new Error('图片请求超时')));
    req.on('error', err => finish(reject, err));
    req.end();
  });
}
async function safeImageFetch(rawUrl) {
  let current = String(rawUrl || '').trim();
  if (current.startsWith('//')) current = 'https:' + current;
  for (let redirects = 0; redirects <= 3; redirects++) {
    let u;
    try { u = new URL(current); } catch { throw new Error('图片地址无效'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('图片地址协议不允许');
    if (u.username || u.password) throw new Error('图片地址不允许携带认证信息');
    if (u.port && u.port !== '80' && u.port !== '443') throw new Error('图片地址端口不允许');
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('图片地址主机不允许');
    let addrs;
    if (net.isIP(host)) addrs = [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
    else {
      try { addrs = await Promise.race([
        dns.promises.lookup(host, { all: true, verbatim: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('DNS 解析超时')), 4000)),
      ]); } catch { throw new Error('图片域名解析失败'); }
    }
    if (!Array.isArray(addrs) || !addrs.length) throw new Error('图片域名无解析结果');
    if (addrs.some(a => isPrivateIp(a.address))) throw new Error('图片地址指向内网或保留地址');
    const got = await pinnedRequest(u, addrs, IMAGE_TIMEOUT_MS);
    const status = Number(got.status || 0);
    if ([301, 302, 303, 307, 308].includes(status) && got.headers.location) {
      current = new URL(String(got.headers.location), u).toString();
      continue;
    }
    if (status !== 200) throw new Error('图片上游 HTTP ' + status);
    const ctype = String(got.headers['content-type'] || '').toLowerCase();
    if (!ctype.startsWith('image/') || !got.body) throw new Error('上游返回的不是图片');
    return { buf: got.body, contentType: ctype || 'image/jpeg' };
  }
  throw new Error('图片重定向次数过多');
}
function readBody(req) {
  return new Promise(resolve => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size < 1048576) chunks.push(c); });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve(text ? JSON.parse(text) : {}); }
      catch { resolve(Object.fromEntries(new URLSearchParams(text))); }
    });
    req.on('error', () => resolve({}));
  });
}
function authedUser(req, url) {
  const h = req.headers;
  const auth = h['x-emby-authorization'] || h['authorization'] || '';
  const m = /Token="([^"]+)"/.exec(auth);
  const token = url.searchParams.get('api_key') || h['x-emby-token'] || h['x-mediabrowser-token'] || (m && m[1]);
  return userByToken(token);
}
function detectUpdatePlan() {
  const envMode = String(process.env.FAKEMBY_DEPLOY_MODE || '').trim().toLowerCase();
  const service = SERVICE_NAME;
  const isDocker = envMode === 'docker' || fs.existsSync('/.dockerenv') || (() => {
    try { return /docker|kubepods|containerd/i.test(fs.readFileSync('/proc/1/cgroup', 'utf8')); } catch { return false; }
  })();
  if (isDocker) {
    return process.pid === 1
      ? { mode: 'docker-legacy', launchStyle: 'detached' }
      : { mode: 'docker', launchStyle: 'detached' };
  }
  const systemd = fs.existsSync('/run/systemd/system') && spawnSync('systemctl', ['--version'], { timeout: 3000 }).status === 0;
  if (systemd && envMode !== 'direct') {
    const r = spawnSync('systemctl', ['show', service, '--property=MainPID', '--value'], { timeout: 5000, encoding: 'utf8' });
    const mainPid = Number(String(r.stdout || '').trim()) || 0;
    if (r.status === 0 && mainPid === process.pid) {
      if ((process.getuid && process.getuid() === 0) || envMode === 'systemd') {
        return { mode: 'systemd-root', launchStyle: 'systemd-run' };
      }
      const km = spawnSync('systemctl', ['show', service, '--property=KillMode', '--value'], { timeout: 5000, encoding: 'utf8' });
      if (String(km.stdout || '').trim() === 'process') return { mode: 'systemd-user', launchStyle: 'detached' };
      return { error: '当前 systemd 服务未配置 KillMode=process，在线更新无法安全脱离旧进程；请用新版 install.sh 升级一次服务配置后再使用面板更新' };
    }
  }
  let cg = '';
  try { cg = fs.readFileSync('/proc/self/cgroup', 'utf8'); } catch {}
  if (/\.service|\.scope/.test(cg) && envMode !== 'direct') {
    return { error: '当前进程运行在受管理的 systemd 服务中，但没有匹配到 ' + service + ' 服务（可用 FAKEMBY_SERVICE 指定服务名）；未修改任何文件' };
  }
  return { mode: 'direct', launchStyle: 'detached' };
}
/* panel session: HMAC cookie, 7 days */
function panelSessionToken(exp) {
  return exp + '.' + crypto.createHmac('sha256', SECRET).update('panel:' + PANEL_PASSWORD + ':' + exp).digest('hex');
}
function panelAuthed(req) {
  if (!PANEL_PASSWORD) return false;
  const cookie = req.headers.cookie || '';
  const m = /(?:^|;\s*)fakemby_panel=([^;]+)/.exec(cookie);
  if (!m) return false;
  const exp = Number(decodeURIComponent(m[1]).split('.')[0]);
  return exp > Date.now() && decodeURIComponent(m[1]) === panelSessionToken(exp);
}
const userObj = (u) => ({ Name: u.username, ServerId: SERVER_ID, Id: u.id, HasPassword: true,
  HasConfiguredPassword: true, HasConfiguredEasyPassword: false, EnableAutoLogin: false,
  LastLoginDate: new Date().toISOString(), LastActivityDate: new Date().toISOString(),
  Configuration: { PlayDefaultAudioTrack: true, SubtitleLanguagePreference: '', DisplayMissingEpisodes: false,
    GroupedFolders: [], SubtitleMode: 'Default', DisplayCollectionsView: false, EnableLocalPassword: false,
    OrderedViews: [], LatestItemsExcludes: [], MyMediaExcludes: [], HidePlayedInLatest: true,
    RememberAudioSelections: true, RememberSubtitleSelections: true, EnableNextEpisodeAutoPlay: true },
  Policy: { IsAdministrator: false, IsHidden: false, IsDisabled: false, BlockedTags: [], EnableUserPreferenceAccess: true,
    AccessSchedules: [], BlockUnratedItems: [], EnableRemoteControlOfOtherUsers: false, EnableSharedDeviceControl: false,
    EnableRemoteAccess: true, EnableLiveTvManagement: false, EnableLiveTvAccess: false, EnableMediaPlayback: true,
    EnableAudioPlaybackTranscoding: true, EnableVideoPlaybackTranscoding: true, EnablePlaybackRemuxing: true,
    EnableContentDeletion: false, EnableContentDownloading: true, EnableSyncTranscoding: true,
    EnableMediaConversion: true, EnabledDevices: [], EnableAllDevices: true, EnabledChannels: [],
    EnableAllChannels: true, EnabledFolders: [], EnableAllFolders: true, InvalidLoginAttemptCount: 0,
    LoginAttemptsBeforeLockout: -1, MaxActiveSessions: 0, EnablePublicSharing: true, BlockedMediaFolders: [],
    BlockedChannels: [], RemoteClientBitrateLimit: 0, AuthenticationProviderId: '', PasswordResetProviderId: '',
    SyncPlayAccess: 'CreateAndJoinGroups' } });
const systemInfo = () => ({ LocalAddress: '', ServerName: SERVER_NAME, Version: '4.8.11.0', FakembyVersion: SERVER_VERSION,
  ProductName: 'Emby Server', OperatingSystem: 'Linux', Id: SERVER_ID,
  HasPendingRestart: false, IsShuttingDown: false, SupportsLibraryMonitor: false,
  WebSocketPortNumber: PORT, CompletedInstallations: [], CanSelfRestart: false, CanSelfUpdate: false,
  CanLaunchWebBrowser: false, ProgramDataPath: '', ItemsByNamePath: '', CachePath: '', LogPath: '',
  InternalMetadataPath: '', TranscodingTempPath: '', HttpServerPortNumber: PORT, SupportsHttps: false,
  HttpsPortNumber: 8920, HasUpdateAvailable: false, EncoderLocation: 'System', SystemUpdateLevel: 'Release' });

async function resolvePlayable(id, force = false, uid) {
  let m = /^czzy-ep-(\d+)-(\d+)$/.exec(id);
  if (m) {
    const vod = await vodDetailById(m[1], force);
    const ep = episodesOf(vod)[Number(m[2])];
    if (!ep) throw Object.assign(new Error('episode not found'), { status: 404 });
    return { vod, ep, item: episodeItem(vod, ep, uid, seriesInfoForVod(vod)) };
  }
  m = /^czzy-vod-(\d+)$/.exec(id);
  if (m) {
    const vod = await vodDetailById(m[1], force);
    const eps = episodesOf(vod);
    if (!eps.length) throw Object.assign(new Error('no sources'), { status: 404 });
    return { vod, ep: eps[0], item: vodItem(vod, uid) };
  }
  throw Object.assign(new Error('not playable'), { status: 404 });
}
const hlsProbeCache = new Map();
function normalizeCodec(raw) {
  const c = String(raw || '').toLowerCase();
  if (!c) return '';
  if (c.startsWith('avc1') || c === 'avc') return 'h264';
  if (c.startsWith('hvc1') || c.startsWith('hev1') || c.startsWith('hevc')) return 'hevc';
  if (c.startsWith('mp4a')) return 'aac';
  if (c.startsWith('ac-3') || c === 'ac3') return 'ac3';
  if (c.startsWith('ec-3') || c === 'eac3') return 'eac3';
  return c.split('.')[0];
}
async function fetchHlsText(url, maxBytes = 512 * 1024, timeoutMs = 4500) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: SITE_REFERER },
    signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok) return null;
  const reader = res.body.getReader();
  const chunks = []; let total = 0, truncated = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value || !value.length) continue;
    if (total + value.length > maxBytes) {
      chunks.push(Buffer.from(value).subarray(0, maxBytes - total)); total = maxBytes; truncated = true;
      try { await reader.cancel(); } catch {}
      break;
    }
    chunks.push(Buffer.from(value)); total += value.length;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}
function parseHlsAttrs(line) {
  const attrs = {};
  const body = String(line || '').slice(String(line || '').indexOf(':') + 1);
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(body))) {
    let value = String(m[2] || '').trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[m[1]] = value;
  }
  return attrs;
}
function subtitleCodecOf(url) {
  try {
    const ext = new URL(url).pathname.toLowerCase().split('.').pop();
    if (ext === 'srt' || ext === 'vtt' || ext === 'ass' || ext === 'ssa') return ext === 'ssa' ? 'ass' : ext;
  } catch {}
  return 'vtt';
}
async function probeHls(url) {
  const key = String(url || '');
  if (!/^https?:\/\//.test(key)) return null;
  const hit = hlsProbeCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60000) return hit.data;
  try {
    const first = await fetchHlsText(key);
    if (!first) return null;
    const lines = first.text.split(/\r?\n/);
    const variants = [], subtitles = [];
    let pending = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith('#EXT-X-STREAM-INF:')) { pending = parseHlsAttrs(line); continue; }
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseHlsAttrs(line);
        if (String(attrs.TYPE || '').toUpperCase() === 'SUBTITLES' && attrs.URI) {
          let subUrl = '';
          try { subUrl = new URL(attrs.URI, key).toString(); } catch {}
          if (subUrl && !subtitles.some(s => s.url === subUrl)) {
            subtitles.push({
              url: subUrl,
              name: attrs.NAME || attrs.LANGUAGE || ('字幕 ' + (subtitles.length + 1)),
              language: attrs.LANGUAGE || undefined,
              codec: subtitleCodecOf(subUrl),
              default: /^yes$/i.test(String(attrs.DEFAULT || '')),
              forced: /^yes$/i.test(String(attrs.FORCED || '')),
            });
          }
        }
        continue;
      }
      if (line && !line.startsWith('#')) {
        if (pending) { variants.push({ ...pending, uri: line }); pending = null; }
      }
    }
    let width = 0, height = 0, bandwidth = 0, codecs = '';
    if (variants.length) {
      let best = variants[0];
      for (const v of variants) if (Number(v.BANDWIDTH || 0) >= Number(best.BANDWIDTH || 0)) best = v;
      bandwidth = Number(best.BANDWIDTH || 0) || 0;
      const resM = /^(\d+)x(\d+)$/i.exec(String(best.RESOLUTION || ''));
      if (resM) { width = Number(resM[1]); height = Number(resM[2]); }
      codecs = String(best.CODECS || '');
    }
    const codecList = codecs ? codecs.split(',').map(x => x.trim()).filter(Boolean) : [];
    const videoCodec = normalizeCodec(codecList.find(c => /^(avc|hvc|hev|vp0?9|av01)/i.test(c)));
    const audioCodec = normalizeCodec(codecList.find(c => /^(mp4a|ac-3|ec-3|opus|mp3)/i.test(c)));
    let playlistText = first.text, playlistTruncated = first.truncated;
    if (variants.length) {
      let variantUrl = '';
      try {
        let best = variants[0];
        for (const v of variants) if (Number(v.BANDWIDTH || 0) >= Number(best.BANDWIDTH || 0)) best = v;
        variantUrl = new URL(best.uri, key).toString();
      } catch {}
      if (variantUrl) {
        const vres = await fetchHlsText(variantUrl).catch(() => null);
        if (vres) { playlistText = vres.text; playlistTruncated = vres.truncated; }
        else { playlistText = ''; }
      }
    }
    let duration = 0, sawEnd = false;
    for (const rawLine of playlistText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === '#EXT-X-ENDLIST') { sawEnd = true; continue; }
      const m = /^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(line);
      if (m) duration += Number(m[1]) || 0;
    }
    // 未读到 ENDLIST 的直播/截断播放列表无法得到完整时长，宁可不填
    if (!sawEnd || duration <= 0) duration = 0;
    else duration = Math.round(duration * 1000) / 1000;
    const data = (width || height || bandwidth || videoCodec || audioCodec || duration || subtitles.length)
      ? { width: width || undefined, height: height || undefined, bandwidth: bandwidth || undefined,
          videoCodec: videoCodec || undefined, audioCodec: audioCodec || undefined,
          duration: duration || undefined, subtitles: subtitles.length ? subtitles : undefined,
          truncated: playlistTruncated || undefined }
      : null;
    if (hlsProbeCache.size > 400) hlsProbeCache.clear();
    hlsProbeCache.set(key, { at: Date.now(), data });
    return data;
  } catch { return null; }
}
function mediaSources(itemId, ep, probes = []) {
  return ep.sources.map((s, i) => {
    const p = probes[i] || (hlsProbeCache.get(s.url) || {}).data || null;
    // 不确定的编码不要伪造 h264/aac；探测到再输出，让播放器自行兜底
    const streams = [
      { Index: 0, Type: 'Video', Codec: p && p.videoCodec ? p.videoCodec : undefined,
        IsDefault: true, IsExternal: false,
        Width: p && p.width, Height: p && p.height, BitRate: p && p.bandwidth,
        DisplayTitle: p && p.width && p.height ? p.width + 'x' + p.height : '视频' },
      { Index: 1, Type: 'Audio', Codec: p && p.audioCodec ? p.audioCodec : undefined,
        IsDefault: true, IsExternal: false, DisplayTitle: '音频' },
    ];
    let defaultSubtitleIndex = -1;
    const subs = p && Array.isArray(p.subtitles) ? p.subtitles : [];
    subs.forEach((sub, si) => {
      const index = 2 + si;
      if (defaultSubtitleIndex < 0 && sub.default) defaultSubtitleIndex = index;
      streams.push({
        Index: index, Type: 'Subtitle', Codec: sub.codec || 'vtt',
        Language: sub.language || undefined,
        DisplayTitle: sub.name || sub.language || ('字幕 ' + (si + 1)),
        IsExternal: true, IsDefault: !!sub.default, IsForced: !!sub.forced,
        IsTextSubtitleStream: true, DeliveryMethod: 'External', DeliveryUrl: sub.url,
      });
    });
    if (defaultSubtitleIndex < 0 && subs.length) defaultSubtitleIndex = 2;
    const runtimeTicks = p && p.duration ? Math.round(p.duration * 10000000) : undefined;
    return {
      Id: itemId + '-src-' + i, Name: s.name, ItemId: itemId,
      Protocol: 'Http', Type: 'Default', Container: 'm3u8', IsRemote: true,
      Path: s.url, DirectStreamUrl: s.url, AddApiKeyToDirectStreamUrl: false,
      SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
      IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false,
      RequiresLooping: false, SupportsProbing: true, SupportsExternalStreams: !!subs.length,
      VideoType: 'VideoFile', Bitrate: p && p.bandwidth, RunTimeTicks: runtimeTicks,
      MediaStreams: streams,
      DefaultAudioStreamIndex: 1,
      DefaultSubtitleStreamIndex: defaultSubtitleIndex >= 0 ? defaultSubtitleIndex : undefined,
      Formats: [],
    };
  });
}

async function handleItems(url, uid) {
  const q = url.searchParams;
  const start = Math.max(0, Number(q.get('StartIndex') || 0));
  const limit = Math.min(500, Math.max(1, Number(q.get('Limit') || 100)));
  const parentId = q.get('ParentId') || '';
  const types = (q.get('IncludeItemTypes') || '').split(',').filter(Boolean);
  const search = q.get('SearchTerm') || '';
  const filters = (q.get('Filters') || '').split(',').map(s => s.trim()).filter(Boolean);
  const genreIds = (q.get('GenreIds') || '').split(',').filter(Boolean);
  const ids = (q.get('Ids') || '').split(',').filter(Boolean);
  const year = q.get('Years') ? q.get('Years').split(',')[0] : '';

  if (ids.length) {
    const items = [];
    for (const id of ids.slice(0, 100)) { try { items.push(await itemById(id, uid)); } catch {} }
    return queryResult(items, items.length, 0);
  }
  let m;
  if ((m = /^czzy-season-(\d+)$/.exec(parentId)) || ((m = /^czzy-vod-(\d+)$/.exec(parentId)) && types.includes('Episode'))) {
    const vod = await vodDetailById(m[1]);
    const series = seriesInfoForVod(vod);
    const eps = episodesOf(vod).map(ep => episodeItem(vod, ep, uid, series));
    return queryResult(eps.slice(start, start + limit), eps.length, start);
  }
  if ((m = /^czzy-vod-(\d+)$/.exec(parentId))) {
    const vod = await vodById(m[1]);
    if (isMovie(vod)) return queryResult([], 0, start);
    const series = seriesInfoForVod(vod);
    const vods = series.siblings.length ? series.siblings : [vod];
    const seasons = vods.map(v => seasonItem(v, uid, series));
    return queryResult(seasons.slice(start, start + limit), seasons.length, start);
  }
  const libMatch = /^czzy-lib-(\d+)$/.exec(parentId);
  const genreMatch = genreIds.length ? /^czzy-genre-(\d+)$/.exec(genreIds[0]) : null;
  if (!search && !genreMatch && !libMatch &&
      (types.includes('CollectionFolder') || q.get('Recursive') === 'false' && !parentId)) {
    return queryResult(LIBRARIES.map(l => libraryItem(l, uid)), LIBRARIES.length, start);
  }
  /* local DB whenever it holds rows for the scope (even mid-sync);
     live czzy fallback only for scopes with nothing synced yet */
  const providerIds = (q.get('AnyProviderIdEquals') || '').split(',').map(s => s.trim()).filter(Boolean);
  if (providerIds.length) {
    const items = await itemsByProviderIds(providerIds, types, uid);
    return queryResult(items.slice(start, start + limit), items.length, start);
  }
  const wantHistory = filters.includes('IsPlayed') && !search && !parentId &&
    (types.includes('Episode') || types.includes('Movie'));
  if (wantHistory) {
    const { items, total } = await historyItems(uid, types.includes('Episode'), types.includes('Movie'), start, limit);
    return queryResult(items, total, start);
  }
  const libType = libMatch ? Number(libMatch[1]) : null;
  const genreType = genreMatch ? Number(genreMatch[1]) : null;
  const localReady = localReadyFor({ libType, genreType });
  if (localReady) {
    const { list, total } = queryLocal({ libType, genreType, search, year, types, filters, uid, start, limit,
      sortBy: q.get('SortBy') || '', sortOrder: q.get('SortOrder') || '' });
    return queryResult(mergedVodItems(list, uid), total, start);
  }
  let fields;
  if (search) fields = { ac: 'videolist', wd: search };
  else if (genreType) fields = { ac: 'videolist', t: genreType };
  else if (libType) fields = { ac: 'videolist', t: libType };
  else fields = { ac: 'videolist' };
  if (year) fields.year = year;
  const { list, total } = await windowOf(fields, start, limit);
  let items = mergedVodItems(list, uid);
  if (types.length) items = items.filter(it => types.includes(it.Type));
  return queryResult(items, total, start);
}
async function itemById(id, uid) {
  let m;
  if ((m = /^czzy-lib-(\d+)$/.exec(id))) {
    const lib = LIBRARIES.find(l => l.type === Number(m[1]));
    if (!lib) throw Object.assign(new Error('not found'), { status: 404 });
    return libraryItem(lib, uid);
  }
  if ((m = /^czzy-season-(\d+)$/.exec(id))) {
    const vod = await vodById(m[1]);
    return seasonItem(vod, uid, seriesInfoForVod(vod));
  }
  if ((m = /^czzy-ep-(\d+)-(\d+)$/.exec(id))) {
    const vod = await vodDetailById(m[1]);
    const ep = episodesOf(vod)[Number(m[2])];
    if (!ep) throw Object.assign(new Error('not found'), { status: 404 });
    return episodeItem(vod, ep, uid, seriesInfoForVod(vod));
  }
  if ((m = /^czzy-vod-(\d+)$/.exec(id))) {
    const vod = await vodById(m[1]);
    const movie = isMovie(vod);
    const siblings = movie ? null : siblingSeasonVods(m[1]);
    const item = applyMergedSeriesMeta(vodItem(vod, uid), siblings);
    if (movie) {
      /* Rex 看详情的 MediaSources 判断有没有资源，电影以前没带被判没资源。 */
      try {
        const detail = await vodDetailById(m[1]);
        const ep = episodesOf(detail)[0];
        if (ep) {
          const sources = mediaSources(id, ep);
          item.Container = 'm3u8';
          item.Path = sources[0] ? sources[0].Path : undefined;
          item.MediaSources = sources;
          item.MediaStreams = sources[0] ? sources[0].MediaStreams : undefined;
          if (!item.RunTimeTicks && sources[0]) item.RunTimeTicks = sources[0].RunTimeTicks;
        }
      } catch {}
    }
    return item;
  }
  throw Object.assign(new Error('not found'), { status: 404 });
}


/* ---------------- admin panel (ip:port/ or /panel) ---------------- */
const PANEL_HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#08090d"><title>FAKEMBY · 管理面板</title>
<style>
:root{
  --bg:#08090d; --panel:#11131a; --panel2:#181b24; --elev:#1e222d;
  --hair:rgba(255,255,255,.07); --hair2:rgba(255,255,255,.12);
  --txt:#f3f5f9; --sub:#9aa0b0; --dim:#636a7c;
  --acc:#5b8cff; --acc-deep:#3f6fe0; --acc-soft:rgba(91,140,255,.13); --acc-soft2:rgba(91,140,255,.22);
  --ok:#34d399; --ok-soft:rgba(52,211,153,.13);
  --warn:#fbbf24; --warn-soft:rgba(251,191,36,.13);
  --err:#fb7185; --err-soft:rgba(251,113,133,.13);
  --violet:#a78bfa; --violet-soft:rgba(167,139,250,.16);
  --r-lg:18px; --r:14px; --r-sm:10px;
  --sh:0 1px 2px rgba(0,0,0,.35),0 10px 28px -14px rgba(0,0,0,.6);
  --sh-lg:0 2px 6px rgba(0,0,0,.4),0 24px 60px -18px rgba(0,0,0,.7);
}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
html,body{min-height:100%;background:var(--bg);color:var(--txt);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.5}
body{min-height:100vh;min-height:100dvh;overflow-x:hidden}
body::before{content:"";position:fixed;inset:0;z-index:0;pointer-events:none;
  background:radial-gradient(1000px 360px at 50% -10%,var(--acc-soft),transparent 68%),radial-gradient(700px 320px at 105% 0%,rgba(167,139,250,.08),transparent 72%)}
body::after{content:"";position:fixed;inset:0;z-index:0;pointer-events:none;opacity:.32;
  background-image:linear-gradient(var(--hair) 1px,transparent 1px),linear-gradient(90deg,var(--hair) 1px,transparent 1px);
  background-size:42px 42px;mask-image:linear-gradient(180deg,rgba(0,0,0,.65),transparent 68%)}
button,input{font:inherit}button{cursor:pointer;color:inherit}svg{display:block}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;color:var(--sub)}
.app{position:relative;z-index:1;max-width:1120px;margin:0 auto;padding:0 18px 44px}
.boot{min-height:70vh;display:flex;align-items:center;justify-content:center;gap:10px;color:var(--dim);font-size:13px}
.spinner{width:15px;height:15px;border:2px solid var(--hair2);border-top-color:var(--acc);border-radius:50%;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes fade{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes pulse{0%,100%{box-shadow:0 0 0 3px var(--acc-soft)}50%{box-shadow:0 0 0 5px rgba(91,140,255,.06)}}
.topbar{position:sticky;top:0;z-index:30;display:flex;align-items:center;gap:10px;margin:0 -18px 20px;padding:12px 18px;
  background:rgba(8,9,13,.78);border-bottom:1px solid var(--hair);backdrop-filter:saturate(150%) blur(16px)}
.brand{display:flex;align-items:center;gap:9px;min-width:0}
.brand-mark{width:34px;height:34px;flex:none;border-radius:11px;display:grid;place-items:center;color:var(--acc);
  background:linear-gradient(145deg,var(--acc-soft2),var(--panel2));border:1px solid rgba(91,140,255,.24);box-shadow:0 8px 24px -16px var(--acc)}
.brand-mark svg{width:17px;height:17px;fill:currentColor;stroke:none}
.brand-copy{display:flex;flex-direction:column;min-width:0;line-height:1.1}
.brand-title{font-size:14px;font-weight:750;letter-spacing:.5px;white-space:nowrap}
.brand-sub{font-size:9px;font-weight:600;letter-spacing:1.7px;color:var(--dim);margin-top:3px;white-space:nowrap}
.spacer{flex:1;min-width:0}
.conn{display:inline-flex;align-items:center;gap:6px;padding:5px 9px;border:1px solid var(--hair);border-radius:999px;background:var(--panel2);color:var(--sub);font-size:11px;white-space:nowrap}
.conn i{width:6px;height:6px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 3px var(--ok-soft)}
.conn.warn i{background:var(--warn);box-shadow:0 0 0 3px var(--warn-soft);animation:pulse 1.5s infinite}
.icon-btn{width:34px;height:34px;flex:none;display:grid;place-items:center;border:1px solid var(--hair);border-radius:10px;background:var(--panel2);color:var(--sub);transition:.15s}
.icon-btn:hover{border-color:var(--acc);color:var(--acc);background:var(--acc-soft)}
.icon-btn svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.content{animation:fade .28s cubic-bezier(.2,.7,.2,1)}
.page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;margin:0 2px 18px;padding-left:12px;border-left:3px solid var(--acc)}
.page-head h1{font-size:23px;font-weight:750;letter-spacing:-.35px;line-height:1.25}
.page-head p{color:var(--sub);font-size:12.5px;margin-top:4px}
.page-head .ghost{flex:none;margin-top:2px}
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:12px}
.stat{position:relative;overflow:hidden;background:linear-gradient(145deg,rgba(255,255,255,.025),transparent 58%),var(--panel);border:1px solid var(--hair);border-radius:var(--r);padding:14px 15px;box-shadow:var(--sh)}
.stat::after{content:"";position:absolute;right:-18px;top:-24px;width:82px;height:82px;border-radius:50%;background:var(--acc-soft);filter:blur(2px);pointer-events:none}
.stat-label{font-size:11px;color:var(--dim);font-weight:600;letter-spacing:.3px}
.stat-value{position:relative;z-index:1;margin-top:5px;font-size:21px;line-height:1.15;font-weight:750;letter-spacing:-.4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stat-foot{margin-top:5px;color:var(--dim);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.card{background:linear-gradient(145deg,rgba(255,255,255,.018),transparent 52%),var(--panel);border:1px solid var(--hair);border-radius:var(--r-lg);padding:16px;margin-bottom:12px;box-shadow:var(--sh)}
.card:hover{border-color:var(--hair2)}
.card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}
.card-title{display:flex;align-items:center;gap:10px;min-width:0}
.card-ico{width:34px;height:34px;flex:none;display:grid;place-items:center;border-radius:10px;background:var(--acc-soft);border:1px solid rgba(91,140,255,.2);color:var(--acc)}
.card-ico svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.card-title h2{font-size:14.5px;font-weight:680;letter-spacing:-.1px;line-height:1.3}
.card-sub{margin-top:3px;color:var(--dim);font-size:11.5px;line-height:1.4;overflow-wrap:anywhere}
.tag{display:inline-flex;align-items:center;gap:4px;flex:none;padding:3px 9px;border-radius:7px;background:var(--acc-soft);color:var(--acc);font-size:11px;font-weight:650;white-space:nowrap}
.tag.ok{background:var(--ok-soft);color:var(--ok)}
.tag.warn{background:var(--warn-soft);color:var(--warn)}
.tag.err{background:var(--err-soft);color:var(--err)}
.lib-list{margin-top:14px;border-top:1px solid var(--hair)}
.lib-row{display:grid;grid-template-columns:1.15fr .65fr .95fr 1.15fr;gap:10px;align-items:center;padding:11px 3px;border-bottom:1px solid var(--hair);min-width:0;font-size:12.5px}
.lib-row:last-child{border-bottom:0}
.lib-head{color:var(--dim);font-size:10.5px;font-weight:650;letter-spacing:.5px;padding-top:7px;padding-bottom:7px}
.lib-name{font-weight:650;color:var(--txt);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lib-count{color:var(--sub);font-variant-numeric:tabular-nums;text-align:right}
.lib-state{justify-self:start}
.lib-watermark{color:var(--dim);font-size:11.5px;text-align:right;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.setting-row{display:flex;align-items:flex-end;gap:10px;margin-top:14px}
.field{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1}
.field>span{font-size:11.5px;font-weight:650;color:var(--sub);letter-spacing:.2px}
input{width:100%;min-width:0;height:42px;padding:0 12px;border:1px solid var(--hair2);border-radius:var(--r-sm);background:var(--panel2);color:var(--txt);outline:none;transition:border .15s,box-shadow .15s}
input::placeholder{color:var(--dim)}
input:focus{border-color:var(--acc);box-shadow:0 0 0 3px var(--acc-soft)}
.btn,.ghost,.danger{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:42px;padding:0 16px;border-radius:var(--r-sm);border:1px solid transparent;font-size:13px;font-weight:650;white-space:nowrap;transition:transform .12s,filter .15s,border-color .15s,background .15s;text-decoration:none}
.btn{background:linear-gradient(180deg,var(--acc),var(--acc-deep));color:#fff;box-shadow:0 10px 24px -14px var(--acc)}
.btn:hover{filter:brightness(1.08)}
.btn:active,.ghost:active,.danger:active{transform:scale(.98)}
.btn:disabled,.ghost:disabled,.danger:disabled{opacity:.45;cursor:not-allowed;filter:none;transform:none}
.ghost{background:var(--panel2);border-color:var(--hair2);color:var(--sub)}
.ghost:hover{border-color:var(--acc);color:var(--acc);background:var(--acc-soft)}
.ghost svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.danger{background:var(--err-soft);border-color:rgba(251,113,133,.16);color:var(--err)}
.danger:hover{background:rgba(251,113,133,.2)}
.sm{min-height:32px;padding:0 10px;font-size:11.5px;border-radius:8px}
.form-msg{min-height:18px;margin-top:8px;color:var(--dim);font-size:12px;overflow-wrap:anywhere}
.form-msg.err{color:var(--err)}
.form-msg.ok{color:var(--ok)}
.hint{margin-top:10px;color:var(--dim);font-size:11.5px;line-height:1.6;overflow-wrap:anywhere}
.hint code{color:var(--sub)}
.user-list{margin-top:14px;border-top:1px solid var(--hair)}
.user-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 3px;border-bottom:1px solid var(--hair)}
.user-row:last-child{border-bottom:0}
.user-main{display:flex;align-items:center;gap:10px;min-width:0}
.avatar{width:34px;height:34px;flex:none;display:grid;place-items:center;border-radius:10px;background:var(--violet-soft);border:1px solid rgba(167,139,250,.18);color:var(--violet);font-size:13px;font-weight:750}
.user-copy{min-width:0}
.user-name{font-size:13px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.user-meta{margin-top:2px;color:var(--dim);font-size:11px;overflow-wrap:anywhere}
.user-actions{display:flex;align-items:center;gap:7px;flex:none}
.empty{padding:22px 10px;border:1px dashed var(--hair2);border-radius:12px;color:var(--dim);text-align:center;font-size:12.5px;margin-top:14px;background:rgba(255,255,255,.01)}
.form-grid{display:grid;grid-template-columns:1fr 1fr auto;gap:10px;align-items:end;margin-top:14px}
.foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 2px 0;color:var(--dim);font-size:11.5px}
.link-btn{border:0;background:transparent;color:var(--sub);font-size:11.5px;padding:4px}
.link-btn:hover{color:var(--acc)}
.login-wrap{min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:26px 16px}
.login-card{width:min(100%,420px);position:relative;overflow:hidden;background:linear-gradient(145deg,rgba(255,255,255,.035),transparent 58%),var(--panel);border:1px solid var(--hair2);border-radius:24px;padding:28px;box-shadow:var(--sh-lg);animation:fade .3s cubic-bezier(.2,.7,.2,1)}
.login-card::before{content:"";position:absolute;right:-76px;top:-90px;width:210px;height:210px;border-radius:50%;background:var(--acc-soft);filter:blur(6px);pointer-events:none}
.login-brand{display:flex;align-items:center;gap:10px;position:relative;z-index:1}
.login-brand .brand-mark{width:40px;height:40px;border-radius:13px}
.login-brand .brand-mark svg{width:19px;height:19px}
.login-card h1{position:relative;z-index:1;font-size:24px;font-weight:760;letter-spacing:-.5px;margin-top:24px}
.login-desc{position:relative;z-index:1;margin-top:6px;color:var(--sub);font-size:12.5px;line-height:1.6}
.login-form{position:relative;z-index:1;margin-top:22px}
.login-btn{width:100%;margin-top:11px;min-height:44px}
.login-foot{position:relative;z-index:1;margin-top:22px;color:var(--dim);font-size:11px;text-align:center;letter-spacing:.3px}
.err{color:var(--err);font-size:12px;min-height:18px;margin-top:8px;overflow-wrap:anywhere}
.modal-mask{position:fixed;inset:0;z-index:100;display:grid;place-items:center;padding:20px;background:rgba(3,5,10,.74);backdrop-filter:blur(8px);animation:fade .18s ease}
.modal-mask[hidden]{display:none}
.modal-card{width:min(100%,400px);background:linear-gradient(145deg,rgba(255,255,255,.03),transparent 58%),var(--panel2);border:1px solid var(--hair2);border-radius:20px;padding:20px;box-shadow:0 32px 90px rgba(0,0,0,.55);animation:pop .2s cubic-bezier(.2,.7,.2,1)}
.modal-card h3{font-size:16px;font-weight:720;letter-spacing:-.2px}
.modal-card p{margin-top:7px;color:var(--sub);font-size:12.5px;line-height:1.6;overflow-wrap:anywhere}
.modal-card .field{margin-top:16px}.modal-card .field[hidden]{display:none}
.modal-actions{display:flex;justify-content:flex-end;gap:9px;margin-top:18px}
.modal-actions .btn,.modal-actions .ghost,.modal-actions .danger{min-height:38px}
.upd-top{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:14px;min-width:0}
.upd-ver{color:var(--sub);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.upd-ver b{color:var(--txt);font-variant-numeric:tabular-nums}
.upd-bar{position:relative;height:10px;margin-top:12px;border-radius:99px;background:var(--panel2);border:1px solid var(--hair);overflow:hidden}
.upd-bar i{display:block;height:100%;width:0;border-radius:inherit;background:linear-gradient(90deg,var(--acc),var(--violet));transition:width .45s cubic-bezier(.2,.7,.2,1);position:relative;overflow:hidden}
.upd-bar.running i::after{content:"";position:absolute;inset:0;background:linear-gradient(110deg,transparent 20%,rgba(255,255,255,.35) 45%,transparent 70%);animation:updShine 1.25s linear infinite}
.upd-bar.ok i{background:linear-gradient(90deg,#22c55e,var(--ok))}
.upd-bar.err i{background:linear-gradient(90deg,#f43f5e,var(--err))}
@keyframes updShine{from{transform:translateX(-100%)}to{transform:translateX(100%)}}
.upd-status{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:9px;color:var(--sub);font-size:12px;line-height:1.5;min-width:0}
.upd-status .upd-msg{display:flex;align-items:center;gap:7px;min-width:0;overflow-wrap:anywhere}
.upd-status .upd-pct{flex:none;font-weight:700;color:var(--txt);font-variant-numeric:tabular-nums}
.upd-mini-spin{width:13px;height:13px;flex:none;border:2px solid var(--hair2);border-top-color:var(--acc);border-radius:50%;animation:spin .8s linear infinite}
.upd-log{margin-top:10px;padding:10px 11px;max-height:150px;overflow:auto;border:1px solid var(--hair);border-radius:10px;background:#0b0d13;color:var(--sub);font:11.5px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
.upd-log[hidden]{display:none}
.upd-changelog{margin-top:10px;border:1px solid var(--hair);border-radius:10px;background:rgba(255,255,255,.015)}
.upd-changelog summary{cursor:pointer;padding:9px 11px;color:var(--sub);font-size:12px;font-weight:600}
.upd-changelog pre{margin:0;padding:0 11px 11px;color:var(--dim);font:11.5px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:180px;overflow:auto}
.device-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 0;border-bottom:1px solid var(--hair)}
.device-row:last-child{border-bottom:0}
.device-main{min-width:0}.device-name{font-size:13px;font-weight:650;overflow-wrap:anywhere}.device-meta{margin-top:3px;color:var(--dim);font-size:11px;line-height:1.5;overflow-wrap:anywhere}
.device-actions{display:flex;gap:7px;flex:none;flex-wrap:wrap;justify-content:flex-end}
.toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%) translateY(10px);z-index:110;padding:10px 16px;border-radius:10px;background:var(--panel2);border:1px solid var(--hair2);color:var(--txt);font-size:12.5px;box-shadow:var(--sh-lg);opacity:0;pointer-events:none;transition:.2s}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
.toast.ok{border-color:rgba(52,211,153,.35)}
.toast.err{border-color:rgba(251,113,133,.35)}
@keyframes pop{from{opacity:0;transform:scale(.97) translateY(6px)}to{opacity:1;transform:none}}
.tmdb-switch-row{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:14px;padding:12px 13px;border:1px solid var(--hair);border-radius:12px;background:rgba(255,255,255,.015)}
.tmdb-switch-copy{min-width:0}.tmdb-switch-copy b{display:block;font-size:13px;font-weight:680}.tmdb-switch-copy small{display:block;margin-top:3px;color:var(--dim);font-size:11.5px;line-height:1.45}
.tmdb-switch{position:relative;display:inline-flex;width:44px;height:25px;flex:none;border-radius:99px;background:var(--panel2);border:1px solid var(--hair2);transition:.18s}
.tmdb-switch::after{content:"";position:absolute;left:3px;top:3px;width:17px;height:17px;border-radius:50%;background:var(--dim);transition:.18s}
.tmdb-switch-row input{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
.tmdb-switch-row input:checked + .tmdb-switch{background:var(--acc-soft2);border-color:rgba(91,140,255,.5)}
.tmdb-switch-row input:checked + .tmdb-switch::after{left:22px;background:var(--acc);box-shadow:0 0 0 3px var(--acc-soft)}
.tmdb-meter{margin-top:15px;padding-top:2px}.tmdb-meter-head{display:flex;justify-content:space-between;gap:10px;color:var(--sub);font-size:11.5px}.tmdb-meter-head b{color:var(--txt);font-variant-numeric:tabular-nums}
.tmdb-bar{height:6px;margin-top:7px;border-radius:99px;background:var(--panel2);overflow:hidden;border:1px solid var(--hair)}
.tmdb-bar i{display:block;height:100%;border-radius:inherit;background:linear-gradient(90deg,var(--acc),var(--violet));transition:width .3s}
.tmdb-state{display:flex;align-items:center;justify-content:space-between;gap:9px;margin-top:12px;color:var(--dim);font-size:11.5px;min-width:0}
.tmdb-state span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.upd-actions{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}.upd-actions .btn,.upd-actions .ghost{flex:1;min-width:120px}
.tmdb-actions{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}.tmdb-actions .btn,.tmdb-actions .ghost,.tmdb-actions .danger{flex:1;min-width:120px}
.tmdb-search{display:flex;align-items:flex-end;gap:9px;margin-top:16px;padding-top:14px;border-top:1px solid var(--hair)}
.tmdb-results{margin-top:10px}.tmdb-failed-list{max-height:280px;overflow:auto}.tmdb-result{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 3px;border-bottom:1px solid var(--hair);min-width:0}
.tmdb-result:last-child{border-bottom:0}.tmdb-result-main{min-width:0}.tmdb-result-name{font-size:13px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.tmdb-result-meta{margin-top:3px;color:var(--dim);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.tmdb-result-actions{display:flex;gap:6px;flex:none}.tmdb-result-actions .sm{min-width:62px}
@media(max-width:860px){.stats{grid-template-columns:repeat(2,minmax(0,1fr))}.page-head h1{font-size:22px}}
@media(max-width:620px){
  .app{padding:0 12px 34px}.topbar{margin:0 -12px 16px;padding:10px 12px;gap:8px}.brand-title{font-size:13px}.brand-sub{font-size:8px;letter-spacing:1.4px}
  .conn{padding:5px 8px;font-size:10px}.icon-btn{width:32px;height:32px}
  .page-head{flex-direction:column;gap:10px;margin-bottom:14px}.page-head .ghost{width:100%}
  .card{padding:14px;border-radius:16px}.card-sub{font-size:11px}
  .lib-head{display:none}.lib-row{grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;padding:12px 2px}
  .lib-name{grid-column:1;grid-row:1}.lib-count{grid-column:2;grid-row:1;text-align:right;font-size:12px}.lib-state{grid-column:1;grid-row:2}.lib-watermark{grid-column:2;grid-row:2;text-align:right;font-size:10.5px}
  .setting-row{flex-direction:column;align-items:stretch}.setting-row .btn{width:100%}
  .form-grid{grid-template-columns:1fr}.form-grid .btn{width:100%}
  .user-row{align-items:flex-start;flex-direction:column;gap:10px}.user-actions{width:100%}.user-actions button{flex:1}
  .foot{padding-top:4px}.login-card{padding:24px;border-radius:20px}
  .modal-card{padding:18px;border-radius:18px}.modal-actions .btn,.modal-actions .ghost,.modal-actions .danger{flex:1}
  .tmdb-switch-row{padding:11px}.tmdb-actions .btn,.tmdb-actions .ghost,.tmdb-actions .danger{min-width:0;flex:1}
  .tmdb-search{flex-direction:column;align-items:stretch}.tmdb-search .btn{width:100%}
  .tmdb-result{align-items:flex-start;flex-direction:column;gap:8px}.tmdb-result-actions{width:100%}.tmdb-result-actions .sm{flex:1}
  .upd-actions .btn,.upd-actions .ghost{flex:1}
  .device-row{align-items:flex-start;flex-direction:column}.device-actions{width:100%;justify-content:flex-start}
}
@media(max-width:380px){.brand-mark{width:30px;height:30px}.brand-sub{display:none}.stat{padding:12px}.stat-value{font-size:19px}.page-head h1{font-size:21px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
</style></head>
<body><div class="app" id="app"><div class="boot"><span class="spinner"></span>加载中…</div></div>
<script>
var app=document.getElementById('app');
var state=null;
var tmdbQuery='', tmdbResults=[], tmdbSearched=false;
var ICO={
 play:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
 sync:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.9-3M4 5v4h4"/><path d="M4 13a8 8 0 0 0 14.9 3M20 19v-4h-4"/></svg>',
 server:'<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/></svg>',
 users:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
 plus:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  tmdb:'<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M8 12h8M12 8v8"/><path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2"/></svg>',
 logout:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/><path d="M21 19V5a2 2 0 0 0-2-2h-6"/></svg>'
};
function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function fmt(n){return Number(n||0).toLocaleString('zh-CN');}
function when(v){if(!v)return '未完成';var d=new Date(v);return isNaN(d.getTime())?String(v):d.toLocaleString('zh-CN');}
async function api(path,opts){
  opts=opts||{};
  var r=await fetch(path,Object.assign({headers:{'Content-Type':'application/json'},credentials:'same-origin'},opts));
  var d={};try{d=await r.json();}catch(e){}
  if(!r.ok)throw new Error(d.ErrorMessage||('HTTP '+r.status));
  return d;
}
function loginView(msg){
  app.innerHTML='<div class="login-wrap"><div class="login-card">'+
    '<div class="login-brand"><span class="brand-mark">'+ICO.play+'</span><span class="brand-copy"><span class="brand-title">FAKEMBY</span><span class="brand-sub">EMBY GATEWAY</span></span></div>'+
    '<h1>管理面板</h1><p class="login-desc">输入部署时设置的面板管理密码。它不是 Emby 播放账号密码。</p>'+
    '<form class="login-form" onsubmit="doLogin(event)"><label class="field"><span>面板管理密码</span><input id="pw" type="password" autocomplete="current-password" placeholder="输入管理密码" required autofocus></label>'+
    '<button class="btn login-btn" id="loginBtn" type="submit">进入面板</button></form>'+
    '<p class="err" id="loginErr">'+esc(msg||'')+'</p><p class="login-foot">本地媒体库 · 多账号 · 同步管理</p></div></div>';
}
async function doLogin(e){
  if(e)e.preventDefault();
  var pw=document.getElementById('pw');var btn=document.getElementById('loginBtn');
  btn.disabled=true;btn.textContent='验证中…';
  try{await api('/panel/api/login',{method:'POST',body:JSON.stringify({password:pw.value})});await main();}
  catch(ex){loginView(ex.message||'登录失败');}
}
function statCard(label,value,foot,id){
  return '<div class="stat"><div class="stat-label">'+label+'</div><div class="stat-value"'+(id?' id="'+id+'"':'')+'>'+value+'</div><div class="stat-foot">'+foot+'</div></div>';
}
function tmdbTypeLabel(type){return ({1:'电影',2:'连续剧',3:'综艺',4:'动漫'})[Number(type)]||'';}
function tmdbCard(t){
  t=t||{};var full=t.full||{},inc=t.incremental||{};
  var enabled=!!t.enabled,keySet=!!t.keySet;
  var eligible=Number(t.eligible||0),matched=Number(t.matched||0);
  var pct=eligible?Math.min(100,Math.round(matched*100/eligible)):0;
  var running=!!full.running,done=!!full.done,started=!!full.started;
  var tag=enabled?(running?'全量匹配中':(keySet?'已开启':'缺少 Key')):'未开启';
  var tagClass=!enabled?'':(running?'warn':(keySet?'ok':'err'));
  var fullTotal=Number(full.total||eligible)||0;
  var fullLabel=running?'全量匹配中':(done?'全量已完成':(started?'全量已暂停':'全量未开始'));
  var fullDetail=running?('已处理 '+fmt(full.processed||0)+(fullTotal?' / '+fmt(fullTotal):'')):(done?'新入库和旧库都已跑过一遍':(started?'上次中断在全量游标处':'开启后从新入库倒序开始'));
  var startLabel=running?'匹配中…':(done?'重新全量':(started?'继续全量':'开始全量'));
  var failed=Number(t.failedCount||0),retry=t.retry||{},retryRunning=!!retry.running;
  var err=full.error||inc.error||retry.error||'';
  return '<section class="card"><div class="card-head"><div class="card-title"><span class="card-ico">'+ICO.tmdb+'</span><div><h2>TMDB 聚合匹配</h2><p class="card-sub">为电影、连续剧、动漫、综艺写入 TMDB ID，Forward / Rex 才能按作品聚合</p></div></div><span class="tag '+tagClass+'">'+tag+'</span></div>'+
    '<label class="tmdb-switch-row"><span class="tmdb-switch-copy"><b>开启 TMDB 聚合匹配</b><small>关闭后不再向播放器输出 Tmdb，但已保存的匹配不会删除</small></span><input id="tmdbToggle" type="checkbox" '+(enabled?'checked':'')+' onchange="toggleTmdb(this.checked)"><span class="tmdb-switch"></span></label>'+
    '<form class="setting-row" onsubmit="saveTmdbKey(event)"><label class="field"><span>TMDB API Key</span><input id="tmdbKey" type="password" autocomplete="off" placeholder="'+(keySet?'已配置，留空不修改':'填写 v3 API Key 或 v4 Read Token')+'"></label><button class="btn" id="tmdbKeyBtn" type="submit">保存 Key</button></form>'+
    '<p class="hint">Key 加密保存在本机 SQLite（也可用 TMDB_API_KEY 环境变量注入），面板不会回显。第一次开启会自动跑一遍全量；之后只补新增条目。全量按新入库倒序，随时可停，不影响增量；没匹配上或请求失败的条目会记录，可单独重试。</p>'+
    '<div class="tmdb-meter"><div class="tmdb-meter-head"><span>已匹配 <b>'+fmt(matched)+'</b> / '+fmt(eligible)+' 条</span><span>'+pct+'%</span></div><div class="tmdb-bar"><i style="width:'+pct+'%"></i></div></div>'+
    '<div class="tmdb-state"><span>'+fullLabel+' · '+fullDetail+'</span><span>'+(running&&full.current?'正在：'+esc(full.current):'')+'</span></div>'+
    '<div class="tmdb-actions"><button class="btn" type="button" onclick="startTmdbFull()" '+(running||!enabled?'disabled':'')+'>'+startLabel+'</button><button class="ghost" type="button" onclick="stopTmdbFull()" '+(running?'':'disabled')+'>停止全量</button><button class="ghost" type="button" onclick="retryTmdbFailed()" '+(retryRunning||!enabled||!keySet||failed<=0?'disabled':'')+'>'+(retryRunning?'重试中 '+fmt(retry.processed||0)+'/'+fmt(retry.total||failed):'重试失败项 '+fmt(failed))+'</button>'+(retryRunning?'<button class="ghost" type="button" onclick="stopTmdbRetry()">停止重试</button>':'')+'<button class="ghost" type="button" onclick="main()">刷新状态</button></div>'+
    (failed>0||retryRunning?'<div class="tmdb-state"><span>待重试 <b>'+fmt(failed)+'</b> 条'+(retryRunning?' · 重试已处理 '+fmt(retry.processed||0)+'，成功 '+fmt(retry.matched||0):'')+'</span><span>'+(retry.current?'正在：'+esc(retry.current):'')+'</span></div>':'')+
    (failed>0&&(t.failedItems||[]).length?'<div class="tmdb-results tmdb-failed-list">'+(t.failedItems||[]).map(function(it){
      return '<div class="tmdb-result"><div class="tmdb-result-main"><div class="tmdb-result-name">'+esc(it.name)+'</div><div class="tmdb-result-meta">'+esc(it.error||'未匹配')+' · 已试 '+fmt(it.attempts||1)+' 次</div></div><div class="tmdb-result-actions"><button class="ghost sm" type="button" onclick="retryTmdbOne('+Number(it.vodId)+',this)" '+(retryRunning||!enabled||!keySet?'disabled':'')+'>重试</button></div></div>';
    }).join('')+'</div>':'')+
    (err?'<p class="form-msg err">'+esc(err)+'</p>':'')+
    '<form class="tmdb-search" onsubmit="searchTmdb(event)"><label class="field"><span>搜索本地库并单独匹配</span><input id="tmdbSearch" value="'+esc(tmdbQuery)+'" placeholder="输入电影 / 剧集名称" autocomplete="off"></label><button class="btn" type="submit" id="tmdbSearchBtn">搜索</button></form>'+
    '<div class="tmdb-results" id="tmdbResults"></div>'+
    '<p class="hint">自动匹配会按标题相似度、年份和季数校验；匹配不到就留空，不会硬配。需要修正时点「指定 ID」直接填 TMDB 数字 ID。</p></section>';
}
function renderTmdbResults(items){
  var box=document.getElementById('tmdbResults');if(!box)return;
  items=items||[];
  if(!items.length){box.innerHTML='<div class="empty">'+(tmdbSearched?'没有搜到，换个关键词试试':'搜索后会在这里显示结果')+'</div>';return;}
  var enabled=!!(state&&state.tmdb&&state.tmdb.enabled);
  box.innerHTML=items.map(function(it){
    var cur=it.current;
    var curText=cur?('TMDB '+esc(cur.tmdbId)+' · '+(cur.source==='manual'?'手动':'自动')):'未匹配';
    return '<div class="tmdb-result"><div class="tmdb-result-main"><div class="tmdb-result-name">'+esc(it.name)+'</div><div class="tmdb-result-meta">'+esc(it.typeName||tmdbTypeLabel(it.type))+' · '+esc(it.year||'—')+' · '+curText+'</div></div><div class="tmdb-result-actions"><button class="ghost sm js-tmdb-auto" type="button" data-id="'+esc(it.vodId)+'" data-name="'+esc(it.name)+'" '+(enabled?'':'disabled')+'>自动匹配</button><button class="ghost sm js-tmdb-manual" type="button" data-id="'+esc(it.vodId)+'" data-name="'+esc(it.name)+'" '+(enabled?'':'disabled')+'>'+(cur?'改 ID':'指定 ID')+'</button>'+(cur?'<button class="danger sm js-tmdb-clear" type="button" data-id="'+esc(it.vodId)+'" data-name="'+esc(it.name)+'">清除</button>':'')+'</div></div>';
  }).join('');
  document.querySelectorAll('.js-tmdb-auto').forEach(function(btn){btn.addEventListener('click',function(){autoTmdb(btn.dataset.id,btn.dataset.name,btn);});});
  document.querySelectorAll('.js-tmdb-manual').forEach(function(btn){btn.addEventListener('click',function(){manualTmdb(btn.dataset.id,btn.dataset.name);});});
  document.querySelectorAll('.js-tmdb-clear').forEach(function(btn){btn.addEventListener('click',function(){clearTmdb(btn.dataset.id,btn.dataset.name);});});
}
function updateTmdbResult(vodId,match){
  for(var i=0;i<tmdbResults.length;i++)if(Number(tmdbResults[i].vodId)===Number(vodId)){
    if(match)tmdbResults[i].current={tmdbId:String(match.tmdbId),mediaType:match.mediaType,season:match.season,source:match.source||'auto',title:match.title||''};
    else tmdbResults[i].current=null;
    break;
  }
}
async function saveTmdbKey(e){
  e.preventDefault();
  var input=document.getElementById('tmdbKey'),btn=document.getElementById('tmdbKeyBtn');
  var key=input?input.value.trim():'';
  if(!key){toast('请先填写 TMDB API Key','err');if(input)input.focus();return;}
  btn.disabled=true;btn.textContent='验证中…';
  try{await api('/panel/api/tmdb/config',{method:'POST',body:JSON.stringify({apiKey:key})});await main();toast('TMDB API Key 已保存','ok');}
  catch(ex){toast(ex.message,'err');btn.disabled=false;btn.textContent='保存 Key';}
}
async function toggleTmdb(checked){
  var input=document.getElementById('tmdbKey');
  var key=input?input.value.trim():'';
  try{var body={enabled:!!checked};if(checked&&key)body.apiKey=key;await api('/panel/api/tmdb/config',{method:'POST',body:JSON.stringify(body)});await main();toast(checked?'TMDB 聚合匹配已开启':'TMDB 聚合匹配已关闭',checked?'ok':'');}
  catch(ex){toast(ex.message,'err');await main();}
}
async function retryTmdbOne(vodId,btn){
  if(btn){btn.disabled=true;btn.textContent='重试中…';}
  try{
    var d=await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId)})});
    toast('已匹配 TMDB '+d.match.tmdbId,'ok');await main();
  }catch(ex){toast(ex.message,'err');if(btn){btn.disabled=false;btn.textContent='重试';}await main();}
}
async function retryTmdbFailed(){
  try{await api('/panel/api/tmdb/failed/retry',{method:'POST',body:'{}'});toast('已开始重试失败条目','ok');await main();setTimeout(main,2500);}
  catch(ex){toast(ex.message,'err');}
}
async function stopTmdbRetry(){
  try{await api('/panel/api/tmdb/failed/stop',{method:'POST',body:'{}'});toast('已请求停止重试','ok');await main();}
  catch(ex){toast(ex.message,'err');}
}
async function startTmdbFull(){
  var full=(state&&state.tmdb&&state.tmdb.full)||{};
  try{await api('/panel/api/tmdb/full/start',{method:'POST',body:JSON.stringify({reset:!!full.done})});await main();toast(full.done?'已重新开始全量匹配':'全量匹配已启动','ok');}
  catch(ex){toast(ex.message,'err');}
}
async function stopTmdbFull(){
  try{await api('/panel/api/tmdb/full/stop',{method:'POST'});toast('已请求停止全量，当前条目处理完就停','ok');await main();}
  catch(ex){toast(ex.message,'err');}
}
async function searchTmdb(e){
  e.preventDefault();
  var input=document.getElementById('tmdbSearch'),btn=document.getElementById('tmdbSearchBtn');
  var q=input?input.value.trim():'';
  tmdbQuery=q;
  if(!q){tmdbResults=[];tmdbSearched=false;renderTmdbResults(tmdbResults);return;}
  btn.disabled=true;btn.textContent='搜索中…';
  try{var d=await api('/panel/api/tmdb/search?q='+encodeURIComponent(q));tmdbResults=d.items||[];tmdbSearched=true;renderTmdbResults(tmdbResults);}
  catch(ex){toast(ex.message,'err');if(input)input.focus();}
  finally{btn.disabled=false;btn.textContent='搜索';}
}
async function autoTmdb(vodId,name,btn){
  if(btn){btn.disabled=true;btn.textContent='匹配中…';}
  try{
    var d=await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId)})});
    updateTmdbResult(vodId,d.match);await main();toast('「'+(name||'')+'」已匹配 TMDB '+d.match.tmdbId,'ok');
  }catch(ex){toast(ex.message,'err');if(btn){btn.disabled=false;btn.textContent='自动匹配';}}
}
async function manualTmdb(vodId,name){
  var id=await openModal({title:'指定 TMDB ID',desc:'为「'+(name||'')+'」填写 TMDB 数字 ID。会自动判断电影或剧集；填错可重新修改。',input:true,inputType:'text',label:'TMDB ID',placeholder:'例如 12345',emptyMsg:'TMDB ID 不能为空',okText:'匹配'});
  if(id===null)return;
  try{
    var d=await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId),tmdbId:String(id).trim()})});
    updateTmdbResult(vodId,d.match);await main();toast('已指定 TMDB '+d.match.tmdbId,'ok');
  }catch(ex){toast(ex.message,'err');}
}
async function clearTmdb(vodId,name){
  var ok=await openModal({title:'清除 TMDB 匹配',desc:'清除「'+(name||'')+'」的 TMDB ID 后，它不会再参与 Forward / Rex 聚合。',okText:'清除',danger:true});
  if(!ok)return;
  try{await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId),clear:true})});updateTmdbResult(vodId,null);await main();toast('已清除 TMDB 匹配','ok');}
  catch(ex){toast(ex.message,'err');}
}
var updState=null,updTimer=null,updPolling=false;
function stopUpdTimer(){if(updTimer){clearInterval(updTimer);updTimer=null;}}
function renderUpdateCard(u){
  var box=document.getElementById('updateCardBody');if(!box)return;
  u=u||{};updState=u;
  var running=!!u.running,ok=u.ok,pct=Math.max(0,Math.min(100,Number(u.percent||0)));
  var available=!!u.available&&!running;
  var cls=running?'running':(ok===true?'ok':(ok===false?'err':''));
  var tag=running?('更新中 '+pct+'%'):(ok===true?'已更新':(ok===false?(u.rolledBack?'已回滚':'更新失败'):(available?'有新版':(u.latest?'已是最新':'未检查'))));
  var tagCls=running?'warn':(ok===true?'ok':(ok===false?'err':(available?'warn':'')));
  var msg=u.message||(running?'正在更新…':(ok===true?'更新成功':(ok===false?'更新失败':'点击检查更新获取最新版本')));
  var ver='当前版本 <b>v'+esc(u.current||state&&state.version||'--')+'</b>';
  if(u.latest)ver+=' · 最新版本 <b>v'+esc(u.latest)+'</b>';
  if(u.checkedAt)ver+=' · 检查于 '+esc(when(new Date(u.checkedAt).toISOString()));
  if(u.checkError)ver+=' · <span style="color:var(--err)">检查失败：'+esc(u.checkError)+'</span>';
  var logs=(u.log||[]).slice(-30);
  var html='<div class="card-head"><div class="card-title"><span class="card-ico">'+ICO.sync+'</span><div><h2>在线更新</h2><p class="card-sub">后台下载、校验、自动备份、重启与失败回滚；离开面板或锁屏也会继续</p></div></div><span class="tag '+tagCls+'">'+tag+'</span></div>'+
    '<div class="upd-top"><div class="upd-ver">'+ver+'</div></div>'+
    '<div class="upd-bar '+(cls||'')+'"><i style="width:'+(running||ok===true||ok===false?pct:0)+'%"></i></div>'+
    '<div class="upd-status"><span class="upd-msg">'+(running?'<span class="upd-mini-spin"></span>':'')+esc(msg)+'</span><span class="upd-pct">'+(running||ok===true||ok===false?pct+'%':'')+'</span></div>'+
    '<div class="upd-actions">'+
      '<button class="ghost" id="updCheckBtn" type="button" onclick="checkUpdate()" '+(running?'disabled':'')+'>检查更新</button>'+
      '<button class="btn" id="updStartBtn" type="button" onclick="startUpdate(false)" '+(running||!available?'disabled':'')+'>'+(running?'更新中…':'立即更新'+(u.latest?' v'+esc(u.latest):''))+'</button>'+
      (!running&&u.latest&&!available?'<button class="ghost" type="button" onclick="startUpdate(true)">重装最新版</button>':'')+
    '</div>'+
    (u.changelog?'<details class="upd-changelog"><summary>查看更新日志</summary><pre>'+esc(u.changelog)+'</pre></details>':'')+
    '<pre class="upd-log" id="updLog"'+(logs.length?'':' hidden')+'>'+esc(logs.join('\\n'))+'</pre>'+
    '<p class="hint">点「立即更新」后由独立后台进程执行，面板关闭、手机锁屏或切到后台都不会中断；再次打开面板会立即恢复实时进度。更新完成后面板自动刷新，失败会自动回滚到旧版本。</p>';
  box.innerHTML=html;
}
async function pollUpdate(){
  if(updPolling)return;updPolling=true;
  try{
    var u=await api('/panel/api/version');
    if(state)state.update=u;renderUpdateCard(u);
    if(u.running){try{localStorage.setItem('fakemby_update_pending','1');}catch(e){}}
    else{
      stopUpdTimer();try{localStorage.removeItem('fakemby_update_pending');}catch(e){}
      if(u.ok===false)toast(u.message||'更新失败','err');
    }
  }catch(e){
    if(updState&&updState.running)renderUpdateCard(Object.assign({},updState,{message:'服务正在重启，等待恢复后自动显示最新进度…'}));
  }finally{updPolling=false;}
}
function ensureUpdatePoll(){
  if(!updTimer)updTimer=setInterval(pollUpdate,1000);
  pollUpdate();
}
async function checkUpdate(){
  if(updState&&updState.running)return;
  var btn=document.getElementById('updCheckBtn');
  if(btn){btn.disabled=true;btn.innerHTML='<span class="upd-mini-spin"></span> 检查中…';}
  try{
    var u=await api('/panel/api/version?check=1');
    if(state)state.update=u;renderUpdateCard(u);
    toast(u.checkError?'检查失败：'+u.checkError:(u.available?'发现新版本 v'+u.latest:'已是最新版本'),u.checkError?'err':'ok');
    if(u.running)ensureUpdatePoll();
  }catch(e){toast(e.message||'检查失败','err');renderUpdateCard(updState||{});}
}
async function startUpdate(force){
  if(updState&&updState.running)return;
  if(!force){
    var ok=await openModal({title:'在线更新 FAKEMBY？',desc:'将下载最新版本并在后台重启服务。更新期间面板和播放器会短暂断开；可以关闭页面或锁屏，回来后自动显示真实进度，失败会自动回滚。',okText:'开始更新'});
    if(!ok)return;
  }
  try{localStorage.setItem('fakemby_update_pending','1');}catch(e){}
  var btn=document.getElementById('updStartBtn');
  if(btn){btn.disabled=true;btn.innerHTML='<span class="upd-mini-spin"></span> 启动中…';}
  try{
    var u=await api('/panel/api/update',{method:'POST',body:JSON.stringify({force:!!force})});
    if(state)state.update=u;renderUpdateCard(u);ensureUpdatePoll();toast('已开始后台更新','ok');
  }catch(e){
    try{localStorage.removeItem('fakemby_update_pending');}catch(_){}
    toast(e.message||'启动更新失败','err');renderUpdateCard(updState||{});
  }
}
function autoCheckUpdate(){
  if(updState&&updState.running)return;
  var ts=Number(updState&&updState.checkedAt||0);
  if(!updState||!ts||Date.now()-ts>6*3600000){
    api('/panel/api/version?check=1').then(function(u){if(state)state.update=u;renderUpdateCard(u);if(u.running)ensureUpdatePoll();}).catch(function(){});
  }
}
async function openDevices(userId,name){
  try{
    var d=await api('/panel/api/sessions');
    var rows=(d.items||[]).filter(function(s){return s.userId===userId;});
    document.getElementById('devicesTitle').textContent='登录设备 · '+(name||'');
    document.getElementById('devicesBody').innerHTML=(rows.length?rows.map(function(s){
      var meta=[s.client||'未知客户端',s.deviceName||'',s.ip||'',s.lastSeenAt?'最近活跃 '+when(new Date(s.lastSeenAt).toISOString()):'',s.expiresAt?'到期 '+when(new Date(s.expiresAt).toISOString()):''].filter(Boolean).join(' · ');
      return '<div class="device-row"><div class="device-main"><div class="device-name">'+esc(s.deviceName||s.client||'未知设备')+'</div><div class="device-meta">'+esc(meta)+'</div></div><div class="device-actions"><button class="danger sm js-kick-one" type="button" data-id="'+esc(s.id)+'">踢下线</button></div></div>';
    }).join(''):'<div class="empty">没有新版登录会话（旧版播放器凭证可通过下方“全部踢下线”失效）</div>')+
      '<div class="modal-actions" style="justify-content:space-between"><button class="danger" type="button" id="devicesKickAll">全部踢下线</button><button class="ghost" type="button" id="devicesCloseBtn">关闭</button></div>';
    document.getElementById('devicesMask').hidden=false;
    document.querySelectorAll('.js-kick-one').forEach(function(btn){btn.addEventListener('click',async function(){
      btn.disabled=true;
      try{await api('/panel/api/sessions/'+encodeURIComponent(btn.dataset.id),{method:'DELETE'});toast('已踢下线','ok');openDevices(userId,name);main();}
      catch(ex){toast(ex.message,'err');btn.disabled=false;}
    });});
    document.getElementById('devicesCloseBtn').onclick=function(){document.getElementById('devicesMask').hidden=true;};
    document.getElementById('devicesKickAll').onclick=async function(){
      if(!window.confirm('确定让「'+(name||'')+'」的所有设备（含旧版登录凭证）全部下线？'))return;
      try{var r=await api('/panel/api/users/'+encodeURIComponent(userId)+'/sessions',{method:'DELETE'});document.getElementById('devicesMask').hidden=true;toast('已踢下线 '+(r.revoked||0)+' 个会话，旧凭证同时失效','ok');main();}
      catch(ex){toast(ex.message,'err');}
    };
  }catch(ex){toast(ex.message,'err');}
}
document.addEventListener('visibilitychange',function(){
  if(document.hidden)return;
  var pending=false;try{pending=localStorage.getItem('fakemby_update_pending')==='1';}catch(e){}
  if(pending||(updState&&updState.running))ensureUpdatePoll();
});
async function main(){
  var st;
  try{st=await api('/panel/api/status');}catch(e){return loginView(e.message==='请先登录面板'?'':(e.message||''));}
  state=st;
  var libs=Object.entries(st.sync.libraries||{});
  var running=!!st.sync.running;
  var total=fmt(st.sync.totalItems);
  var last=esc(when(st.sync.lastSyncAt));
  var libRows=libs.map(function(pair){
    var name=pair[0],l=pair[1]||{},done=!!l.fullSyncDone;
    var stateHtml=done?'<span class="tag ok">已全量</span>':'<span class="tag warn">同步中 '+(l.nextPage||1)+'/'+(l.pagecount||'?')+'</span>';
    return '<div class="lib-row"><span class="lib-name">'+esc(name)+'</span><span class="lib-count">'+fmt(l.count)+'</span><span class="lib-state">'+stateHtml+'</span><span class="lib-watermark" title="'+esc(l.watermark||'')+'">'+esc(l.watermark||'—')+'</span></div>';
  }).join('');
  var users=(st.users||[]).map(function(u){
    var initial=(u.username||'?').slice(0,1).toUpperCase();
    return '<div class="user-row"><div class="user-main"><span class="avatar">'+esc(initial)+'</span><div class="user-copy"><div class="user-name">'+esc(u.username)+'</div><div class="user-meta">创建于 '+esc(when(u.created_at))+' · '+(Number(u.sessions||0)?fmt(u.sessions)+' 个活跃登录设备':'无新版登录会话')+'</div></div></div><div class="user-actions"><button class="ghost sm js-devices" type="button" data-id="'+esc(u.id)+'" data-name="'+esc(u.username)+'">设备</button><button class="ghost sm js-reset" type="button" data-id="'+esc(u.id)+'" data-name="'+esc(u.username)+'">改密码</button><button class="danger sm js-del" type="button" data-id="'+esc(u.id)+'" data-name="'+esc(u.username)+'">删除</button></div></div>';
  }).join('');
  var statCards=
    statCard('本地条目',total,'已入库元数据','')+
    statCard('媒体库',libs.length+' 个','电影 / 剧集 / 动漫 / 综艺','')+
    statCard('同步间隔',fmt(st.sync.intervalMin)+' 分钟',running?'正在同步':'自动增量','')+
    statCard('服务器',esc(st.serverName||'czzy'),'Emby 显示名','statServer');
  app.innerHTML='<header class="topbar"><div class="brand"><span class="brand-mark">'+ICO.play+'</span><span class="brand-copy"><span class="brand-title">FAKEMBY</span><span class="brand-sub">EMBY GATEWAY</span></span></div><span class="spacer"></span><span class="conn'+(running?' warn':'')+'"><i></i>'+(running?'同步中':'运行中')+'</span><button class="icon-btn" type="button" onclick="logout()" aria-label="退出面板" title="退出面板">'+ICO.logout+'</button></header>'+
  '<main class="content"><div class="page-head"><div><h1>管理面板</h1><p>同步、账号与播放器设置</p></div><button class="ghost js-sync" type="button" onclick="runSync()">'+ICO.sync+' 立即同步</button></div>'+
  '<section class="stats">'+statCards+'</section>'+
  '<section class="card" id="updateCard"><div id="updateCardBody"></div></section>'+
  '<section class="card"><div class="card-head"><div class="card-title"><span class="card-ico">'+ICO.sync+'</span><div><h2>同步状态</h2><p class="card-sub">本地库 '+total+' 条 · 上次同步 '+last+' · 每 '+fmt(st.sync.intervalMin)+' 分钟增量</p></div></div><span class="tag '+(running?'warn':'ok')+'">'+(running?'同步进行中':'已就绪')+'</span></div>'+
  '<div class="lib-list"><div class="lib-row lib-head"><span>媒体库</span><span>条数</span><span>状态</span><span class="lib-watermark">水位线</span></div>'+libRows+'</div><p class="form-msg err" id="syncMsg"></p></section>'+
  '<section class="card"><div class="card-head"><div class="card-title"><span class="card-ico">'+ICO.server+'</span><div><h2>服务器设置</h2><p class="card-sub">修改客户端显示的服务器名称</p></div></div><span class="tag">Emby</span></div>'+
  '<form class="setting-row" onsubmit="saveServerName(event)"><label class="field"><span>Emby 服务器名称</span><input id="serverNameInput" maxlength="64" value="'+esc(st.serverName||'')+'" placeholder="例如：我的影库" autocomplete="off"></label><button class="btn" id="saveNameBtn" type="submit">保存名称</button></form>'+
  '<p class="form-msg" id="nameMsg"></p><p class="hint">会显示在 Rex、SenPlayer、Infuse 的服务器列表里。连接地址 <code>http://本机IP:'+esc(st.port)+'</code>，保存后立即生效，不需要重启。</p></section>'+
  tmdbCard(st.tmdb)+
  '<section class="card"><div class="card-head"><div class="card-title"><span class="card-ico">'+ICO.users+'</span><div><h2>Emby 账号</h2><p class="card-sub">播放器登录用，可创建多个</p></div></div><span class="tag">'+(st.users||[]).length+' 个</span></div>'+
  (users?'<div class="user-list">'+users+'</div>':'<div class="empty">还没有 Emby 账号，在下面创建一个</div>')+'</section>'+
  '<section class="card"><div class="card-head"><div class="card-title"><span class="card-ico">'+ICO.plus+'</span><div><h2>新建账号</h2><p class="card-sub">创建后即可在播放器登录</p></div></div></div>'+
  '<form class="form-grid" onsubmit="addUser(event)"><label class="field"><span>用户名</span><input id="nu" autocomplete="username" placeholder="例如：family" required></label><label class="field"><span>密码</span><input id="np" type="password" autocomplete="new-password" placeholder="至少 6 位" minlength="6" required></label><button class="btn" id="addUserBtn" type="submit">创建账号</button></form><p class="form-msg err" id="uerr"></p></section>'+
  '<footer class="foot"><span>FAKEMBY · 本地媒体库</span><button class="link-btn" type="button" onclick="logout()">退出面板</button></footer></main>'+
  '<div class="modal-mask" id="modalMask" hidden><div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modalTitle"><h3 id="modalTitle"></h3><p id="modalDesc"></p><label class="field" id="modalField" hidden><span id="modalLabel">新密码</span><input id="modalInput" type="password" autocomplete="new-password" placeholder="至少 6 位"></label><p class="form-msg err" id="modalErr"></p><div class="modal-actions"><button class="ghost" id="modalCancel" type="button">取消</button><button class="btn" id="modalOk" type="button">确认</button></div></div></div>'+
  '<div class="modal-mask" id="devicesMask" hidden><div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="devicesTitle" style="width:min(100%,460px)"><h3 id="devicesTitle">登录设备</h3><div id="devicesBody" style="margin-top:10px"></div></div></div>'+
  '<div class="toast" id="toast"></div>';
  bindUserActions();
  updState=st.update||{};renderUpdateCard(updState);
  var updPending=false;try{updPending=localStorage.getItem('fakemby_update_pending')==='1';}catch(e){}
  if(updState.running||updPending)ensureUpdatePoll();else autoCheckUpdate();
  if(tmdbSearched)renderTmdbResults(tmdbResults);
}
document.addEventListener('click',function(e){var dm=document.getElementById('devicesMask');if(dm&&e.target===dm)dm.hidden=true;});
function bindUserActions(){
  document.querySelectorAll('.js-devices').forEach(function(btn){btn.addEventListener('click',function(){openDevices(btn.dataset.id,btn.dataset.name);});});
  document.querySelectorAll('.js-reset').forEach(function(btn){btn.addEventListener('click',function(){resetPw(btn.dataset.id,btn.dataset.name);});});
  document.querySelectorAll('.js-del').forEach(function(btn){btn.addEventListener('click',function(){delUser(btn.dataset.id,btn.dataset.name);});});
}
var modalResolve=null;
function toast(msg,type){
  var el=document.getElementById('toast');if(!el)return;
  el.textContent=msg;el.className='toast show '+(type||'');
  clearTimeout(toast._t);toast._t=setTimeout(function(){el.className='toast '+(type||'');},2200);
}
function openModal(opts){
  return new Promise(function(resolve){
    modalResolve=resolve;
    var mask=document.getElementById('modalMask');
    var field=document.getElementById('modalField');
    var input=document.getElementById('modalInput');
    var err=document.getElementById('modalErr');
    var ok=document.getElementById('modalOk');
    document.getElementById('modalTitle').textContent=opts.title||'';
    document.getElementById('modalDesc').textContent=opts.desc||'';
    document.getElementById('modalLabel').textContent=opts.label||'新密码';
    err.textContent='';
    ok.textContent=opts.okText||'确认';
    ok.className=opts.danger?'danger':'btn';
    if(opts.input){field.hidden=false;input.value='';input.placeholder=opts.placeholder||'';input.minLength=opts.minLength||0;input.type=opts.inputType||'password';input.autocomplete=opts.inputType==='text'?'off':'new-password';}
    else field.hidden=true;
    mask.hidden=false;
    document.getElementById('modalCancel').onclick=function(){closeModal(null);};
    mask.onclick=function(e){if(e.target===mask)closeModal(null);};
    ok.onclick=function(){
      if(opts.input){
        var v=input.value;
        if(!v){err.textContent=opts.emptyMsg||'内容不能为空';input.focus();return;}
        if(opts.minLength&&v.length<opts.minLength){err.textContent='密码至少 '+opts.minLength+' 位';input.focus();return;}
        closeModal(v);
      }else closeModal(true);
    };
    if(opts.input)setTimeout(function(){input.focus();},30);
  });
}
function closeModal(value){
  var mask=document.getElementById('modalMask');if(mask)mask.hidden=true;
  var r=modalResolve;modalResolve=null;if(r)r(value);
}
async function addUser(e){
  e.preventDefault();
  var username=document.getElementById('nu').value.trim();
  var password=document.getElementById('np').value;
  var btn=document.getElementById('addUserBtn');
  var err=document.getElementById('uerr');
  err.textContent='';
  if(!username||!password){err.textContent='用户名和密码不能为空';return;}
  btn.disabled=true;btn.textContent='创建中…';
  try{await api('/panel/api/users',{method:'POST',body:JSON.stringify({username:username,password:password})});await main();}
  catch(ex){err.textContent=ex.message;btn.disabled=false;btn.textContent='创建账号';}
}
async function delUser(id,name){
  var ok=await openModal({title:'删除账号',desc:'删除「'+name+'」后，该账号将无法再登录播放器。',okText:'删除',danger:true});
  if(!ok)return;
  try{await api('/panel/api/users/'+encodeURIComponent(id),{method:'DELETE'});await main();toast('账号已删除','ok');}
  catch(ex){toast(ex.message,'err');}
}
async function resetPw(id,name){
  var pw=await openModal({title:'修改密码',desc:'为「'+name+'」设置新的播放器登录密码。',input:true,label:'新密码',placeholder:'至少 6 位',emptyMsg:'新密码不能为空',okText:'保存',minLength:6});
  if(pw===null)return;
  try{await api('/panel/api/users/'+encodeURIComponent(id)+'/password',{method:'POST',body:JSON.stringify({password:pw})});toast('密码已修改，该账号需重新登录播放器','ok');}
  catch(ex){toast(ex.message,'err');}
}
async function runSync(){
  var btn=document.querySelector('.js-sync');
  var msg=document.getElementById('syncMsg');
  if(btn){btn.disabled=true;btn.innerHTML=ICO.sync+' 同步中…';}
  if(msg)msg.textContent='';
  try{await api('/panel/api/sync',{method:'POST'});setTimeout(main,1200);}
  catch(ex){if(msg)msg.textContent=ex.message;if(btn){btn.disabled=false;btn.innerHTML=ICO.sync+' 立即同步';}}
}
async function saveServerName(e){
  e.preventDefault();
  var input=document.getElementById('serverNameInput');
  var btn=document.getElementById('saveNameBtn');
  var msg=document.getElementById('nameMsg');
  var name=input.value.trim();
  msg.className='form-msg';msg.textContent='';
  if(!name){msg.textContent='服务器名称不能为空';msg.classList.add('err');input.focus();return;}
  btn.disabled=true;btn.textContent='保存中…';
  try{
    var d=await api('/panel/api/server-name',{method:'POST',body:JSON.stringify({serverName:name})});
    if(state)state.serverName=d.serverName;
    var stat=document.getElementById('statServer');if(stat)stat.textContent=d.serverName;
    input.value=d.serverName;msg.textContent='已保存，客户端重新连接后可见';msg.classList.add('ok');
  }catch(ex){msg.textContent=ex.message;msg.classList.add('err');}
  finally{btn.disabled=false;btn.textContent='保存名称';}
}
async function logout(){try{await api('/panel/api/logout',{method:'POST'});}catch(e){}loginView();}
main();
</script></body></html>`;
async function handlePanel(req, res, path, method) {
  let m;
  if (path === '/' || path === '/panel' || path === '/web' || path.startsWith('/web/'))
    return send(res, 200, PANEL_HTML, 'text/html; charset=utf-8');
  if (path === '/panel/api/login' && method === 'POST') {
    if (!PANEL_PASSWORD) return send(res, 503, { ErrorMessage: '未设置 PANEL_PASSWORD，面板已禁用' });
    const limitKey = 'panel:' + clientIp(req);
    const retry = loginLimitRetry(limitKey);
    if (retry) { res.setHeader('Retry-After', String(retry)); return send(res, 429, { ErrorMessage: '登录失败次数过多，请 ' + Math.ceil(retry / 60) + ' 分钟后再试' }); }
    const body = await readBody(req);
    const got = Buffer.from(String(body.password || ''));
    const want = Buffer.from(PANEL_PASSWORD);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      recordLoginFailure(limitKey, 5, 10 * 60000);
      return send(res, 401, { ErrorMessage: '面板管理密码错误' });
    }
    clearLoginFailures(limitKey);
    const exp = Date.now() + 7 * 86400000;
    res.setHeader('Set-Cookie', 'fakemby_panel=' + encodeURIComponent(panelSessionToken(exp)) +
      '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + 7 * 86400);
    return send(res, 200, { ok: true });
  }
  if (!panelAuthed(req)) return send(res, 401, { ErrorMessage: '请先登录面板' });
  if (path === '/panel/api/logout' && method === 'POST') {
    res.setHeader('Set-Cookie', 'fakemby_panel=; Path=/; HttpOnly; Max-Age=0');
    return send(res, 200, { ok: true });
  }
  if (path === '/panel/api/status') {
    const sessCount = db ? new Map(db.prepare('SELECT user_id, COUNT(*) c FROM sessions GROUP BY user_id').all().map(r => [r.user_id, Number(r.c)])) : new Map();
    return send(res, 200, { port: PORT, serverName: SERVER_NAME, version: SERVER_VERSION,
      sync: syncStatus(), tmdb: tmdbStatus(),
      update: updater.publicSnapshot(DATA_DIR, SERVER_VERSION),
      users: listUsers().map(u => ({ id: u.id, username: u.username, created_at: u.created_at,
        sessions: sessCount.get(u.id) || 0 })) });
  }
  if (path === '/panel/api/version' && method === 'GET') {
    const check = new URL(req.url, 'http://localhost').searchParams.get('check') === '1';
    const snap = check ? await updater.checkForUpdate({ dataDir: DATA_DIR, currentVersion: SERVER_VERSION })
      : updater.publicSnapshot(DATA_DIR, SERVER_VERSION);
    return send(res, 200, snap);
  }
  if (path === '/panel/api/update' && method === 'POST') {
    const body = await readBody(req);
    let plan;
    try { plan = detectUpdatePlan(); } catch (e) { plan = { error: e.message }; }
    if (plan.error) return send(res, 409, { ErrorMessage: plan.error });
    const snap = await updater.startUpdate({
      baseDir: __dirname, dataDir: DATA_DIR, port: PORT, currentVersion: SERVER_VERSION,
      mode: plan.mode, launchStyle: plan.launchStyle, oldPid: process.pid, force: !!body.force,
    });
    if (snap.ok === false && !snap.running) return send(res, 500, { ErrorMessage: snap.error || '更新启动失败', ...snap });
    return send(res, 202, snap);
  }
  if (path === '/panel/api/sessions' && method === 'GET')
    return send(res, 200, { items: listSessions() });
  if ((m = /^\/panel\/api\/sessions\/([A-Za-z0-9]+)$/.exec(path)) && method === 'DELETE') {
    const ok = revokeSession(m[1]);
    return send(res, ok ? 200 : 404, ok ? { ok: true } : { ErrorMessage: '会话不存在或已失效' });
  }
  if ((m = /^\/panel\/api\/users\/([^/]+)\/sessions$/.exec(path)) && method === 'DELETE') {
    const n = revokeUserSessions(m[1]);
    return send(res, 200, { ok: true, revoked: n });
  }
  if (path === '/panel/api/tmdb/failed/retry' && method === 'POST') {
    if (!TMDB_ENABLED || !TMDB_KEY) return send(res, 400, { ErrorMessage: '请先开启 TMDB 聚合匹配并配置 API Key' });
    if (tmdbRetry.running) return send(res, 409, { ErrorMessage: '失败重试任务已在运行', ...tmdbStatus() });
    runTmdbRetryFailed().catch(e => console.error('[tmdb] retry failed:', e.message));
    return send(res, 202, { started: true, ...tmdbStatus() });
  }
  if (path === '/panel/api/tmdb/failed/stop' && method === 'POST') {
    tmdbRetry.stopRequested = true;
    return send(res, 200, { ok: true, ...tmdbStatus() });
  }
  if (path === '/panel/api/server-name' && method === 'POST') {
    if (!db) return send(res, 503, { ErrorMessage: '数据库不可用，无法保存服务器名称' });
    const body = await readBody(req);
    const name = Array.from(String(body.serverName || '').trim().replace(/[\u0000-\u001f\u007f]/g, ' '))
      .slice(0, 64).join('').trim();
    if (!name) return send(res, 400, { ErrorMessage: '服务器名称不能为空' });
    metaSet('server_name', name);
    SERVER_NAME = name;
    return send(res, 200, { ok: true, serverName: SERVER_NAME });
  }
  if (path === '/panel/api/users' && method === 'POST') {
    const body = await readBody(req);
    const u = createUser(body.username, body.password);
    return send(res, 201, { id: u.id, username: u.username });
  }
  if ((m = /^\/panel\/api\/users\/([^/]+)$/.exec(path)) && method === 'DELETE') {
    deleteUser(m[1]); return send(res, 200, { ok: true });
  }
  if ((m = /^\/panel\/api\/users\/([^/]+)\/password$/.exec(path)) && method === 'POST') {
    const body = await readBody(req);
    resetUserPassword(m[1], body.password);
    return send(res, 200, { ok: true });
  }
  if (path === '/panel/api/sync' && method === 'POST') {
    runSync('panel'); return send(res, 202, { started: true });
  }
  if (path === '/panel/api/tmdb/config' && method === 'POST') {
    if (!db) return send(res, 503, { ErrorMessage: '数据库不可用，无法保存 TMDB 设置' });
    const body = await readBody(req);
    if (body.apiKey !== undefined && String(body.apiKey).trim() && body.enabled !== false) await tmdbSaveKey(body.apiKey);
    if (body.enabled !== undefined) return send(res, 200, await setTmdbEnabled(!!body.enabled));
    return send(res, 200, tmdbStatus());
  }
  if (path === '/panel/api/tmdb/full/start' && method === 'POST') {
    const body = await readBody(req);
    try {
      const started = startTmdbFull(!!body.reset);
      return send(res, started ? 202 : 409, { started, ...tmdbStatus() });
    } catch (e) { return send(res, e.status || 400, { ErrorMessage: e.message }); }
  }
  if (path === '/panel/api/tmdb/full/stop' && method === 'POST') {
    stopTmdbFull();
    return send(res, 200, { ok: true, ...tmdbStatus() });
  }
  if (path === '/panel/api/tmdb/search' && method === 'GET') {
    if (!db) return send(res, 503, { ErrorMessage: '数据库不可用' });
    const q = clean(new URL(req.url, 'http://localhost').searchParams.get('q') || '');
    if (!q) return send(res, 400, { ErrorMessage: '请输入要搜索的剧名' });
    const like = '%' + q.replace(/[\\%_]/g, ch => '\\' + ch) + '%';
    const rows = db.prepare(`SELECT vod_id, name, year, type_id_1, first_seen_at FROM items
      WHERE type_id_1 IN (1,2,3,4) AND name LIKE ? ESCAPE '\\'
      ORDER BY first_seen_at DESC LIMIT 24`).all(like);
    return send(res, 200, { items: rows.map(r => {
      const cur = tmdbMap.get(Number(r.vod_id));
      return { vodId: Number(r.vod_id), name: clean(r.name), year: Number(r.year) || 0,
        type: Number(r.type_id_1), typeName: LIBRARIES.find(l => l.type === Number(r.type_id_1))?.name || '',
        current: cur ? { tmdbId: String(cur.tmdbId), mediaType: cur.mediaType, season: cur.season,
          source: cur.source, title: cur.title } : null };
    }) });
  }
  if (path === '/panel/api/tmdb/match' && method === 'POST') {
    const body = await readBody(req);
    const vodId = Number(body.vodId);
    const vod = vodId ? localVod(vodId) : null;
    if (!vod) return send(res, 404, { ErrorMessage: '本地库里找不到这条作品' });
    if (body.clear) {
      if (db) db.prepare('DELETE FROM tmdb_matches WHERE vod_id=?').run(vodId);
      deleteTmdbMapEntry(vodId);
      return send(res, 200, { ok: true, cleared: true });
    }
    try {
      const match = await tmdbMatchVod(vod, { manualId: body.tmdbId, manualType: body.mediaType, force: true });
      if (!match) return send(res, 404, { ErrorMessage: '没有匹配到可靠的 TMDB 条目，可手动填写 ID' });
      return send(res, 200, { ok: true, match });
    } catch (e) {
      if (!body.tmdbId) tmdbMarkFailed(vodId, e.message);
      return send(res, e.status || 502, { ErrorMessage: e.message });
    }
  }
  return send(res, 404, { ErrorMessage: 'Not found: ' + path });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let path = decodeURIComponent(url.pathname).replace(/\/+$/, '') || '/';
  if (path.toLowerCase().startsWith('/emby/')) path = path.slice(5);
  else if (path.toLowerCase() === '/emby') path = '/';
  const method = req.method;
  console.log(method, path + url.search.replace(/api_key=[^&]+/g, 'api_key=***'));
  try {
    /* panel (root) + public */
    if (path === '/' || path === '/panel' || path.startsWith('/panel/') || path === '/web' || path.startsWith('/web/'))
      return await handlePanel(req, res, path, method);
    if (path === '/System/Ping') return send(res, 200, 'Emby Server', 'text/plain');
    if (path === '/System/Info/Public') return send(res, 200, { LocalAddress: '', ServerName: SERVER_NAME,
      Version: '4.8.11.0', ProductName: 'Emby Server', OperatingSystem: 'Linux', Id: SERVER_ID,
      FakembyVersion: SERVER_VERSION });
    if (path === '/Users/Public') {
      if (!ALLOW_PUBLIC_USERS) return send(res, 200, []);
      return send(res, 200, listUsers().map(u => ({ Name: u.username, Id: u.id, HasPassword: true, HasConfiguredPassword: true })));
    }
    if (path === '/Users/AuthenticateByName' && method === 'POST') {
      const body = await readBody(req);
      const username = String(body.Username || '');
      const ip = clientIp(req);
      const limitKey = 'emby:' + ip + ':' + username.toLowerCase();
      const retry = loginLimitRetry(limitKey);
      if (retry) { res.setHeader('Retry-After', String(retry)); return send(res, 429, { ErrorMessage: 'Too many failed login attempts' }); }
      const loginUser = verifyUser(username, String(body.Pw != null ? body.Pw : body.Password || ''));
      if (loginUser) {
        clearLoginFailures(limitKey);
        const auth = String(req.headers['x-emby-authorization'] || req.headers['authorization'] || '');
        const pick = (re) => { const mm = re.exec(auth); return mm ? mm[1] : ''; };
        const client = pick(/Client="([^"]*)"/) || String(body.Client || 'Emby');
        const deviceName = pick(/Device="([^"]*)"/) || String(body.DeviceName || body.Device || 'Emby Client');
        const deviceId = String(body.DeviceId || pick(/DeviceId="([^"]*)"/) || '');
        const accessToken = createSession(loginUser, { client, deviceId, deviceName, ip });
        return send(res, 200, { User: userObj(loginUser), SessionInfo: { Id: crypto.randomUUID(), UserId: loginUser.id,
          UserName: loginUser.username, Client: client, DeviceName: deviceName, DeviceId: deviceId,
          ApplicationVersion: '1.0.0', IsActive: true, SupportsMediaControl: true, SupportsRemoteControl: true,
          NowPlayingItem: null, PlayState: { CanSeek: true, IsPaused: false, IsMuted: false, RepeatMode: 'RepeatNone', PositionTicks: 0 },
          AdditionalUsers: [], ServerId: SERVER_ID },
          AccessToken: accessToken, ServerId: SERVER_ID });
      }
      recordLoginFailure(limitKey, 8, 10 * 60000);
      return send(res, 401, { ErrorMessage: 'Invalid user or password' });
    }
    const currentUser = authedUser(req, url);
    if (!currentUser && !panelAuthed(req)) return send(res, 401, { ErrorMessage: 'Unauthorized' });
    const uid = currentUser ? currentUser.id : 'panel';

    let m;
    if (path === '/Sync/Status') return send(res, 200, syncStatus());
    if (path === '/Sync/Run' && method === 'POST') {
      runSync('manual'); // async; poll /Sync/Status
      return send(res, 202, { started: true, running: syncState.running });
    }
    if (path === '/System/Info') return send(res, 200, systemInfo());
    if (path === '/System/Configuration' || path === '/Branding/Configuration')
      return send(res, 200, { LoginDisclaimer: '', CustomCss: '' });
    if (path === '/Users') return send(res, 200, listUsers().map(userObj));
    if (/^\/Users\/[^/]+$/.test(path)) return send(res, 200, userObj(currentUser || listUsers()[0]));
    if (/^\/Users\/[^/]+\/Views$/.test(path))
      return send(res, 200, queryResult(LIBRARIES.map(l => libraryItem(l, uid)), LIBRARIES.length, 0));
    if (/^\/Users\/[^/]+\/Items\/Latest$/.test(path)) {
      const parentId = url.searchParams.get('ParentId') || '';
      const limit = Math.min(100, Number(url.searchParams.get('Limit') || 16));
      const lib = /^czzy-lib-(\d+)$/.exec(parentId);
      const libType = lib ? Number(lib[1]) : null;
      if (localReadyFor({ libType }))
        return send(res, 200, mergedVodItems(latestLocal(libType, limit), uid, { canonical: true })); // true新入库序
      const { list } = await windowOf(lib ? { ac: 'videolist', t: lib[1] } : { ac: 'videolist' }, 0, limit);
      return send(res, 200, list.map(v => vodItem(v, uid)));
    }
    if ((m = /^\/Users\/[^/]+\/Items\/Resume$/.exec(path))) {
      const start = Math.max(0, Number(url.searchParams.get('StartIndex') || 0));
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('Limit') || 20)));
      const { items, total } = await resumeEntries(uid, start, limit);
      return send(res, 200, queryResult(items, total, start));
    }
    if (path === '/Shows/NextUp') {
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('Limit') || 20)));
      const items = await nextUpItems(uid, limit);
      return send(res, 200, queryResult(items, items.length, 0));
    }
    if (/^\/Users\/[^/]+\/Suggestions$/.test(path))
      return send(res, 200, queryResult([], 0, 0));
    if (/^\/Users\/[^/]+\/Items$/.test(path) || path === '/Items')
      return send(res, 200, await handleItems(url, uid));
    if ((m = /^\/Users\/[^/]+\/Items\/([^/]+)$/.exec(path)) || (m = /^\/Items\/([^/]+)$/.exec(path)))
      return send(res, 200, await itemById(m[1], uid));
    if ((m = /^\/Shows\/([^/]+)\/Seasons$/.exec(path))) {
      const vodId = /^czzy-vod-(\d+)$/.exec(m[1]);
      if (!vodId) return send(res, 200, queryResult([], 0, 0));
      const baseVod = await vodById(vodId[1]);
      const series = seriesInfoForVod(baseVod);
      const vods = series.siblings.length ? series.siblings : [baseVod];
      const seasons = vods.map(v => seasonItem(v, uid, series));
      return send(res, 200, queryResult(seasons, seasons.length, 0));
    }
    if ((m = /^\/Shows\/([^/]+)\/Episodes$/.exec(path))) {
      const vodId = /^czzy-vod-(\d+)$/.exec(m[1]);
      if (!vodId) return send(res, 200, queryResult([], 0, 0));
      const seasonId = /^czzy-season-(\d+)$/.exec(url.searchParams.get('SeasonId') || '');
      const vod = await vodDetailById(seasonId ? seasonId[1] : vodId[1]);
      const series = seriesInfoForVod(vod);
      const eps = episodesOf(vod).map(ep => episodeItem(vod, ep, uid, series));
      const start = Number(url.searchParams.get('StartIndex') || 0);
      const limit = Number(url.searchParams.get('Limit') || eps.length);
      return send(res, 200, queryResult(eps.slice(start, start + limit), eps.length, start));
    }
    if (path === '/Studios' || /^\/Users\/[^/]+\/Studios$/.test(path))
      return send(res, 200, queryResult([], 0, 0));
    if (path === '/Genres' || /^\/Users\/[^/]+\/Genres$/.test(path)) {
      const parentId = url.searchParams.get('ParentId') || '';
      const lib = /^czzy-lib-(\d+)$/.exec(parentId);
      const subs = lib ? (SUBGENRES[lib[1]] || []) : Object.values(SUBGENRES).flat();
      return send(res, 200, queryResult(subs.map(([t, n]) => ({ Name: n, ServerId: SERVER_ID,
        Id: 'czzy-genre-' + t, Type: 'Genre', IsFolder: true, ImageTags: {}, BackdropImageTags: [] })), subs.length, 0));
    }
    if (path === '/Search/Hints') {
      const term = url.searchParams.get('SearchTerm') || '';
      if (!term) return send(res, 200, { SearchHints: [], TotalRecordCount: 0 });
      let list, total, items;
      if (localReadyFor({})) {
        ({ list, total } = queryLocal({ search: term, start: 0, limit: 20 }));
        items = mergedVodItems(list, uid);
      } else {
        ({ list, total } = await windowOf({ ac: 'videolist', wd: term }, 0, 20));
        items = list.map(v => vodItem(v, uid));
      }
      return send(res, 200, { SearchHints: items.map(it => ({
        ItemId: it.Id, Id: it.Id, Name: it.Name, Type: it.Type, MediaType: 'Video',
        ProductionYear: it.ProductionYear, PrimaryImageTag: it.ImageTags.Primary })), TotalRecordCount: total });
    }
    if ((m = /^\/Items\/([^/]+)\/Similar$/.exec(path))) return send(res, 200, queryResult([], 0, 0));
    if ((m = /^\/Items\/([^/]+)\/Images(?:\/([^/]+))?(?:\/\d+)?$/.exec(path))) {
      let img;
      const libId = /^czzy-lib-(\d+)$/.exec(m[1]);
      if (libId) {
        const cover = libraryCover(Number(libId[1]));
        img = m[2] === 'Backdrop' && cover.slide ? cover.slide : cover.pic;
      } else {
        const vodId = /^czzy-(?:vod|season|ep)-(\d+)/.exec(m[1]);
        if (!vodId) return send(res, 404, null);
        const vod = await vodById(vodId[1]); // local metadata carries the poster URL
        img = (m[2] === 'Backdrop' && vod.vod_pic_slide) ? vod.vod_pic_slide : vod.vod_pic;
      }
      if (!img) return send(res, 404, null);
      try {
        const got = await safeImageFetch(img);
        res.writeHead(200, { 'Content-Type': got.contentType,
          'Content-Length': got.buf.length, 'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff' });
        return res.end(got.buf);
      } catch (e) {
        console.error('[image] blocked/failed:', e.message);
        return send(res, 404, null);
      }
    }
    if ((m = /^\/Items\/([^/]+)\/PlaybackInfo$/.exec(path))) {
      if (method === 'POST') await readBody(req);
      const { ep } = await resolvePlayable(m[1], true, uid); // play URLs always fetched live
      const probes = await Promise.all(ep.sources.map(s => probeHls(s.url).catch(() => null)));
      return send(res, 200, { MediaSources: mediaSources(m[1], ep, probes),
        PlaySessionId: crypto.randomUUID().replace(/-/g, '') });
    }
    if ((m = /^\/Videos\/([^/]+)\/(stream|master\.m3u8|original\.m3u8)$/.exec(path))) {
      const { ep } = await resolvePlayable(m[1], false, uid);
      const srcIdx = Number((/-src-(\d+)$/.exec(url.searchParams.get('MediaSourceId') || '') || [])[1] || 0);
      const target = (ep.sources[srcIdx] || ep.sources[0]).url;
      res.writeHead(302, { Location: target });
      return res.end();
    }
    if (path.startsWith('/Sessions/Playing')) {
      let body = {};
      try { body = await readBody(req); } catch {}
      const kind = path.endsWith('/Stopped') ? 'stop' : (path.endsWith('/Progress') ? 'progress' : 'start');
      recordPlayReport(uid, body, kind);
      return send(res, 204, null);
    }
    if ((m = /^\/Users\/[^/]+\/(FavoriteItems|PlayedItems)\/([^/]+)$/.exec(path))) {
      const d = userData.get(uid + '|' + m[2]) || {};
      if (m[1] === 'FavoriteItems') d.IsFavorite = method !== 'DELETE';
      else {
        d.LastPlayedDate = new Date().toISOString(); d.LastPlayedAt = Date.now();
        if (method === 'DELETE') { d.Played = false; d.PlaybackPositionTicks = 0; }
        else { d.Played = true; d.PlaybackPositionTicks = 0; d.PlayCount = Number(d.PlayCount || 0) + 1; }
      }
      userData.set(uid + '|' + m[2], d); saveUserData(uid, m[2]);
      return send(res, 200, ud(m[2], uid));
    }
    if ((m = /^\/Users\/[^/]+\/Items\/([^/]+)\/UserData$/.exec(path)) && method === 'GET')
      return send(res, 200, ud(m[1], uid));
    if (/^\/Users\/[^/]+\/Items\/[^/]+\/UserData$/.test(path) && method === 'POST') {
      const id = path.split('/')[4];
      const body = await readBody(req);
      const d = { ...(userData.get(uid + '|' + id) || {}), ...body };
      userData.set(uid + '|' + id, d); saveUserData(uid, id);
      return send(res, 200, ud(id, uid));
    }
    if (path === '/Sessions') return send(res, 200, []);
    if (path === '/Devices' || path === '/Devices/Options') return send(res, 200, { Items: [], TotalRecordCount: 0 });
    if (path === '/Library/VirtualFolders') return send(res, 200, LIBRARIES.map(l => ({
      Name: l.name, Locations: [], CollectionType: l.collection, LibraryOptions: {} })));
    if (path === '/Library/MediaFolders')
      return send(res, 200, queryResult(LIBRARIES.map(l => libraryItem(l, uid)), LIBRARIES.length, 0));
    if (path === '/LiveTv/Channels' || path === '/LiveTv/Programs') return send(res, 200, queryResult([], 0, 0));
    console.log('  unhandled', method, path);
    return send(res, 404, { ErrorMessage: 'Not found: ' + path });
  } catch (e) {
    console.error(method, path, e.message);
    return send(res, e.status || 500, { ErrorMessage: e.message });
  }
});
server.listen(PORT, HOST, () => {
  console.log(`FAKEMBY listening on ${HOST}:${PORT} version=${SERVER_VERSION} panel=${PANEL_PASSWORD ? 'on' : 'OFF (set PANEL_PASSWORD)'} users=${listUsers().length} db=${db ? DATA_DIR : 'off (live-only)'}`);
  if (!process.env.TOKEN_SECRET) console.warn('[security] 未设置 TOKEN_SECRET，当前使用面板密码派生密钥；公网部署请设置随机 TOKEN_SECRET');
  if (PANEL_PASSWORD && String(PANEL_PASSWORD).length < 12) console.warn('[security] PANEL_PASSWORD 过短，建议至少 12 位');
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, 'server.pid'), String(process.pid)); } catch {}
  updater.onServerReady({ dataDir: DATA_DIR, currentVersion: SERVER_VERSION });
  if (db) {
    setTimeout(() => runSync('startup'), 1000);
    syncState.timer = setInterval(() => runSync('interval'), SYNC_INTERVAL_MIN * 60000);
    syncState.timer.unref();
  }
});
