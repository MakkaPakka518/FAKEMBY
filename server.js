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
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 8096);
const HOST = process.env.HOST || '0.0.0.0';
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';
const SEED_USERNAME = process.env.EMBY_USERNAME || '';
const SEED_PASSWORD = process.env.EMBY_PASSWORD || '';
const SERVER_NAME = process.env.SERVER_NAME || 'czzy';
const CZZY_API = (process.env.CZZY_API || 'https://api.changzhang.tv/api.php/provide/vod/').replace(/\?$/, '');
const SECRET = process.env.TOKEN_SECRET || ('fakemby:' + PANEL_PASSWORD + ':' + SERVER_NAME);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SYNC_INTERVAL_MIN = Math.max(1, Number(process.env.SYNC_INTERVAL_MIN || 30));
const SYNC_CONCURRENCY = Math.min(16, Math.max(1, Number(process.env.SYNC_CONCURRENCY || 4)));
const SYNC_OVERLAP_MIN = Math.max(0, Number(process.env.SYNC_OVERLAP_MIN || 60));
const SYNC_MAX_PAGES = Math.max(1, Number(process.env.SYNC_MAX_PAGES || 50)); // incremental cap per library
const SYNC_FULL_INTERVAL_HOURS = Math.max(0, Number(process.env.SYNC_FULL_INTERVAL_HOURS || 0)); // 0 = never re-full (deletions not reconciled)
const DETAIL_CACHE_MIN = Math.max(0, Number(process.env.DETAIL_CACHE_MIN || 60));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
const SERVER_ID = crypto.createHash('md5').update('fakemby:' + SERVER_NAME).digest('hex');

/* czzy top-level categories (from ac=list class, verified 2026-12-13) */
const LIBRARIES = [
  { type: 1, name: '电影', collection: 'movies' },
  { type: 2, name: '连续剧', collection: 'tvshows' },
  { type: 4, name: '动漫', collection: 'tvshows' },
  { type: 3, name: '综艺', collection: 'tvshows' },
  { type: 5, name: '短剧', collection: 'tvshows' },
  { type: 8, name: '体育', collection: 'tvshows' },
];
const SUBGENRES = {
  1: [[101,'动作片'],[102,'喜剧片'],[103,'科幻片'],[104,'恐怖片'],[105,'爱情片'],[106,'剧情片'],[107,'战争片'],[6,'纪录片'],[108,'动画片'],[109,'伦理片']],
  2: [[201,'国产剧'],[202,'欧美剧'],[203,'香港剧'],[204,'韩国剧'],[205,'台湾剧'],[206,'日本剧'],[207,'海外剧'],[208,'泰国剧']],
  4: [[401,'国产动漫'],[402,'日韩动漫'],[403,'欧美动漫'],[404,'港台动漫'],[405,'海外动漫']],
  3: [[301,'大陆综艺'],[302,'港台综艺'],[303,'日韩综艺'],[304,'欧美综艺']],
  5: [[501,'都市脑洞'],[502,'古装仙侠'],[503,'反转爽文'],[504,'重生民国'],[505,'穿越年代'],[506,'现代言情'],[507,'闪婚离婚'],[508,'女恋总裁']],
  8: [[801,'足球'],[802,'篮球']],
};
const SYNC_ONLY = (process.env.SYNC_ONLY_TYPES || '').split(',').map(s => Number(s.trim())).filter(Boolean);
const SYNC_LIBS = SYNC_ONLY.length ? LIBRARIES.filter(l => SYNC_ONLY.includes(l.type)) : LIBRARIES;

