#!/usr/bin/env node
'use strict';
/* FAKEMBY online updater (zero-dependency, Node >=22.5).
   A detached helper performs download -> validate -> backup -> replace ->
   restart -> health check and rolls back automatically on failure. State is
   persisted in DATA_DIR/update-state.json so closing the panel or locking the
   phone does not stop the update and reopening the panel shows real progress. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const REPO = process.env.FAKEMBY_UPDATE_REPO || 'MakkaPakka518/FAKEMBY';
const BRANCH = process.env.FAKEMBY_UPDATE_BRANCH || 'main';
const GITHUB_BASE = (process.env.FAKEMBY_UPDATE_GITHUB_BASE || 'https://github.com').replace(/\/$/, '');
const RAW_BASE = (process.env.FAKEMBY_UPDATE_RAW_BASE || 'https://raw.githubusercontent.com').replace(/\/$/, '');
const SERVICE = process.env.FAKEMBY_SERVICE || 'fakemby';
const UPDATE_FILES = ['server.js', 'updater.js', 'package.json', 'VERSION'];
const FILE_LIMITS = { 'server.js': 8 * 1024 * 1024, 'updater.js': 2 * 1024 * 1024, 'package.json': 256 * 1024, 'VERSION': 4096 };
const STATE_FILE = 'update-state.json';
const BACKUP_KEEP = 3;
const HEALTH_WAIT_SEC = Math.max(3, Number(process.env.FAKEMBY_UPDATE_HEALTH_TIMEOUT || 75));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const statePath = dataDir => path.join(dataDir, STATE_FILE);

function readState(dataDir) {
  try { return JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8')) || {}; }
  catch { return {}; }
}
function writeStateAtomic(dataDir, state) {
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = path.join(dataDir, `.update-state-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, statePath(dataDir));
}
function appendLog(state, msg) {
  state.log = Array.isArray(state.log) ? state.log : [];
  state.log.push(new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '  ' + String(msg));
  if (state.log.length > 100) state.log = state.log.slice(-100);
}
function setState(dataDir, state, patch, logMsg) {
  Object.assign(state, patch || {});
  if (logMsg) { appendLog(state, logMsg); console.log('[update] ' + logMsg); }
  writeStateAtomic(dataDir, state);
}
function pidAlive(pid) {
  pid = Number(pid || 0);
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function readProcCmdline(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim(); }
  catch { return ''; }
}
function readVersionFile(baseDir) {
  try { return fs.readFileSync(path.join(baseDir, 'VERSION'), 'utf8').trim(); }
  catch { return ''; }
}
function compareVersions(a, b) {
  const parse = v => String(v || '').trim().replace(/^v/i, '').split(/[^0-9]+/).map(x => Number(x) || 0);
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length, 3); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1;
  }
  return 0;
}
function validVersion(v) { return /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(String(v || '').trim()); }

async function fetchLimited(url, limit, timeoutMs = 20000) {
  const res = await fetch(url, { headers: { 'User-Agent': 'fakemby-updater' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url.replace(/^https?:\/\/[^/]+/, '')})`);
  const reader = res.body.getReader();
  const chunks = []; let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) { try { await reader.cancel(); } catch {} throw new Error('下载内容超过大小限制'); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
async function resolveBranchCommit() {
  const url = `${GITHUB_BASE}/${REPO}.git/info/refs?service=git-upload-pack`;
  const res = await fetch(url, { headers: { 'User-Agent': 'fakemby-updater' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`读取仓库分支失败 HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  const target = Buffer.from('refs/heads/' + BRANCH);
  let off = 0;
  while (off + 4 <= data.length) {
    const hex = data.subarray(off, off + 4).toString('ascii');
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
    const size = parseInt(hex, 16);
    if (size === 0) { off += 4; continue; }
    if (size < 4 || off + size > data.length) break;
    const payload = data.subarray(off + 4, off + size);
    const nul = payload.indexOf(0);
    const line = (nul >= 0 ? payload.subarray(0, nul) : payload).toString('utf8').replace(/\n$/, '');
    const sp = line.indexOf(' ');
    if (sp > 0) {
      const sha = line.slice(0, sp), ref = line.slice(sp + 1);
      if (ref === target.toString('utf8') && /^[0-9a-f]{40}$/.test(sha)) return sha;
    }
    off += size;
  }
  throw new Error('无法读取 main 分支最新提交');
}
async function resolveLatest() {
  const commit = await resolveBranchCommit();
  const raw = await fetchLimited(`${RAW_BASE}/${REPO}/${commit}/VERSION`, 4096, 15000);
  const version = raw.toString('utf8').trim();
  if (!validVersion(version)) throw new Error('仓库 VERSION 格式无效');
  return { commit, version };
}
async function fetchChangelog(commit) {
  try {
    const raw = await fetchLimited(`${RAW_BASE}/${REPO}/${commit}/CHANGELOG.md`, 256 * 1024, 12000);
    return raw.toString('utf8').slice(0, 16000);
  } catch { return ''; }
}

function defaultState(currentVersion) {
  return {
    running: false, ok: null, phase: 'idle', percent: 0, message: '',
    current: currentVersion || '', latest: '', latestCommit: '', available: false,
    checkedAt: 0, checkError: '', startedAt: 0, finishedAt: 0, error: '', rolledBack: false,
    targetVersion: '', mode: '', helperPid: 0, transaction: '', log: [], changelog: '',
  };
}
function clearStaleResultState(st, currentVersion) {
  if (st.running || (st.ok !== true && st.ok !== false)) return false;
  const targetMismatch = !!st.targetVersion && compareVersions(st.targetVersion, currentVersion) !== 0;
  const olderLatest = st.ok === true && !!st.latest && compareVersions(st.latest, currentVersion) < 0;
  if (!targetMismatch && !olderLatest) return false;
  Object.assign(st, defaultState(currentVersion));
  return true;
}
function publicSnapshot(dataDir, currentVersion) {
  const st = Object.assign(defaultState(currentVersion), readState(dataDir));
  const staleCleared = clearStaleResultState(st, currentVersion);
  st.current = currentVersion;
  st.available = st.latest ? compareVersions(st.latest, currentVersion) > 0 : false;
  if (st.running && st.helperPid && !pidAlive(st.helperPid) && !['restart', 'health', 'starting'].includes(st.phase)) {
    const age = Date.now() - Number(st.startedAt || 0);
    if (age > 8000) {
      st.running = false; st.ok = false; st.phase = 'error'; st.error = '更新进程意外退出，请查看日志后重试';
      st.message = st.error; st.log = [...(st.log || []), nowIso() + '  ' + st.error];
      writeStateAtomic(dataDir, st);
    }
  } else if (staleCleared) {
    writeStateAtomic(dataDir, st);
  }
  return st;
}
async function checkForUpdate({ dataDir, currentVersion }) {
  const st = Object.assign(defaultState(currentVersion), readState(dataDir));
  clearStaleResultState(st, currentVersion);
  st.current = currentVersion;
  try {
    const latest = await resolveLatest();
    st.current = currentVersion; st.latest = latest.version; st.latestCommit = latest.commit;
    st.available = compareVersions(latest.version, currentVersion) > 0;
    st.checkedAt = Date.now(); st.checkError = '';
    st.changelog = await fetchChangelog(latest.commit);
  } catch (e) {
    st.checkError = String(e.message || e);
    st.checkedAt = Date.now();
  }
  writeStateAtomic(dataDir, st);
  return publicSnapshot(dataDir, currentVersion);
}

function fileHash(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function copyAtomic(src, dst, mode) {
  const dir = path.dirname(dst);
  const tmp = path.join(dir, `.${path.basename(dst)}.update-${process.pid}.tmp`);
  fs.copyFileSync(src, tmp);
  const st = (() => { try { return fs.statSync(dst); } catch { return null; } })();
  fs.chmodSync(tmp, mode || (st && st.mode ? st.mode & 0o777 : 0o644));
  fs.renameSync(tmp, dst);
}
function pruneBackups(dataDir) {
  const root = path.join(dataDir, 'update-backups');
  let entries = [];
  try { entries = fs.readdirSync(root).map(name => ({ name, m: fs.statSync(path.join(root, name)).mtimeMs })); } catch { return; }
  entries.sort((a, b) => b.m - a.m);
  for (const e of entries.slice(BACKUP_KEEP)) {
    try { fs.rmSync(path.join(root, e.name), { recursive: true, force: true }); } catch {}
  }
}
function httpHealth(port, expectedVersion, timeoutMs = 2500) {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: Number(port), path: '/System/Info/Public', method: 'GET', timeout: timeoutMs }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { if (body.length < 8192) body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(false);
        try {
          const j = JSON.parse(body);
          if (expectedVersion && j.FakembyVersion && j.FakembyVersion !== expectedVersion) return resolve(false);
          resolve(true);
        } catch { resolve(false); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}
async function waitHealthy(port, expectedVersion, seconds, onTick) {
  const deadline = Date.now() + seconds * 1000;
  let ok = 0, lastNote = Date.now();
  while (Date.now() < deadline) {
    const healthy = await httpHealth(port, expectedVersion);
    ok = healthy ? ok + 1 : 0;
    if (ok >= 3) return true;
    if (onTick && Date.now() - lastNote > 10000) { lastNote = Date.now(); onTick(); }
    await sleep(700);
  }
  return false;
}
async function stopPid(pid, sig = 'SIGTERM', waitMs = 15000) {
  pid = Number(pid || 0);
  if (!pid || pid === process.pid) return true;
  if (!pidAlive(pid)) return true;
  try { process.kill(pid, sig); } catch {}
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(200);
  }
  try { process.kill(pid, 'SIGKILL'); } catch {}
  await sleep(500);
  return !pidAlive(pid);
}
function serviceMainPid() {
  try {
    const r = spawnSync('systemctl', ['show', SERVICE, '--property=MainPID', '--value'], { timeout: 8000, encoding: 'utf8' });
    return Number(String(r.stdout || '').trim()) || 0;
  } catch { return 0; }
}
function serverPidFromData(dataDir, fallback) {
  try {
    const pid = Number(fs.readFileSync(path.join(dataDir, 'server.pid'), 'utf8').trim());
    if (pid && pidAlive(pid) && /server\.js/.test(readProcCmdline(pid))) return pid;
  } catch {}
  return Number(fallback || 0);
}
function loadRun(txdir) {
  return JSON.parse(fs.readFileSync(path.join(txdir, 'run.json'), 'utf8'));
}
function envFile(txdir) {
  try { return JSON.parse(fs.readFileSync(path.join(txdir, 'environment.json'), 'utf8')); } catch { return process.env; }
}

async function restartNew(run, ctx) {
  const { mode, dataDir, baseDir, port, oldPid, targetVersion } = run;
  ctx.restartCount = (ctx.restartCount || 0) + 1;
  if (mode === 'systemd-root') {
    const r = spawnSync('systemctl', ['restart', SERVICE], { timeout: 45000, encoding: 'utf8' });
    if (r.status !== 0) throw new Error('systemctl restart 失败: ' + String(r.stderr || r.stdout || '').trim());
    await sleep(1200);
  } else if (mode === 'systemd-user') {
    const pid = serviceMainPid() || serverPidFromData(dataDir, oldPid);
    await stopPid(pid, 'SIGTERM', 20000);
    await sleep(1500); // systemd Restart=always 拉起新进程
  } else if (mode === 'direct') {
    let pid = ctx.newPid || serverPidFromData(dataDir, oldPid) || oldPid;
    if (pid === process.pid) pid = oldPid;
    await stopPid(pid, 'SIGTERM', 20000);
    if (await httpHealth(port, null)) throw new Error('旧端口仍被占用，拒绝启动重复实例');
    const env = envFile(run.txdir);
    const logPath = path.join(baseDir, 'fakemby.log');
    let out;
    try { out = fs.openSync(logPath, 'a'); } catch { out = 'ignore'; }
    const child = spawn(process.execPath, [path.join(baseDir, 'server.js')], {
      cwd: baseDir, env, detached: true, stdio: ['ignore', out, out],
    });
    child.unref();
    ctx.newPid = child.pid;
    try { if (fs.existsSync(path.join(baseDir, 'fakemby.pid'))) fs.writeFileSync(path.join(baseDir, 'fakemby.pid'), String(child.pid)); } catch {}
    await sleep(500);
  } else if (mode === 'docker') {
    const pid = serverPidFromData(dataDir, oldPid);
    await stopPid(pid, 'SIGTERM', 20000);
    await sleep(1800); // entrypoint 循环重启 node
  } else {
    throw new Error('未知更新部署模式: ' + mode);
  }
  if (mode === 'docker-legacy') return true;
  const healthy = await waitHealthy(port, targetVersion, HEALTH_WAIT_SEC, () => {
    // helper 自己写日志，避免依赖外部回调
    console.log('[update] waiting for health check');
  });
  if (!healthy) throw new Error('重启后健康检查超时');
  return true;
}

async function doRollback(run, state, reason) {
  const { dataDir, baseDir, port, backupDir } = run;
  setState(dataDir, state, { phase: 'rollback', percent: 92, message: '更新失败，正在自动回滚…' }, '失败原因：' + reason);
  try {
    for (const file of UPDATE_FILES) {
      const src = path.join(backupDir, 'files', file);
      if (fs.existsSync(src)) copyAtomic(src, path.join(baseDir, file), fs.statSync(src).mode & 0o777);
    }
    const rollbackRun = { ...run, targetVersion: null };
    await restartNew(rollbackRun, { newPid: 0, txdir: run.txdir });
    setState(dataDir, state, {
      running: false, ok: false, phase: 'rolled_back', percent: 100, rolledBack: true,
      finishedAt: Date.now(), error: reason, message: '更新失败，已自动回滚到 v' + run.oldVersion,
    }, '已回滚到 v' + run.oldVersion);
  } catch (e) {
    setState(dataDir, state, {
      running: false, ok: false, phase: 'error', percent: 100, rolledBack: false,
      finishedAt: Date.now(), error: reason + '；回滚失败：' + e.message,
      message: '更新和自动回滚都失败，请查看日志',
    }, '回滚失败：' + e.message);
  }
}

async function runHelper(txdir) {
  txdir = path.resolve(txdir);
  const run = loadRun(txdir);
  run.txdir = txdir;
  const { dataDir, baseDir, port, mode, force } = run;
  const state = Object.assign(defaultState(run.oldVersion), readState(dataDir));
  state.running = true; state.helperPid = process.pid; state.transaction = run.txid; state.mode = mode;
  writeStateAtomic(dataDir, state);
  fs.writeFileSync(path.join(txdir, 'ready.json'), JSON.stringify({ pid: process.pid, identity: readProcCmdline(process.pid) }));
  const goDeadline = Date.now() + 15000;
  while (!fs.existsSync(path.join(txdir, 'go.json'))) {
    if (fs.existsSync(path.join(txdir, 'cancelled.json')) || Date.now() > goDeadline) return;
    await sleep(100);
  }
  let replaced = false;
  let backupDir = '';
  try {
    const latest = await resolveLatest();
    setState(dataDir, state, { latest: latest.version, latestCommit: latest.commit, checkedAt: Date.now(),
      available: compareVersions(latest.version, run.oldVersion) > 0, targetVersion: latest.version },
      `检查完成：当前 v${run.oldVersion}，远端 v${latest.version}`);
    if (!force && compareVersions(latest.version, run.oldVersion) <= 0) {
      setState(dataDir, state, { running: false, ok: null, phase: 'idle', percent: 0, finishedAt: Date.now(),
        message: '已是最新版本 v' + run.oldVersion }, '已是最新，无需更新');
      return;
    }
    setState(dataDir, state, { phase: 'download', percent: 12, message: '正在下载 v' + latest.version + '…' },
      '下载固定提交 ' + latest.commit.slice(0, 10));
    const staging = path.join(txdir, 'staging');
    fs.mkdirSync(staging, { recursive: true });
    for (const file of UPDATE_FILES) {
      const buf = await fetchLimited(`${RAW_BASE}/${REPO}/${latest.commit}/${file}`, FILE_LIMITS[file] || 2 * 1024 * 1024, 45000);
      fs.writeFileSync(path.join(staging, file), buf);
    }
    setState(dataDir, state, { phase: 'validate', percent: 30, message: '正在校验更新包…' }, '校验文件版本与语法');
    if (readVersionFile(staging) !== latest.version) throw new Error('更新包 VERSION 与远端版本不一致');
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(staging, 'package.json'), 'utf8')); }
    catch { throw new Error('更新包 package.json 无效'); }
    if (pkg.version !== latest.version) throw new Error('更新包 package.json 版本不一致');
    for (const jsFile of ['server.js', 'updater.js']) {
      const r = spawnSync(process.execPath, ['--check', path.join(staging, jsFile)], { timeout: 15000, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(jsFile + ' 语法检查失败: ' + String(r.stderr || r.stdout || '').slice(0, 400));
    }
    setState(dataDir, state, { phase: 'backup', percent: 45, message: '正在备份当前版本…' }, '备份 v' + run.oldVersion);
    backupDir = path.join(dataDir, 'update-backups', run.txid);
    fs.mkdirSync(path.join(backupDir, 'files'), { recursive: true });
    const manifest = { txid: run.txid, fromVersion: run.oldVersion, toVersion: latest.version,
      commit: latest.commit, createdAt: nowIso(), files: {} };
    for (const file of UPDATE_FILES) {
      const src = path.join(baseDir, file);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(backupDir, 'files', file));
        manifest.files[file] = { old: fileHash(src), new: fileHash(path.join(staging, file)) };
      }
    }
    fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    run.backupDir = backupDir;
    setState(dataDir, state, { phase: 'replace', percent: 60, message: '正在替换程序文件…' }, '写入新版本文件（原子替换）');
    replaced = true;
    for (const file of UPDATE_FILES) {
      copyAtomic(path.join(staging, file), path.join(baseDir, file));
    }
    if (mode === 'docker-legacy') {
      setState(dataDir, state, { phase: 'restart', percent: 74, message: '正在重启服务…' }, 'Docker 旧入口：已替换文件，触发容器重启');
      try { process.kill(Number(run.oldPid || 1), 'SIGTERM'); } catch {}
      return; // 旧容器由 PID1 退出后 Docker 自动重启，新进程启动时确认结果
    }
    setState(dataDir, state, { phase: 'restart', percent: 74, message: '正在重启服务…' }, '重启服务');
    await restartNew(run, { newPid: 0, txdir });
    setState(dataDir, state, { phase: 'health', percent: 88, message: '正在等待新版本通过健康检查…' }, '新进程已启动，等待健康检查');
    const healthy = await waitHealthy(port, latest.version, HEALTH_WAIT_SEC, () => console.log('[update] still waiting for health'));
    if (!healthy) throw new Error('新版本健康检查超时');
    setState(dataDir, state, {
      running: false, ok: true, phase: 'done', percent: 100, rolledBack: false,
      finishedAt: Date.now(), error: '', current: latest.version,
      message: '更新成功，已运行 v' + latest.version,
    }, `更新成功：v${run.oldVersion} -> v${latest.version}`);
    pruneBackups(dataDir);
  } catch (e) {
    const msg = String(e && e.message ? e.message : e).slice(0, 600);
    if (replaced) await doRollback(run, state, msg);
    else {
      setState(dataDir, state, { running: false, ok: false, phase: 'error', percent: 0,
        finishedAt: Date.now(), error: msg, message: '更新准备失败（未修改现有程序）：' + msg },
        '更新失败（未修改应用）：' + msg);
    }
  } finally {
    try { fs.rmSync(path.join(txdir, 'environment.json'), { force: true }); } catch {}
    try { fs.rmSync(path.join(txdir, 'staging'), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(txdir, { recursive: true, force: true }); } catch {}
  }
}

function onServerReady({ dataDir, currentVersion }) {
  const st = readState(dataDir);
  if (!st.running) return;
  if (!['restart', 'health', 'starting'].includes(st.phase)) return;
  if (st.helperPid && pidAlive(st.helperPid)) return;
  const target = st.targetVersion || st.latest;
  setTimeout(() => {
    const cur = Object.assign(defaultState(currentVersion), readState(dataDir));
    if (!cur.running) return;
    if (cur.helperPid && pidAlive(cur.helperPid)) return;
    if (target && compareVersions(currentVersion, target) >= 0) {
      setState(dataDir, cur, {
        running: false, ok: true, phase: 'done', percent: 100, rolledBack: false,
        finishedAt: Date.now(), error: '', message: '更新成功，已运行 v' + currentVersion,
      }, '新进程自检通过，更新完成');
      pruneBackups(dataDir);
    } else {
      setState(dataDir, cur, {
        running: false, ok: false, phase: 'error', percent: 100,
        finishedAt: Date.now(), error: '重启后版本仍为 v' + currentVersion + '，目标 v' + target,
        message: '更新未生效，请查看日志或重新安装',
      }, '启动版本与目标不一致');
    }
  }, 1500).unref();
}

/** Server-side launcher. launchStyle: 'systemd-run' | 'detached'. */
async function startUpdate({ baseDir, dataDir, port, currentVersion, mode, launchStyle, oldPid, force }) {
  const prev = publicSnapshot(dataDir, currentVersion);
  if (prev.running) return prev;
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, 'update.lock');
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(fd, String(process.pid));
    fs.closeSync(fd);
  } catch {
    try {
      const pid = Number(fs.readFileSync(lockPath, 'utf8'));
      if (!pidAlive(pid)) fs.unlinkSync(lockPath);
      else return publicSnapshot(dataDir, currentVersion);
    } catch {}
  }
  const txid = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex');
  const txdir = path.join(dataDir, 'update-tx-' + txid);
  fs.mkdirSync(txdir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(txdir, 'run.json'), JSON.stringify({
    txid, txdir, baseDir, dataDir, port: Number(port), mode, oldPid: Number(oldPid), oldVersion: currentVersion,
    service: SERVICE, force: !!force,
  }), { mode: 0o600 });
  if (mode === 'direct') fs.writeFileSync(path.join(txdir, 'environment.json'), JSON.stringify(process.env), { mode: 0o600 });
  const st = Object.assign(defaultState(currentVersion), readState(dataDir), {
    running: true, ok: null, phase: 'starting', percent: 3, message: '正在启动后台更新…',
    startedAt: Date.now(), finishedAt: 0, error: '', rolledBack: false, helperPid: 0,
    transaction: txid, mode, log: [], targetVersion: '',
  });
  writeStateAtomic(dataDir, st);
  const helper = path.join(__dirname, 'updater.js');
  try {
    if (launchStyle === 'systemd-run') {
      const r = spawnSync('systemd-run', [
        '--quiet', '--collect', `--unit=fakemby-update-${txid}`,
        '--property=Type=exec', '--property=RuntimeMaxSec=900',
        process.execPath, helper, '--run', txdir,
      ], { timeout: 20000, encoding: 'utf8' });
      if (r.status !== 0) throw new Error('systemd-run 启动失败: ' + String(r.stderr || r.stdout || '').trim());
    } else {
      const child = spawn(process.execPath, [helper, '--run', txdir], {
        cwd: baseDir, env: process.env, detached: true, stdio: 'ignore',
      });
      child.unref();
      st.helperPid = child.pid;
      writeStateAtomic(dataDir, st);
    }
    const deadline = Date.now() + 9000;
    let ready = false;
    while (Date.now() < deadline) {
      if (fs.existsSync(path.join(txdir, 'ready.json'))) { ready = true; break; }
      const cur = readState(dataDir);
      if (cur.ok === false && !cur.running) throw new Error(cur.error || '更新进程启动失败');
      await sleep(100);
    }
    if (!ready) throw new Error('后台更新进程未就绪，未修改程序');
    try {
      const r = JSON.parse(fs.readFileSync(path.join(txdir, 'ready.json'), 'utf8'));
      if (r.pid && Number(st.helperPid) !== Number(r.pid) && launchStyle === 'detached') {
        st.helperPid = r.pid; writeStateAtomic(dataDir, st);
      }
    } catch {}
    fs.writeFileSync(path.join(txdir, 'go.json'), String(Date.now()));
    return publicSnapshot(dataDir, currentVersion);
  } catch (e) {
    try { fs.writeFileSync(path.join(txdir, 'cancelled.json'), '1'); } catch {}
    try { fs.rmSync(txdir, { recursive: true, force: true }); } catch {}
    setState(dataDir, st, { running: false, ok: false, phase: 'error', percent: 0,
      finishedAt: Date.now(), error: String(e.message || e), message: '更新启动失败（未修改程序）：' + e.message });
    return publicSnapshot(dataDir, currentVersion);
  } finally {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

module.exports = { REPO, BRANCH, SERVICE, currentVersion: readVersionFile, compareVersions,
  publicSnapshot, checkForUpdate, startUpdate, onServerReady, resolveLatest };

if (require.main === module && process.argv[2] === '--run' && process.argv[3]) {
  runHelper(process.argv[3]).catch(e => {
    console.error('[update] helper fatal:', e);
    process.exitCode = 1;
  });
}