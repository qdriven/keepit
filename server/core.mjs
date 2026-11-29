/* KeepIt core — shared logic for the server (HTTP) and CLI entry points.
 *
 * Zero-dependency Node ≥ 18. Holds: config parsing, git execution (with
 * progress parsing), clone/pull logic, async job queue with history
 * persistence, references tree / registry scanning, collected-link storage
 * (稍后读 read later: record article addresses locally, no crawling yet) and the
 * clone-website placeholder (处理逻辑留空, planned for later).
 *
 * Both keepit-server.mjs and keepit-cli.mjs import this and add
 * their own surface (HTTP routes / command-line).
 */
'use strict';

import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const VERSION = '0.3.0';
export const DEFAULT_PORT = 7420;
export const DEFAULT_CONFIG_FILE = path.resolve(__dirname, '..', 'keepit.config.json');
export const ORIGIN_ALLOW = new Set([
  'chrome-extension://',
  'moz-extension://',
]);

// Request token header used when --token is set.
export const TOKEN_HEADER = 'x-keepit-token';

// ---------- user settings (server/settings.json, survives extension uninstall) ----------
export const DEFAULT_TOPICS = ['skills', 'plugins', 'products', 'others'];
export const SETTINGS_FILE = path.join(__dirname, 'settings.json');

export function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

export function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2) + '\n'); } catch {}
  return next;
}

// topic names become directory names under references/<topic>/
export function validTopicName(t) {
  return typeof t === 'string' && /^[\w][\w.-]{0,39}$/.test(t) && !t.includes('..');
}

export function settingsTopics(s = loadSettings()) {
  return Array.isArray(s.topics) && s.topics.length && s.topics.every(validTopicName)
    ? s.topics
    : [...DEFAULT_TOPICS];
}

const BOOL_FLAGS = new Set(['--watch-clipboard', '--no-pull', '--full', '--auto-resume']);