/* ---------------- local DB (node:sqlite, zero deps) ---------------- */
let db = null;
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
    /* 首页/Rex 的 Items 请求通常没有 ParentId，只按 vod_time 排序。
       没有这个索引时 SQLite 会扫描整张 items（含 json）再临时排序，
       十万级条目在 EBS 上会把磁盘读满，请求 backlog 后表现为“连不上”。 */
    CREATE INDEX IF NOT EXISTS idx_items_time ON items(vod_time DESC, vod_id DESC);
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS detail_cache(vod_id INTEGER PRIMARY KEY, json TEXT, fetched_at INTEGER);
    CREATE TABLE IF NOT EXISTS userdata(item_id TEXT PRIMARY KEY, json TEXT);
    CREATE TABLE IF NOT EXISTS users(
      id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL,
      salt TEXT NOT NULL, pass_hash TEXT NOT NULL, created_at INTEGER);`);
  // migrate legacy userdata (item_id PK) to per-user rows
  const udCols = db.prepare("PRAGMA table_info(userdata)").all().map(c => c.name);
  if (!udCols.includes('user_id')) {
    db.exec(`CREATE TABLE userdata_v2(user_id TEXT, item_id TEXT, json TEXT, PRIMARY KEY(user_id,item_id));
      INSERT OR IGNORE INTO userdata_v2 SELECT 'legacy', item_id, json FROM userdata;
      DROP TABLE userdata; ALTER TABLE userdata_v2 RENAME TO userdata;`);
  }
} catch (e) {
  console.error('[db] node:sqlite unavailable (' + e.message + '), running live-only mode; use Node >=22.5 for incremental sync');
  db = null;
}
const metaGet = k => { if (!db) return null; const r = db.prepare('SELECT value FROM meta WHERE key=?').get(k); return r ? r.value : null; };
const metaSet = (k, v) => { if (db) db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v)); };
const libComplete = type => !!db && metaGet('full_done_' + type) === '1';
/* COUNT(*) on 12 万条 items 仍会扫一遍索引；首页会并发打很多
   Items 请求，逐个 count 会把本来已经变小的 I/O 又叠起来。
   查询计数按 SQL+参数缓存，同步写入新数据后统一失效。 */
const countCache = new Map();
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
  if (db) return db.prepare('SELECT id, username, salt, pass_hash, created_at FROM users ORDER BY created_at').all();
  return [...memUsers.values()];
}
function findUser(username) {
  if (db) return db.prepare('SELECT id, username, salt, pass_hash, created_at FROM users WHERE username=?').get(String(username)) || null;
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
  if (db) { db.prepare('DELETE FROM users WHERE id=?').run(id); db.prepare('DELETE FROM userdata WHERE user_id=?').run(id); }
  for (const [name, u] of memUsers) if (u.id === id) memUsers.delete(name);
  for (const k of [...userData.keys()]) if (k.startsWith(id + '|')) userData.delete(k);
}
function resetUserPassword(id, password) {
  if (!password) throw Object.assign(new Error('密码不能为空'), { status: 400 });
  const salt = crypto.randomBytes(16).toString('hex');
  const passHash = hashPassword(password, salt);
  if (db) db.prepare('UPDATE users SET salt=?, pass_hash=? WHERE id=?').run(salt, passHash, id);
  for (const u of memUsers.values()) if (u.id === id) { u.salt = salt; u.pass_hash = passHash; }
}
function verifyUser(username, password) {
  const u = findUser(username);
  if (!u) return null;
  const got = Buffer.from(hashPassword(password, u.salt), 'hex');
  const want = Buffer.from(u.pass_hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want) ? u : null;
}
const tokenFor = u => crypto.createHmac('sha256', SECRET).update(u.id + ':' + u.username + ':' + u.pass_hash).digest('hex');
function userByToken(token) {
  if (!token) return null;
  for (const u of listUsers()) if (tokenFor(u) === token) return u;
  return null;
}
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
function rowToVod(row) { const v = JSON.parse(row.json); v._first_seen_at = row.first_seen_at; return v; }
function localVod(id) {
  if (!db) return null;
  const row = db.prepare('SELECT json, first_seen_at FROM items WHERE vod_id=?').get(Number(id));
  return row ? rowToVod(row) : null;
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
        headers: { 'User-Agent': UA, Referer: 'https://changzhang.tv/' },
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
  const m = /^https:\/\/((?:[A-Za-z0-9-]+\.)*czzyplay\.com)\/(?:share|play)\/([1-9]\d*)\/([A-Za-z0-9_-]{1,64})(?:\/index\.m3u8)?\/?(?:[?#].*)?$/.exec(String(url || ''));
  return m ? 'https://' + m[1] + '/play/' + m[2] + '/' + m[3] + '/index.m3u8' : String(url || '');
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
function isMovie(vod) {
  return Number(vod.type_id_1 || Math.floor(Number(vod.type_id || 0) / 100)) === 1;
}
function epCount(vod) {
  if (vod.vod_play_url) return episodesOf(vod).length;
  return Number(vod.vod_serial) || Number(vod.vod_total) || undefined;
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
function upsertPage(list, firstSeenMode) {
  // firstSeenMode: 'source' (full sync: first_seen = vod_time_add) | 'now' (incremental new items)
  const stats = { added: 0, updated: 0, unchanged: 0 };
  const sel = db.prepare('SELECT vod_time FROM items WHERE vod_id=?');
  const ins = db.prepare(`INSERT INTO items(vod_id,type_id,type_id_1,name,sub,year,vod_time,vod_time_add,first_seen_at,json)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const upd = db.prepare(`UPDATE items SET type_id=?,type_id_1=?,name=?,sub=?,year=?,vod_time=?,vod_time_add=?,json=? WHERE vod_id=?`);
  const delDetail = db.prepare('DELETE FROM detail_cache WHERE vod_id=?');
  db.exec('BEGIN');
  try {
    for (const v of list) {
      const id = Number(v.vod_id); if (!id) continue;
      const parent = Number(v.type_id_1 || Math.floor(Number(v.type_id || 0) / 100));
      const year = Number(String(v.vod_year || '').slice(0, 4)) || null;
      const json = JSON.stringify(trimVod(v));
      const old = sel.get(id);
      if (!old) {
        const firstSeen = firstSeenMode === 'source' && Number(v.vod_time_add) > 0
          ? Number(v.vod_time_add) * 1000 : Date.now();
        ins.run(id, Number(v.type_id) || null, parent, clean(v.vod_name), clean(v.vod_sub), year,
          String(v.vod_time || ''), Number(v.vod_time_add) || null, firstSeen, json);
        stats.added++;
      } else if (old.vod_time !== String(v.vod_time || '')) {
        upd.run(Number(v.type_id) || null, parent, clean(v.vod_name), clean(v.vod_sub), year,
          String(v.vod_time || ''), Number(v.vod_time_add) || null, json, id);
        delDetail.run(id); // play data may have changed; refetch on demand
        stats.updated++;
      } else stats.unchanged++;
    }
    db.exec('COMMIT');
    countCache.clear();
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return stats;
}
const addStats = (a, b) => { a.added += b.added; a.updated += b.updated; a.unchanged += b.unchanged; a.pages = (a.pages || 0) + (b.pages || 0); return a; };