export function expandHome(p) {
  if (typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseBool(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
    if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  }
  return undefined;
}

function parseNum(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function pickStr(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return null;
}

export function loadConfigFile(configPath, required = false) {
  if (!fs.existsSync(configPath)) {
    if (required) throw new Error(`config file not found: ${configPath}`);
    return { data: {}, loaded: null };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new Error(`invalid JSON in ${configPath}: ${e.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`config root must be a JSON object: ${configPath}`);
  }
  return { data: raw, loaded: configPath };
}

// ---------- config (precedence: CLI > env KEEPIT_* > keepit.config.json > default) ----------
export function parseConfig(argv = [], env = process.env) {
  const argVal = (name) => {
    const i = argv.lastIndexOf(name);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };
  const flags = new Set(argv.filter((a) => BOOL_FLAGS.has(a)));

  const explicitCfg = pickStr(argVal('--config'), env.KEEPIT_CONFIG);
  const cfgPath = explicitCfg ? path.resolve(expandHome(explicitCfg)) : DEFAULT_CONFIG_FILE;
  const { data: fileCfg, loaded: loadedConfigFile } = loadConfigFile(cfgPath, Boolean(explicitCfg));
  const cfgDir = path.dirname(cfgPath);

  const cliWs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--workspace' && argv[i + 1]) cliWs.push(path.resolve(expandHome(argv[++i])));
  }
  const envWs = typeof env.KEEPIT_WORKSPACE === 'string' && env.KEEPIT_WORKSPACE.trim()
    ? env.KEEPIT_WORKSPACE.split(path.delimiter).map((s) => s.trim()).filter(Boolean).map((d) => path.resolve(expandHome(d)))
    : [];
  const rawCfgWs = Array.isArray(fileCfg.workspaces) ? fileCfg.workspaces
    : Array.isArray(fileCfg.workspace) ? fileCfg.workspace
    : typeof fileCfg.workspace === 'string' && fileCfg.workspace.trim() ? [fileCfg.workspace.trim()]
    : [];
  const cfgWs = rawCfgWs
    .filter((d) => typeof d === 'string' && d.trim())
    .map((d) => path.resolve(cfgDir, expandHome(d.trim())));

  const explicitDirs = cliWs.length ? cliWs : envWs.length ? envWs : cfgWs;
  const workspaceExplicit = explicitDirs.length > 0;
  const WORKSPACES = (workspaceExplicit ? explicitDirs : [process.cwd()]).map((dir, i) => {
    const abs = path.resolve(dir);
    const name = path.basename(abs) || 'ws' + i;
    return { id: 'ws' + i, name, dir: abs };
  });

  return {
    argv,
    loadedConfigFile,
    workspaceExplicit,
    port: parseNum(argVal('--port')) ?? parseNum(env.KEEPIT_PORT) ?? parseNum(fileCfg.port) ?? DEFAULT_PORT,
    token: pickStr(argVal('--token'), env.KEEPIT_TOKEN, fileCfg.token),
    browser: pickStr(argVal('--browser'), env.KEEPIT_BROWSER, fileCfg.browser),
    watchClipboard: flags.has('--watch-clipboard') ? true : (parseBool(env.KEEPIT_WATCH_CLIPBOARD) ?? parseBool(fileCfg.watchClipboard) ?? false),
    noPull: flags.has('--no-pull') ? true : (parseBool(env.KEEPIT_NO_PULL) ?? parseBool(fileCfg.noPull) ?? false),
    // 重启后自动续跑被中断的克隆任务（git 无断点续传，浅克隆重跑代价小）
    autoResume: flags.has('--auto-resume') ? true : (parseBool(env.KEEPIT_AUTO_RESUME) ?? parseBool(fileCfg.autoResume) ?? true),
    full: flags.has('--full') ? true : (parseBool(env.KEEPIT_FULL) ?? parseBool(fileCfg.full) ?? false),
    cloneTimeout: parseNum(argVal('--clone-timeout')) ?? parseNum(env.KEEPIT_CLONE_TIMEOUT) ?? parseNum(fileCfg.cloneTimeout) ?? 0,
    mirror: pickStr(argVal('--mirror'), env.KEEPIT_MIRROR, fileCfg.mirror),
    proxy: pickStr(argVal('--proxy'), env.KEEPIT_PROXY, fileCfg.proxy),
    retry: Math.max(1, parseNum(argVal('--retry')) ?? parseNum(env.KEEPIT_RETRY) ?? parseNum(fileCfg.retry) ?? 3),
    // max concurrent clone jobs; default 5 (user requirement: at most 5 in parallel)
    maxConcurrent: Math.max(1, parseNum(argVal('--max-concurrent')) ?? parseNum(env.KEEPIT_MAX_CONCURRENT) ?? parseNum(fileCfg.maxConcurrent) ?? 5),
    workspaces: WORKSPACES,
    jobsFile: path.join(__dirname, 'jobs.json'),
  };
}

// ---------- helpers ----------
export function wsById(workspaces, id) {
  return workspaces.find((w) => w.id === id) || workspaces[0];
}

export function referencesRoot(ws) {
  return path.join(ws.dir, 'references');
}

export function netArgs(cfg, url) {
  const finalUrl = cfg.mirror && /^https:\/\/github\.com\//i.test(url)
    ? cfg.mirror.replace(/\/$/, '') + '/' + url
    : url;
  const args = [];
  if (cfg.proxy) args.push('-c', `http.proxy=${cfg.proxy}`, '-c', `https.proxy=${cfg.proxy}`);
  return { url: finalUrl, args };
}

/**
 * Run a command. `onStderr(chunk)` is called for each stderr write (used to
 * parse git --progress lines). `onSpawn(child)` exposes the child process so
 * callers can kill it (job cancel). Returns { code, stdout, stderr }.
 */
export function run(cmd, args, cwd, opts = {}) {
  const onStderr = opts.onStderr;
  const onSpawn = opts.onSpawn;
  return new Promise((resolve) => {
    // 支持 cancel 的命令用独立进程组启动，便于整组杀灭（git 会派生 git-remote-* 子进程）
    const child = spawn(cmd, args, { cwd, windowsHide: true, detached: Boolean(onSpawn) });
    if (onSpawn) { try { onSpawn(child); } catch {} }
    let stdout = '', stderr = '';
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      resolve({ code: code ?? (child.exitCode ?? 1), stdout, stderr });
    };
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (onStderr) onStderr(d);
    });
    child.on('error', (e) => { stderr += '\n' + e.message; finish(1); });
    child.on('close', (code) => finish(code));
  });
}

// git --progress writes stage/percent lines to stderr, e.g.:
//   Receiving objects:  45% (90/200), 10.2 MiB | 1.2 MiB/s
//   Resolving deltas: 100% (5/5), done.
export function parseGitProgress(chunk) {
  const lines = String(chunk).split(/\r?\n/).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return null;
  const m = last.match(/^([A-Za-z][\w ]*?):\s+(\d+)%/);
  if (!m) return null;
  return { stage: m[1].trim(), percent: Number(m[2]) };
}

// ---------- registry yaml (minimal parser, supports v1 flat & v2 nested) ----------
export function parseYamlMini(text) {
  const lines = [];
  for (const l of text.split(/\r?\n/)) {
    if (!l.trim() || l.trim().startsWith('#')) continue;
    lines.push(l);
  }
  let pos = 0;
  const indentOf = (s) => s.match(/^ */)[0].length;
  const scalar = (s) => {
    s = s.trim();
    if (s === '[]') return [];
    if (s === '{}') return {};
    if ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'"))) return s.slice(1, -1);
    return s;
  };
  function parseValue(minIndent) {
    if (pos >= lines.length) return null;
    const ind = indentOf(lines[pos]);
    if (ind < minIndent) return null;
    const t = lines[pos].trim();
    return t.startsWith('- ') ? parseList(ind) : parseMap(ind);
  }
  function parseList(indent) {
    const out = [];
    while (pos < lines.length) {
      const ind = indentOf(lines[pos]);
      if (ind !== indent) break;
      const t = lines[pos].trim();
      if (!t.startsWith('- ')) break;
      const rest = t.slice(2);
      const kv = rest.match(/^([\w.-]+):\s*(.*)$/);
      if (kv) {
        const item = { [kv[1]]: kv[2] === '' ? null : scalar(kv[2]) };
        pos++;
        parseMapRest(item, indent + 2);
        out.push(item);
      } else {
        out.push(scalar(rest));
        pos++;
      }
    }
    return out;
  }
  function parseMap(indent) {
    const obj = {};
    parseMapRest(obj, indent);
    return obj;
  }
  function parseMapRest(obj, indent) {
    while (pos < lines.length) {
      const ind = indentOf(lines[pos]);
      if (ind < indent) break;
      if (ind > indent) { pos++; continue; }
      const t = lines[pos].trim();
      const kv = t.match(/^([\w.-]+):\s*(.*)$/);
      if (!kv) break;
      if (kv[2] === '') { pos++; obj[kv[1]] = parseValue(indent + 1); }
      else { obj[kv[1]] = scalar(kv[2]); pos++; }
    }
    return obj;
  }
  return parseValue(0);
}

export function flattenRegistry(doc) {
  if (!doc || typeof doc !== 'object') return [];
  if (Array.isArray(doc.categories)) {
    const out = [];
    for (const cat of doc.categories) {
      for (const sub of cat && cat.subcategories || []) {
        for (const p of sub && sub.projects || []) {
          if (p && p.name && p.repo) {
            const catPath = cat.name + '/' + (sub.name || '');
            out.push({
              name: p.name,
              repo: p.repo,
              path: p.path || (catPath + '/' + p.name),
              category: catPath,
            });
          }
        }
      }
    }
    return out;
  }
  if (Array.isArray(doc.projects)) {
    return doc.projects.filter((p) => p && p.name && p.repo && p.path);
  }
  return [];
}

export function parseRegistry(text) {
  return flattenRegistry(parseYamlMini(text));
}

// ---------- categories / tree ----------
export function listCategories(ws) {
  const root = referencesRoot(ws);
  const out = [];
  const walk = (dir, prefix, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name.endsWith('.partial')) continue;
      const rel = prefix ? prefix + '/' + e.name : e.name;
      const p = path.join(dir, e.name);
      let hasGit = false;
      try { hasGit = fs.existsSync(path.join(p, '.git')); } catch {}
      const kids = fs.readdirSync(p, { withFileTypes: true }).filter((k) => k.isDirectory() && !k.name.startsWith('.') && !k.name.endsWith('.partial'));
      const kidHasGit = kids.some((k) => { try { return fs.existsSync(path.join(p, k.name, '.git')); } catch { return false; } });
      if (hasGit || kidHasGit) out.push({ category: rel, leaf: hasGit });
      if (!hasGit && depth < 3) walk(p, rel, depth + 1);
    }
  };
  walk(root, '', 0);
  return out;
}

export function listCategoryRepos(ws, category) {
  if (typeof category !== 'string' || /[\\]|\.\./.test(category)) return null;
  const dir = path.join(referencesRoot(ws), category);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.endsWith('.partial') && fs.existsSync(path.join(dir, e.name, '.git')))
    .map((e) => e.name);
}

// ---------- collected & clone-website store (server/collected.json) ----------
//
// 统一存储在 server/collected.json，用 category 区分：
//   - "collection": 稍后读文章/网页地址（爬取内容任务待后续实现）
//   - "clone":      待克隆网站记录（整站克隆任务待后续实现）
export const COLLECT_CATEGORIES = new Set(['collection', 'clone']);

export function collectedFile(cfg) {
  return path.join(__dirname, 'collected.json');
}

export function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\/\S+$/i.test(url);
}

export function normalizeUrl(url) {
  return String(url).trim().replace(/\/+$/, '');
}

export function normalizeCollectCategory(cat) {
  return cat === 'clone' ? 'clone' : 'collection';
}

function normalizeCollectedEntry(c) {
  if (!c || typeof c !== 'object') return null;
  return { ...c, category: normalizeCollectCategory(c.category || c.type) };
}

function loadCollected(cfg) {
  const file = collectedFile(cfg);
  try {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(arr) ? arr.map(normalizeCollectedEntry).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function saveCollected(cfg, list) {
  try { fs.writeFileSync(collectedFile(cfg), JSON.stringify(list, null, 2)); } catch {}
}

/**
 * Record an item into collected.json under category "collection" or "clone".
 * Actual crawling / website cloning is left as pending ("crawlStatus": "pending")
 * for future processing.
 */
export function addCollected(cfg, { category, type, url, title, note, source, name, workspace, plannedPath }) {
  if (!isHttpUrl(url)) return { code: 400, error: 'url must be an http(s) address' };
  const cat = normalizeCollectCategory(category || type);
  const norm = normalizeUrl(url);
  const list = loadCollected(cfg);
  const dup = list.find((c) => c.category === cat && c.url === norm);
  if (dup) {
    const label = cat === 'clone' ? 'already recorded for clone: ' : 'already collected: ';
    return { code: 409, error: label + norm, entry: dup };
  }
  const prefix = cat === 'clone' ? 'clw-' : 'col-';
  const entry = {
    id: prefix + Date.now().toString(36) + '-' + (list.length + 1),
    category: cat,
    url: norm,
    title: typeof title === 'string' && title.trim() ? title.trim() : null,
    ...(cat === 'clone' ? {
      name: typeof name === 'string' && name.trim() ? name.trim() : null,
      workspace: typeof workspace === 'string' && workspace.trim() ? workspace.trim() : null,
      plannedPath: typeof plannedPath === 'string' && plannedPath.trim() ? plannedPath.trim() : null,
    } : {}),
    note: typeof note === 'string' && note.trim() ? note.trim() : null,
    source: typeof source === 'string' && source.trim() ? source.trim() : null,
    collectedAt: new Date().toISOString(),
    crawlStatus: 'pending',
  };
  list.unshift(entry);
  if (list.length > 1000) list.length = 1000;
  saveCollected(cfg, list);
  return { code: 200, entry };
}

export function listCollected(cfg, category = null) {
  const list = loadCollected(cfg);
  if (category && COLLECT_CATEGORIES.has(category)) {
    return list.filter((c) => c.category === category);
  }
  return list;
}

export function removeCollected(cfg, id) {
  const list = loadCollected(cfg);
  const idx = list.findIndex((c) => c && c.id === id);
  if (idx < 0) return { code: 404, error: 'unknown collected id: ' + id };
  const [removed] = list.splice(idx, 1);
  saveCollected(cfg, list);
  return { code: 200, entry: removed };
}

// ---------- clone-website (记录到 collected.json [category=clone], 实际克隆待后续实现) ----------
export function safeSiteName(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./i, '').replace(/[^\w.-]/g, '-') || 'site';
    const segs = u.pathname.split('/').filter(Boolean).map((s) => s.replace(/[^\w.-]/g, '-')).filter(Boolean);
    const full = segs.length ? `${host}-${segs.join('-')}` : host;
    return full.slice(0, 80).replace(/-+$/g, '') || 'site';
  } catch {
    return 'site';
  }
}

export function doCloneWebsite(cfg, { workspace, url, name, title, note, source }) {
  if (!isHttpUrl(url)) return { code: 400, body: { ok: false, error: 'url must be an http(s) address' } };
  const ws = wsById(cfg.workspaces, workspace);
  const norm = normalizeUrl(url);
  const rawName = typeof name === 'string' ? name.trim().replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-') : '';
  const siteName = (rawName && rawName !== '.' && !rawName.includes('..')) ? rawName : safeSiteName(norm);
  const plannedPath = ws ? path.join(ws.dir, 'references', 'websites', siteName) : null;
  const r = addCollected(cfg, {
    category: 'clone',
    url: norm,
    title,
    note,
    source: source || 'browser',
    name: siteName,
    workspace: ws ? ws.id : null,
    plannedPath,
  });
  if (r.code === 409) {
    return {
      code: 409,
      body: { ok: false, error: r.error, entry: r.entry, plannedPath: r.entry.plannedPath || plannedPath },
    };
  }
  if (r.code !== 200) {
    return { code: r.code, body: { ok: false, error: r.error } };
  }
  return {
    code: 201,
    body: {
      ok: true,
      recorded: true,
      entry: r.entry,
      workspace: ws ? ws.id : null,
      url: norm,
      name: siteName,
      plannedPath,
    },
  };
}

// ---------- clone / pull ----------
export function validateInputs(cfg, { workspace, category, url, name }) {
  if (typeof url !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\.git)?$/i.test(url)) {
    return { code: 400, error: 'url must be an https github repo url' };
  }
  if (typeof category !== 'string' || /[\\]|\.\.|^\/|^$|[\x00-\x1f]/.test(category)) {
    return { code: 400, error: 'invalid category (single relative path, no .. or backslash)' };
  }
  if (!wsById(cfg.workspaces, workspace)) {
    return { code: 400, error: 'unknown workspace: ' + workspace };
  }
  const urlNorm = url.replace(/\.git$/i, '');
  const repoName = name && /^[\w.-]+$/.test(name) ? name : urlNorm.split('/').pop();
  if (!repoName) return { code: 400, error: 'cannot derive repo name' };
  if (/\.partial$/i.test(repoName)) return { code: 400, error: 'name cannot end with .partial (reserved for in-progress clones)' };
  return { code: 0, urlNorm, repoName };
}

export function jobCommand(cfg, ws, kind, category, url, name) {
  const root = path.join(ws.dir, 'references');
  const depth = cfg.full ? '' : ' --depth=1';
  const shownUrl = cfg.mirror && /^https:\/\/github\.com\//i.test(url)
    ? cfg.mirror.replace(/\/$/, '') + '/' + url.replace(/\.git$/i, '') + '.git'
    : url.replace(/\.git$/i, '') + '.git';
  const p = path.join(root, category, name);
  return kind === 'pull'
    ? `git -C "${p}" pull --ff-only${depth}`
    : `git clone${depth} ${shownUrl} "${p}"`;
}

/**
 * Clone or update a repo under referencesRoot/<category>/<name>.
 * `onProgress({ stage, percent })` receives parsed git progress lines.
 */
export async function doClone(cfg, { workspace, category, url, name, onSpawn }, onProgress) {
  const ws = wsById(cfg.workspaces, workspace);
  const v = validateInputs(cfg, { workspace, category, url, name });
  if (v.code !== 0) return { code: v.code, body: { ok: false, error: v.error } };
  const { urlNorm, repoName } = v;

  const catDir = path.join(referencesRoot(ws), category);
  const dest = path.join(catDir, repoName);
  fs.mkdirSync(catDir, { recursive: true });

  // path-traversal guard
  const rootReal = fs.realpathSync.native(referencesRoot(ws));
  const destReal = fs.realpathSync.native(catDir);
  if (!destReal.startsWith(rootReal + path.sep) && destReal !== rootReal) {
    return { code: 400, body: { ok: false, error: 'destination escapes references root' } };
  }

  const depthArgs = cfg.full ? [] : ['--depth=1'];
  const gitDir = path.join(dest, '.git');
  let exists = fs.existsSync(gitDir);

  // heal broken clones
  if (exists) {
    const probe = await run('git', ['-C', dest, 'rev-parse', '--verify', 'HEAD']);
    if (probe.code !== 0) {
      try { fs.rmSync(dest, { recursive: true, force: true }); } catch {}
      exists = false;
    }
  }

  if (exists && cfg.noPull) {
    return { code: 409, body: { ok: false, error: 'already cloned (and --no-pull set)', path: dest } };
  }

  if (!exists) {
    // git clone 不支持断点续传（pack 中断即重来）：先克隆进 *.partial 临时目录，
    // 成功后原子改名到位 —— 正式目录永远不会出现半成品；残留的 partial 直接重来。
    const tmp = dest + '.partial';
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    const net = netArgs(cfg, urlNorm + '.git');
    const progressCb = onProgress ? (chunk) => {
      const p = parseGitProgress(chunk);
      if (p && onProgress) onProgress(p);
    } : undefined;
    const r = await run('git', [...net.args, 'clone', '--progress', ...depthArgs, net.url, tmp], ws.dir, { onStderr: progressCb, onSpawn });
    if (r.code !== 0) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
      return { code: 500, body: { ok: false, error: 'git clone failed: ' + (r.stderr || r.stdout || 'unknown').trim().split('\n').slice(-3).join(' | ') } };
    }
    try {
      fs.renameSync(tmp, dest);
    } catch (e) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
      return { code: 500, body: { ok: false, error: 'git clone succeeded but rename failed: ' + e.message } };
    }
    return { code: 200, body: { ok: true, action: 'clone', path: dest, name: repoName } };
  }

  const remote = await run('git', ['remote', 'get-url', 'origin'], dest);
  // origin 可能被 git insteadOf 改写（如 https→ssh 443），按 owner/repo 归一化比较
  const remotePathOf = (u) => {
    const m = String(u).trim().replace(/\.git$/i, '').match(/([\w.-]+)\/([\w.-]+)$/);
    return m ? m[1].toLowerCase() + '/' + m[2].toLowerCase() : String(u).trim().replace(/\.git$/i, '');
  };
  const sameRemote = remote.code === 0 && remotePathOf(remote.stdout) === remotePathOf(urlNorm);
  if (!sameRemote) {
    return { code: 409, body: { ok: false, error: 'directory exists with a different origin: ' + dest, path: dest } };
  }
  const net = netArgs(cfg, urlNorm + '.git');
  const progressCb = onProgress ? (chunk) => {
    const p = parseGitProgress(chunk);
    if (p && onProgress) onProgress(p);
  } : undefined;
  const pr = await run('git', [...net.args, '-C', dest, 'pull', '--ff-only', '--progress', ...(cfg.full ? [] : ['--depth=1'])], undefined, { onStderr: progressCb, onSpawn });
  if (pr.code !== 0) {
    return { code: 500, body: { ok: false, error: 'git pull failed: ' + (pr.stderr || pr.stdout).trim().split('\n').slice(-3).join(' | '), path: dest } };
  }
  return { code: 200, body: { ok: true, action: 'pull', path: dest, name: repoName } };
}

// ---------- job queue + history ----------
export class KeepItCore {
  constructor(cfg) {
    this.cfg = cfg;
    this.JOBS = [];
    this._jobSeq = 0;
    this.pending = [];
    this.running = new Set();      // in-flight job promises; bounded by cfg.maxConcurrent
    this.activeProcs = new Map();  // jobId → git child process (for cancel)
    const { interrupted, maxSeq } = this._restore(cfg.jobsFile);
    this._jobSeq = maxSeq; // 跨重启保持 id 序号唯一
    // 断电/重启后自动续跑被中断的克隆。git 本身不支持断点续传（pack 中断即重来），
    // 但浅克隆重跑代价很小；临时目录 + 原子改名保证正式目录不留半成品。
    if (cfg.autoResume !== false && interrupted.length) {
      console.log(`[keepit] auto-resuming ${interrupted.length} interrupted job(s) from last run`);
      for (const job of interrupted) this._requeue(job);
      this.pump();
    }
  }

  _restore(file) {
    try {
      const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
      let maxSeq = 0;
      const interrupted = [];
      for (const j of arr) {
        if (j && j.id && j.status) {
          if (j.status === 'running' || j.status === 'queued' || j.status === 'retrying') {
            j.status = 'interrupted';
            j.error = '服务重启时任务在执行中 — 将自动续跑（auto-resume）';
            interrupted.push(j);
          }
          this.JOBS.push(j);
          const n = Number((j.id || '').split('-').pop());
          if (n > maxSeq) maxSeq = n;
        }
      }
      if (this.JOBS.length) console.log(`[keepit] restored ${this.JOBS.length} job records from ${path.basename(file)}${interrupted.length ? ` (${interrupted.length} interrupted)` : ''}`);
      return { interrupted, maxSeq };
    } catch {
      return { interrupted: [], maxSeq: 0 };
    }
  }

  persistJobs() {
    try { fs.writeFileSync(this.cfg.jobsFile, JSON.stringify(this.JOBS.slice(0, 100), null, 2)); } catch {}
  }

  // Bounded-concurrency pump: start queued jobs while fewer than maxConcurrent
  // are in flight. Each runner removes itself from `running` on completion and
  // re-pumps, so the next queued job starts immediately (up to the cap).
  pump() {
    while (this.running.size < this.cfg.maxConcurrent && this.pending.length) {
      const next = this.pending.shift();
      const p = next.fn().catch(() => {}).finally(() => {
        this.running.delete(p);
        this.persistJobs();
        this.pump();
      });
      this.running.add(p);
    }
  }

  enqueueClone({ workspace, category, url, name }) {
    const ws = wsById(this.cfg.workspaces, workspace);
    const v = validateInputs(this.cfg, { workspace, category, url, name });
    if (v.code !== 0) return { error: v.error };
    const { urlNorm, repoName } = v;
    // 去重：同一目标目录的任务已在队列中（queued/running/retrying/interrupted）就不重复入队
    const destPath = path.join(ws.dir, 'references', category, repoName);
    const dup = this.JOBS.find((j) => ['queued', 'running', 'retrying', 'interrupted'].includes(j.status) && j.path === destPath);
    if (dup) return { duplicate: true, job: dup };
    const job = {
      id: 'job-' + Date.now().toString(36) + '-' + (++this._jobSeq),
      status: 'queued',
      kind: 'clone',
      workspace: ws.id,
      category, url: urlNorm, name: repoName,
      command: jobCommand(this.cfg, ws, 'clone', category, urlNorm, repoName),
      path: path.join(ws.dir, 'references', category, repoName),
      error: null,
      attempt: 0,
      progress: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.JOBS.unshift(job);
    if (this.JOBS.length > 200) this.JOBS.pop();
    this._queueJob(job);
    return job;
  }

  // 把 job 放入待执行队列并启动泵。runner 直接引用同一个 job 对象，
  // 因此 retry / auto-resume 复用同一条记录，状态在原地更新。
  _queueJob(job) {
    this.pending.push({ job, fn: async () => {
      const ws = wsById(this.cfg.workspaces, job.workspace);
      job.status = 'running';
      this.persistJobs();
      while (job.attempt < this.cfg.retry) {
        if (job.cancelRequested) break;
        job.attempt++;
        try {
          const r = await doClone(this.cfg, {
            workspace: job.workspace, category: job.category, url: job.url, name: job.name,
            onSpawn: (child) => this.activeProcs.set(job.id, child),
          }, (p) => { job.progress = p; });
          this.activeProcs.delete(job.id);
          if (job.cancelRequested) break;
          if (r.code < 400) {
            job.status = 'done';
            job.kind = r.body.action === 'pull' ? 'pull' : 'clone';
            job.command = jobCommand(this.cfg, ws, job.kind, job.category, job.url, job.name);
            job.error = null;
            job.progress = { stage: 'done', percent: 100 };
            break;
          }
          job.error = (r.body && r.body.error) || 'unknown error';
          if (r.code < 500) break; // 4xx 不重试（参数/冲突类错误）
        } catch (e) {
          this.activeProcs.delete(job.id);
          if (job.cancelRequested) break;
          job.error = e.message;
        }
        if (job.cancelRequested) break;
        if (job.attempt < this.cfg.retry) {
          job.status = 'retrying';
          job.retryAt = new Date().toISOString();
          await new Promise((r2) => setTimeout(r2, 2000 * Math.pow(2, job.attempt - 1)));
          if (job.cancelRequested) break;
          job.status = 'running';
          job.progress = null;
        }
      }
      if (job.cancelRequested) {
        job.cancelRequested = false;
        job.status = 'cancelled';
        job.error = null;
        job.progress = null;
      } else if (job.status !== 'done') {
        job.status = 'failed';
      }
      job.finishedAt = new Date().toISOString();
      console.log(`[keepit] job ${job.id} ${job.status}${job.error ? ' — ' + job.error : ''}`);
    } });
    this.pump();
  }

  // 复位既有 job 记录并重新入队（retry 与重启续跑共用）：同一条记录原地更新状态
  _requeue(job) {
    job.attempt = 0;
    job.status = 'queued';
    job.error = null;
    job.progress = null;
    job.retryAt = null;
    job.finishedAt = null;
    job.cancelRequested = false;
    this.persistJobs();
    this._queueJob(job);
    return job;
  }

  // 取消任务：queued 直接移出队列；running/retrying 杀掉 git 进程，runner 感知后标记 cancelled
  cancelJob(id) {
    const job = this.findJob(id);
    if (!job) return { error: 'unknown job: ' + id };
    if (job.status === 'queued') {
      const idx = this.pending.findIndex((e) => e.job.id === id);
      if (idx >= 0) this.pending.splice(idx, 1);
      job.status = 'cancelled';
      job.error = null;
      job.progress = null;
      job.finishedAt = new Date().toISOString();
      this.persistJobs();
      console.log(`[keepit] job ${job.id} cancelled (was queued, removed from queue)`);
      return { job, cancelled: true };
    }
    if (job.status === 'running' || job.status === 'retrying') {
      job.cancelRequested = true;
      const child = this.activeProcs.get(id);
      if (child && child.exitCode == null && child.signalCode == null) {
        // git 会派生 git-remote-* 子进程并持有 stdio 管道，必须整组杀灭
        try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
        setTimeout(() => {
          if (child.exitCode == null && child.signalCode == null) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
          }
        }, 1500);
      }
      console.log(`[keepit] job ${job.id} cancel requested (git process ${child ? 'killed' : 'not found yet'})`);
      return { job, cancelling: true };
    }
    return { job, skipped: true };
  }

  getJobs(limit = 50) {
    return this.JOBS.slice(0, Math.min(limit, 200));
  }

  findJob(id) {
    return this.JOBS.find((j) => j.id === id);
  }

  retryJob(id) {
    const job = this.findJob(id);
    if (!job) return { error: 'unknown job: ' + id };
    if (job.status === 'queued' || job.status === 'running') {
      return { job, skipped: true };
    }
    // 原地重跑：同一条记录直接更新状态（failed → queued → running…），不再残留旧 failed 记录
    const prev = job.status;
    console.log(`[keepit] job ${job.id} re-queued in place (was ${prev})`);
    this._requeue(job);
    return { job, retried: true, retriedFrom: id };
  }
}

// ---------- clipboard sentinel watcher ----------
export async function watchClipboardLoop(cfg, doCloneFn) {
  let last = '';
  while (true) {
    await new Promise((r) => setTimeout(r, 500));
    let text = '';
    try {
      if (os.platform() === 'win32') {
        const r = await run('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], process.cwd());
        text = r.stdout;
      } else {
        const r = await run('pbpaste', [], process.cwd());
        text = r.stdout;
      }
    } catch { continue; }
    const m = text.match(/KEEPIT:\/\/clone\?(\S+)/);
    if (!m || text === last) continue;
    last = text;
    const params = new URLSearchParams(m[1]);
    const req = {
      workspace: params.get('workspace') || cfg.workspaces[0].id,
      category: params.get('category') || '',
      url: params.get('url') || '',
    };
    console.log('[keepit] clipboard sentinel →', req.url, '→', req.category);
    const res = await doCloneFn(req);
    console.log('[keepit] clipboard result:', JSON.stringify(res.body));
  }
}