async function syncLibFull(lib) {
  const stats = { added: 0, updated: 0, unchanged: 0, pages: 0 };
  let page = Math.max(1, Number(metaGet('full_next_page_' + lib.type) || 1));
  let pagecount = Number(metaGet('full_pagecount_' + lib.type) || 0) || Infinity;
  const t0 = Date.now();
  console.log(`[sync] full ${lib.name} (t=${lib.type}) from page ${page}${pagecount !== Infinity ? '/' + pagecount : ''}`);
  while (page <= pagecount) {
    const batch = [];
    for (let i = 0; i < SYNC_CONCURRENCY && page + i <= pagecount; i++) batch.push(page + i);
    const datas = await Promise.all(batch.map(pg => czzy({ ac: 'videolist', t: lib.type, pg }, 0)));
    for (const data of datas) {
      pagecount = Number(data.pagecount || pagecount);
      addStats(stats, upsertPage(data.list, 'source'));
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
  metaSet('full_done_' + lib.type, '1');
  metaSet('full_next_page_' + lib.type, 1);
  const wm = db.prepare('SELECT MAX(vod_time) w FROM items WHERE type_id_1=?').get(lib.type).w;
  if (wm) metaSet('watermark_' + lib.type, wm);
  console.log(`[sync] full ${lib.name} done: pages=${stats.pages} added=${stats.added} updated=${stats.updated} total=${libCount(lib.type)} ${Math.round((Date.now() - t0) / 1000)}s`);
  return stats;
}
async function syncLibIncremental(lib) {
  const stats = { added: 0, updated: 0, unchanged: 0, pages: 0 };
  const watermark = metaGet('watermark_' + lib.type) || '';
  // stop once a page's oldest item is at/before watermark-overlap:
  // everything beyond was already synced; overlap re-checks recent
  // updates whose vod_time ties/skews around the watermark.
  const cutoffMs = watermark ? Date.parse(watermark.replace(' ', 'T')) - SYNC_OVERLAP_MIN * 60000 : 0;
  let newWatermark = watermark;
  for (let pg = 1; pg <= SYNC_MAX_PAGES; pg++) {
    const data = await czzy({ ac: 'videolist', t: lib.type, pg }, 0);
    if (!data.list.length) break;
    addStats(stats, upsertPage(data.list, 'now'));
    stats.pages++;
    for (const v of data.list) if (String(v.vod_time || '') > newWatermark) newWatermark = String(v.vod_time);
    const oldest = data.list[data.list.length - 1].vod_time;
    if (cutoffMs && Date.parse(String(oldest).replace(' ', 'T')) <= cutoffMs) break;
    if (pg >= Number(data.pagecount || 1)) break;
    if (pg === SYNC_MAX_PAGES) console.log(`[sync] incremental ${lib.name} hit SYNC_MAX_PAGES=${SYNC_MAX_PAGES}, remainder next round`);
  }
  if (newWatermark) metaSet('watermark_' + lib.type, newWatermark);
  console.log(`[sync] incremental ${lib.name}: pages=${stats.pages} added=${stats.added} updated=${stats.updated} watermark=${newWatermark}`);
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
    console.error('[sync] failed:', e.message, '(checkpoints kept; will resume next round)');
    total.error = e.message; syncState.lastStats = total;
  } finally { syncState.running = false; }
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
function queryLocal({ libType, genreType, search, year, types, start, limit }) {
  const where = [], args = [];
  if (libType) { where.push('type_id_1=?'); args.push(libType); }
  if (genreType) { where.push('type_id=?'); args.push(genreType); }
  if (search) { where.push('(name LIKE ? ESCAPE \'\\\' OR sub LIKE ? ESCAPE \'\\\')');
    const like = '%' + search.replace(/[%_\\]/g, '\\$&') + '%'; args.push(like, like); }
  if (year) { where.push('year=?'); args.push(Number(year)); }
  if (types && types.length === 1 && types[0] === 'Movie') where.push('type_id_1=1');
  if (types && types.length === 1 && types[0] === 'Series') where.push('type_id_1<>1');
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = localCount(clause, args);
  const rows = db.prepare(`SELECT json, first_seen_at FROM items ${clause}
    ORDER BY vod_time DESC, vod_id DESC LIMIT ? OFFSET ?`).all(...args, limit, start);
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
function ud(id, uid) {
  const d = userData.get((uid || 'legacy') + '|' + id) || {};
  return { PlaybackPositionTicks: d.PlaybackPositionTicks || 0, PlayCount: d.PlayCount || 0,
    IsFavorite: !!d.IsFavorite, Played: !!d.Played, LastPlayedDate: d.LastPlayedDate || null };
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
    ProviderIds: vod.vod_douban_id ? { Douban: String(vod.vod_douban_id) } : {},
    IsFolder: false, LocationType: 'FileSystem',
  };
}
function vodItem(vod, uid) {
  const movie = isMovie(vod);
  const parentType = Number(vod.type_id_1 || Math.floor(Number(vod.type_id || 0) / 100));
  const id = 'czzy-vod-' + vod.vod_id;
  const count = movie ? undefined : epCount(vod);
  return {
    ...baseItem(vod), Id: id, Type: movie ? 'Movie' : 'Series', MediaType: 'Video',
    IsFolder: !movie, ParentId: 'czzy-lib-' + parentType,
    ChildCount: count, RecursiveItemCount: count,
    Status: movie ? undefined : (Number(vod.vod_isend) ? 'Ended' : 'Continuing'),
    UserData: ud(id, uid),
  };
}
function seasonItem(vod, uid) {
  const id = 'czzy-season-' + vod.vod_id;
  return { ...baseItem(vod), Id: id, Name: '第 1 季', Type: 'Season', MediaType: 'Video', IsFolder: true,
    IndexNumber: 1, ParentId: 'czzy-vod-' + vod.vod_id, SeriesId: 'czzy-vod-' + vod.vod_id,
    SeriesName: clean(vod.vod_name), ChildCount: epCount(vod), UserData: ud(id, uid) };
}
function episodeItem(vod, ep, uid) {
  const id = 'czzy-ep-' + vod.vod_id + '-' + ep.index;
  const sources = mediaSources(id, ep);
  return { ...baseItem(vod), Id: id, Name: ep.label, Type: 'Episode', MediaType: 'Video',
    IndexNumber: ep.number, ParentIndexNumber: 1,
    ParentId: 'czzy-season-' + vod.vod_id, SeasonId: 'czzy-season-' + vod.vod_id, SeasonName: '第 1 季',
    SeriesId: 'czzy-vod-' + vod.vod_id, SeriesName: clean(vod.vod_name),
    SeriesPrimaryImageTag: imageTags(vod).Primary, UserData: ud(id, uid),
    /* Rex 在剧集详情页直接看 MediaSources 判断“有没有资源”，
       不像 SenPlayer 会再调 PlaybackInfo；这里提前带上播放源。 */
    Container: 'm3u8', Path: sources[0] ? sources[0].Path : undefined,
    MediaSources: sources, MediaStreams: sources[0] ? sources[0].MediaStreams : undefined };
}
function libraryItem(lib, uid) {
  return { Name: lib.name, ServerId: SERVER_ID, Id: 'czzy-lib-' + lib.type, Type: 'CollectionFolder',
    CollectionType: lib.collection, IsFolder: true, ImageTags: {}, BackdropImageTags: [],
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
  Policy: { IsAdministrator: true, IsHidden: false, IsDisabled: false, BlockedTags: [], EnableUserPreferenceAccess: true,
    AccessSchedules: [], BlockUnratedItems: [], EnableRemoteControlOfOtherUsers: false, EnableSharedDeviceControl: false,
    EnableRemoteAccess: true, EnableLiveTvManagement: false, EnableLiveTvAccess: false, EnableMediaPlayback: true,
    EnableAudioPlaybackTranscoding: true, EnableVideoPlaybackTranscoding: true, EnablePlaybackRemuxing: true,
    EnableContentDeletion: false, EnableContentDownloading: true, EnableSyncTranscoding: true,
    EnableMediaConversion: true, EnabledDevices: [], EnableAllDevices: true, EnabledChannels: [],
    EnableAllChannels: true, EnabledFolders: [], EnableAllFolders: true, InvalidLoginAttemptCount: 0,
    LoginAttemptsBeforeLockout: -1, MaxActiveSessions: 0, EnablePublicSharing: true, BlockedMediaFolders: [],
    BlockedChannels: [], RemoteClientBitrateLimit: 0, AuthenticationProviderId: '', PasswordResetProviderId: '',
    SyncPlayAccess: 'CreateAndJoinGroups' } });
const systemInfo = () => ({ LocalAddress: '', ServerName: SERVER_NAME, Version: '4.8.11.0',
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
    return { vod, ep, item: episodeItem(vod, ep, uid) };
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
function mediaSources(itemId, ep) {
  return ep.sources.map((s, i) => ({
    Id: itemId + '-src-' + i, Name: s.name, ItemId: itemId,
    Protocol: 'Http', Type: 'Default', Container: 'm3u8', IsRemote: true,
    Path: s.url, DirectStreamUrl: s.url, AddApiKeyToDirectStreamUrl: false,
    SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
    IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false,
    RequiresLooping: false, SupportsProbing: false, VideoType: 'VideoFile',
    MediaStreams: [
      { Index: 0, Type: 'Video', Codec: 'h264', IsDefault: true, IsExternal: false },
      { Index: 1, Type: 'Audio', Codec: 'aac', IsDefault: true, IsExternal: false },
    ],
    DefaultAudioStreamIndex: 1, Formats: [],
  }));
}

async function handleItems(url, uid) {
  const q = url.searchParams;
  const start = Math.max(0, Number(q.get('StartIndex') || 0));
  const limit = Math.min(500, Math.max(1, Number(q.get('Limit') || 100)));
  const parentId = q.get('ParentId') || '';
  const types = (q.get('IncludeItemTypes') || '').split(',').filter(Boolean);
  const search = q.get('SearchTerm') || '';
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
    const eps = episodesOf(vod).map(ep => episodeItem(vod, ep, uid));
    return queryResult(eps.slice(start, start + limit), eps.length, start);
  }
  if ((m = /^czzy-vod-(\d+)$/.exec(parentId))) {
    const vod = await vodById(m[1]);
    if (isMovie(vod)) return queryResult([], 0, start);
    return queryResult([seasonItem(vod, uid)], 1, start);
  }
  const libMatch = /^czzy-lib-(\d+)$/.exec(parentId);
  const genreMatch = genreIds.length ? /^czzy-genre-(\d+)$/.exec(genreIds[0]) : null;
  if (!search && !genreMatch && !libMatch &&
      (types.includes('CollectionFolder') || q.get('Recursive') === 'false' && !parentId)) {
    return queryResult(LIBRARIES.map(l => libraryItem(l, uid)), LIBRARIES.length, start);
  }
  /* local DB whenever it holds rows for the scope (even mid-sync);
     live czzy fallback only for scopes with nothing synced yet */
  const libType = libMatch ? Number(libMatch[1]) : null;
  const genreType = genreMatch ? Number(genreMatch[1]) : null;
  const localReady = localReadyFor({ libType, genreType });
  if (localReady) {
    const { list, total } = queryLocal({ libType, genreType, search, year, types, start, limit });
    return queryResult(list.map(v => vodItem(v, uid)), total, start);
  }
  let fields;
  if (search) fields = { ac: 'videolist', wd: search };
  else if (genreType) fields = { ac: 'videolist', t: genreType };
  else if (libType) fields = { ac: 'videolist', t: libType };
  else fields = { ac: 'videolist' };
  if (year) fields.year = year;
  const { list, total } = await windowOf(fields, start, limit);
  let items = list.map(v => vodItem(v, uid));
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
  if ((m = /^czzy-season-(\d+)$/.exec(id))) return seasonItem(await vodById(m[1]), uid);
  if ((m = /^czzy-ep-(\d+)-(\d+)$/.exec(id))) {
    const vod = await vodDetailById(m[1]);
    const ep = episodesOf(vod)[Number(m[2])];
    if (!ep) throw Object.assign(new Error('not found'), { status: 404 });
    return episodeItem(vod, ep, uid);
  }
  if ((m = /^czzy-vod-(\d+)$/.exec(id))) return vodItem(await vodById(m[1]), uid);
  throw Object.assign(new Error('not found'), { status: 404 });
}


/* ---------------- admin panel (ip:port/ or /panel) ---------------- */
const PANEL_HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>FAKEMBY 面板</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;max-width:760px;margin:0 auto;padding:20px}
h1{font-size:22px}h2{font-size:17px;margin-top:28px}.card{background:#1c1c1e;border:1px solid #333;border-radius:10px;padding:16px;margin:12px 0}
input{background:#000;border:1px solid #444;color:#eee;border-radius:6px;padding:9px;margin:4px 4px 4px 0}
button{background:#52b54b;border:0;color:#fff;border-radius:6px;padding:9px 16px;cursor:pointer}
button.del{background:#c0392b}button.ghost{background:#333}table{width:100%;border-collapse:collapse}
td,th{border-bottom:1px solid #333;padding:7px;text-align:left}.err{color:#e74c3c}.muted{color:#999;font-size:13px}</style></head>
<body><h1>FAKEMBY 管理面板</h1><div id="app">加载中…</div>
<script>
const app=document.getElementById('app');
async function api(path,opts){const r=await fetch(path,{headers:{'Content-Type':'application/json'},...opts});
  const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.ErrorMessage||('HTTP '+r.status));return d;}
function loginView(msg){app.innerHTML='<div class="card"><p>输入面板管理密码（部署时设置的，不是 Emby 账号密码）</p>'+
 '<input id="pw" type="password" placeholder="面板管理密码" onkeydown="if(event.key===\\'Enter\\')doLogin()">'+
 '<button onclick="doLogin()">登录</button><p class="err">'+(msg||'')+'</p></div>';}
async function doLogin(){try{await api('/panel/api/login',{method:'POST',body:JSON.stringify({password:document.getElementById('pw').value})});main();}
 catch(e){loginView(e.message);}}
async function main(){let st;try{st=await api('/panel/api/status');}catch(e){return loginView();}
 const libs=Object.entries(st.sync.libraries).map(([n,l])=>'<tr><td>'+n+'</td><td>'+l.count+'</td><td>'+
  (l.fullSyncDone?'已全量':'同步中 '+l.nextPage+'/'+(l.pagecount||'?'))+'</td><td>'+(l.watermark||'-')+'</td></tr>').join('');
 const users=st.users.map(u=>'<tr><td>'+u.username+'</td><td class="muted">'+new Date(u.created_at).toLocaleString()+'</td>'+
  '<td><button class="ghost" onclick="resetPw(\\''+u.id+'\\')">改密码</button> '+
  '<button class="del" onclick="delUser(\\''+u.id+'\\',\\''+u.username+'\\')">删除</button></td></tr>').join('')||
  '<tr><td colspan="3" class="muted">还没有 Emby 账号，先在下面创建一个，播放器才能登录</td></tr>';
 app.innerHTML='<div class="card"><b>同步状态</b><p class="muted">本地库 '+st.sync.totalItems+' 条 · 上次同步 '+
  (st.sync.lastSyncAt||'未完成')+' · 每 '+st.sync.intervalMin+' 分钟增量'+(st.sync.running?' · 同步进行中':'')+'</p>'+
  '<table><tr><th>媒体库</th><th>条数</th><th>状态</th><th>水位线</th></tr>'+libs+'</table>'+
  '<p><button class="ghost" onclick="runSync()">立即同步</button></p></div>'+
  '<h2>Emby 账号（播放器登录用，可多个）</h2><div class="card"><table><tr><th>用户名</th><th>创建</th><th>操作</th></tr>'+users+'</table></div>'+
  '<div class="card"><b>新建账号</b><br><input id="nu" placeholder="用户名"><input id="np" type="text" placeholder="密码">'+
  '<button onclick="addUser()">创建</button><p class="err" id="uerr"></p>'+
  '<p class="muted">播放器添加服务器：http://本机IP:'+st.port+'，用这里创建的账号密码登录。</p></div>'+
  '<p><button class="ghost" onclick="logout()">退出面板</button></p>';}
async function addUser(){try{await api('/panel/api/users',{method:'POST',body:JSON.stringify(
 {username:document.getElementById('nu').value,password:document.getElementById('np').value})});main();}
 catch(e){document.getElementById('uerr').textContent=e.message;}}
async function delUser(id,name){if(!confirm('删除账号 '+name+'？'))return;
 await api('/panel/api/users/'+id,{method:'DELETE'});main();}
async function resetPw(id){const pw=prompt('输入新密码');if(!pw)return;
 await api('/panel/api/users/'+id+'/password',{method:'POST',body:JSON.stringify({password:pw})});alert('已修改，该账号需重新登录播放器');}
async function runSync(){await api('/panel/api/sync',{method:'POST'});setTimeout(main,1500);}
async function logout(){await api('/panel/api/logout',{method:'POST'});loginView();}
main();
</script></body></html>`;
async function handlePanel(req, res, path, method) {
  if (path === '/' || path === '/panel' || path === '/web' || path.startsWith('/web/'))
    return send(res, 200, PANEL_HTML, 'text/html; charset=utf-8');
  if (path === '/panel/api/login' && method === 'POST') {
    if (!PANEL_PASSWORD) return send(res, 503, { ErrorMessage: '未设置 PANEL_PASSWORD，面板已禁用' });
    const body = await readBody(req);
    const got = Buffer.from(String(body.password || ''));
    const want = Buffer.from(PANEL_PASSWORD);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want))
      return send(res, 401, { ErrorMessage: '面板管理密码错误' });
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
  if (path === '/panel/api/status')
    return send(res, 200, { port: PORT, serverName: SERVER_NAME, sync: syncStatus(),
      users: listUsers().map(u => ({ id: u.id, username: u.username, created_at: u.created_at })) });
  if (path === '/panel/api/users' && method === 'POST') {
    const body = await readBody(req);
    const u = createUser(body.username, body.password);
    return send(res, 201, { id: u.id, username: u.username });
  }
  let m;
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
      Version: '4.8.11.0', ProductName: 'Emby Server', OperatingSystem: 'Linux', Id: SERVER_ID });
    if (path === '/Users/Public') return send(res, 200, listUsers().map(userObj));
    if (path === '/Users/AuthenticateByName' && method === 'POST') {
      const body = await readBody(req);
      const loginUser = verifyUser(String(body.Username || ''), String(body.Pw != null ? body.Pw : body.Password || ''));
      if (loginUser) {
        return send(res, 200, { User: userObj(loginUser), SessionInfo: { Id: crypto.randomUUID(), UserId: loginUser.id,
          UserName: loginUser.username, Client: 'FakeEmby', DeviceName: 'FakeEmby', DeviceId: 'fake-emby',
          ApplicationVersion: '1.0.0', IsActive: true, SupportsMediaControl: false, SupportsRemoteControl: false,
          NowPlayingItem: null, PlayState: { CanSeek: false, IsPaused: false, IsMuted: false, RepeatMode: 'RepeatNone' },
          AdditionalUsers: [], ServerId: SERVER_ID },
          AccessToken: tokenFor(loginUser), ServerId: SERVER_ID });
      }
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
        return send(res, 200, latestLocal(libType, limit).map(v => vodItem(v, uid))); // true新入库序
      const { list } = await windowOf(lib ? { ac: 'videolist', t: lib[1] } : { ac: 'videolist' }, 0, limit);
      return send(res, 200, list.map(v => vodItem(v, uid)));
    }
    if (/^\/Users\/[^/]+\/Items\/Resume$/.test(path) || path === '/Shows/NextUp' || /^\/Users\/[^/]+\/Suggestions$/.test(path))
      return send(res, 200, queryResult([], 0, 0));
    if (/^\/Users\/[^/]+\/Items$/.test(path) || path === '/Items')
      return send(res, 200, await handleItems(url, uid));
    if ((m = /^\/Users\/[^/]+\/Items\/([^/]+)$/.exec(path)) || (m = /^\/Items\/([^/]+)$/.exec(path)))
      return send(res, 200, await itemById(m[1], uid));
    if ((m = /^\/Shows\/([^/]+)\/Seasons$/.exec(path))) {
      const vodId = /^czzy-vod-(\d+)$/.exec(m[1]);
      if (!vodId) return send(res, 200, queryResult([], 0, 0));
      return send(res, 200, queryResult([seasonItem(await vodById(vodId[1]), uid)], 1, 0));
    }
    if ((m = /^\/Shows\/([^/]+)\/Episodes$/.exec(path))) {
      const vodId = /^czzy-vod-(\d+)$/.exec(m[1]);
      if (!vodId) return send(res, 200, queryResult([], 0, 0));
      const vod = await vodDetailById(vodId[1]);
      const eps = episodesOf(vod).map(ep => episodeItem(vod, ep, uid));
      const start = Number(url.searchParams.get('StartIndex') || 0);
      const limit = Number(url.searchParams.get('Limit') || eps.length);
      return send(res, 200, queryResult(eps.slice(start, start + limit), eps.length, start));
    }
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
      const { list, total } = localReadyFor({})
        ? queryLocal({ search: term, start: 0, limit: 20 })
        : await windowOf({ ac: 'videolist', wd: term }, 0, 20);
      return send(res, 200, { SearchHints: list.map(v => { const it = vodItem(v, uid);
        return { ItemId: it.Id, Id: it.Id, Name: it.Name, Type: it.Type, MediaType: 'Video',
          ProductionYear: it.ProductionYear, PrimaryImageTag: it.ImageTags.Primary }; }), TotalRecordCount: total });
    }
    if ((m = /^\/Items\/([^/]+)\/Similar$/.exec(path))) return send(res, 200, queryResult([], 0, 0));
    if ((m = /^\/Items\/([^/]+)\/Images(?:\/([^/]+))?(?:\/\d+)?$/.exec(path))) {
      const vodId = /^czzy-(?:vod|season|ep)-(\d+)/.exec(m[1]);
      if (!vodId) return send(res, 404, null);
      const vod = await vodById(vodId[1]); // local metadata carries the poster URL
      const img = (m[2] === 'Backdrop' && vod.vod_pic_slide) ? vod.vod_pic_slide : vod.vod_pic;
      if (!img) return send(res, 404, null);
      const upstream = await fetch(img.startsWith('//') ? 'https:' + img : img,
        { headers: { 'User-Agent': UA, Referer: 'https://changzhang.tv/' }, signal: AbortSignal.timeout(15000) });
      if (!upstream.ok) return send(res, 404, null);
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(200, { 'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
        'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400' });
      return res.end(buf);
    }
    if ((m = /^\/Items\/([^/]+)\/PlaybackInfo$/.exec(path))) {
      if (method === 'POST') await readBody(req);
      const { ep } = await resolvePlayable(m[1], true, uid); // play URLs always fetched live
      return send(res, 200, { MediaSources: mediaSources(m[1], ep),
        PlaySessionId: crypto.randomUUID().replace(/-/g, '') });
    }
    if ((m = /^\/Videos\/([^/]+)\/(stream|master\.m3u8|original\.m3u8)$/.exec(path))) {
      const { ep } = await resolvePlayable(m[1], false, uid);
      const srcIdx = Number((/-src-(\d+)$/.exec(url.searchParams.get('MediaSourceId') || '') || [])[1] || 0);
      const target = (ep.sources[srcIdx] || ep.sources[0]).url;
      res.writeHead(302, { Location: target });
      return res.end();
    }
    if (path.startsWith('/Sessions/Playing')) { await readBody(req); return send(res, 204, null); }
    if ((m = /^\/Users\/[^/]+\/(FavoriteItems|PlayedItems)\/([^/]+)$/.exec(path))) {
      const d = userData.get(uid + '|' + m[2]) || {};
      if (m[1] === 'FavoriteItems') d.IsFavorite = method !== 'DELETE';
      else { d.Played = method !== 'DELETE'; d.LastPlayedDate = new Date().toISOString(); }
      userData.set(uid + '|' + m[2], d); saveUserData(uid, m[2]);
      return send(res, 200, ud(m[2], uid));
    }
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
  console.log(`FAKEMBY listening on ${HOST}:${PORT} panel=${PANEL_PASSWORD ? 'on' : 'OFF (set PANEL_PASSWORD)'} users=${listUsers().length} db=${db ? DATA_DIR : 'off (live-only)'}`);
  if (db) {
    setTimeout(() => runSync('startup'), 1000);
    syncState.timer = setInterval(() => runSync('interval'), SYNC_INTERVAL_MIN * 60000);
    syncState.timer.unref();
  }
});
