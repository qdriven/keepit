/* KeepIt HTTP companion service — zero-dependency Node ≥ 18.
 *
 * Endpoints (all GET unless noted, JSON):
 *   GET /api/ping                       → { ok, version, workspaces, maxConcurrent }
 *   GET /api/workspaces                 → [{ id, name, dir, referencesExists }]
 *   GET /api/tree?workspace=<id>        → { categories: [{ category, leaf }] }
 *   GET /api/registry?workspace=        → { projects: [{ name, repo, path }] }
 *   GET /api/list?workspace=&category=  → { repos: [...] }
 *   POST /api/clone                     → body { workspace, category, url, name? }
 *                                        202 on enqueue; git runs in background
 *   GET /api/jobs                      → { jobs, running, maxConcurrent } recent records
 *   POST /api/retry                    → body { id } re-queues a failed clone record
 *   POST /api/cancel                   → body { id } cancel a queued (removed) or running
 *                                        (git process killed) job; status becomes cancelled
 *
 * 用户设置 (server/settings.json，插件卸载也不丢失):
 *   GET  /api/settings                 → { defaultWorkspaceId, topics, workspaces }
 *   POST /api/settings                 → body { defaultWorkspaceId? / topics? / workspaceDir? }
 *                                        立即写入 settings.json；workspaceDir 重启服务后生效
 *
 * 稍后读 (read later, collect article addresses locally, crawling left empty):
 *   GET  /api/collected                → { collected: [{ id, url, title, ... }] }
 *   POST /api/collect                  → body { url, title?, note?, source? }
 *                                        201 on record; crawling not implemented
 *   POST /api/collect/remove           → body { id } delete a collected entry
 *
 * clone-website (处理逻辑先留空, 计划后续实现):
 *   POST /api/clone-website            → body { workspace, url, name? }
 *                                        501 Not Implemented (placeholder)
 *
 * Flags (see parseConfig in core.mjs):
 *   --workspace <dir>      repeatable; default = cwd
 *   --port <n>             default 7420
 *   --token <secret>       require X-KeepIt-Token header on every request
 *   --watch-clipboard      poll clipboard for "KEEPIT://clone?..." sentinel
 *   --full                 disable --depth=1 shallow clone
 *   --no-pull              never auto-pull; refuse when dir exists
 *   --mirror URL           GitHub mirror prefix
 *   --proxy URL            git HTTP(S) proxy
 *   --retry N              auto-retries per job (default 3)
 *   --max-concurrent N     max parallel clone jobs (default 5)
 */
'use strict';

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import readline from 'node:readline/promises';

import {
  parseConfig, VERSION, DEFAULT_PORT, ORIGIN_ALLOW, TOKEN_HEADER,
  wsById, referencesRoot, expandHome,
  listCategories, listCategoryRepos, parseRegistry,
  addCollected, listCollected, removeCollected, doCloneWebsite, isHttpUrl,
  loadSettings, saveSettings, settingsTopics, validTopicName,
  KeepItCore,
} from './core.mjs';

const argv = process.argv.slice(2);
let cfg;
try {
  cfg = parseConfig(argv);
} catch (e) {
  console.error('[keepit] config error:', e.message);
  process.exit(1);
}

// ---------- 用户设置（server/settings.json，插件卸载也不丢失）----------
// 默认收集地址优先级: CLI/env/配置文件显式指定 > settings.json 的 workspaceDir > 默认（cwd 等）
const persistedSettings = loadSettings();
if (!cfg.workspaceExplicit && typeof persistedSettings.workspaceDir === 'string' && persistedSettings.workspaceDir.trim()) {
  const dir = path.resolve(expandHome(persistedSettings.workspaceDir.trim()));
  if (fs.existsSync(dir)) {
    cfg.workspaces = [{ id: 'ws0', name: path.basename(dir) || 'ws0', dir }];
  } else {
    console.error(`[keepit] settings.json 里的 workspaceDir 不存在，忽略: ${dir}`);
  }
}

// 首次启动时向用户确认默认收集地址与类别；交互终端逐项询问，后台启动则写入默认值
async function firstRunSettingsConfirm() {
  let s = loadSettings();
  if (s.confirmed) return s;
  const defTopics = settingsTopics(s);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    s = saveSettings({ confirmed: true, defaultWorkspaceId: s.defaultWorkspaceId || cfg.workspaces[0].id, topics: defTopics });
    console.log('[keepit] 首次启动（后台模式）: 默认设置已写入 server/settings.json，可随时在插件里修改');
    return s;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('\n[keepit] ── 首次启动 · 请确认默认收集设置（直接回车 = 接受默认）──');
    const wsIn = (await rl.question(`[keepit]   默认收集目录 [${cfg.workspaces[0].dir}]: `)).trim();
    const tpIn = (await rl.question(`[keepit]   类别 topics，逗号分隔 [${defTopics.join(',')}]: `)).trim();
    let wsId = cfg.workspaces[0].id;
    if (wsIn) {
      const dir = path.resolve(expandHome(wsIn));
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
      if (fs.existsSync(dir)) {
        cfg.workspaces = [{ id: 'ws0', name: path.basename(dir) || 'ws0', dir }];
        wsId = 'ws0';
        console.log(`[keepit]   ✓ 收集目录: ${dir}`);
      } else {
        console.log(`[keepit]   ✗ 目录创建失败，继续用默认: ${cfg.workspaces[0].dir}`);
      }
    }
    let topics = defTopics;
    if (tpIn) {
      const arr = [...new Set(tpIn.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean))];
      if (arr.length && arr.every(validTopicName)) topics = arr;
      else console.log('[keepit]   ✗ topics 格式无效（字母/数字/中划线/点），继续用默认');
    }
    s = saveSettings({ confirmed: true, defaultWorkspaceId: wsId, topics });
    console.log(`[keepit]   ✓ 已保存 server/settings.json（topics: ${topics.join(', ')}）`);
    console.log('[keepit]   之后可在插件里随时修改，改动保存在服务端（插件卸载不丢失）\n');
    return s;
  } catch {
    // 输入中断（如 stdin 提前关闭）：回落到默认设置，服务照常启动
    console.log('\n[keepit] 交互确认中断，使用默认设置启动');
    return saveSettings({ confirmed: true, defaultWorkspaceId: cfg.workspaces[0].id, topics: defTopics });
  } finally {
    rl.close();
  }
}

await firstRunSettingsConfirm();
const core = new KeepItCore(cfg);

// ---------- helpers ----------
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
function ok(res, obj) { send(res, 200, { ok: true, ...obj }); }
function fail(res, code, msg, extra) { send(res, code, { ok: false, error: msg, ...(extra || {}) }); }

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------- clipboard sentinel watcher ----------
async function watchClipboardLoop() {
  const { run } = await import('./core.mjs');
  const os = await import('node:os');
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
    const job = core.enqueueClone(req);
    console.log('[keepit] clipboard enqueued:', job.id);
  }
}

// ---------- http server ----------
const server = http.createServer(async (req, res) => {
  if (cfg.token) {
    if (req.headers[TOKEN_HEADER] !== cfg.token) return fail(res, 401, 'bad token');
  }
  const origin = req.headers.origin || '';
  if (origin && ![...ORIGIN_ALLOW].some((p) => origin.startsWith(p))) {
    return fail(res, 403, 'origin not allowed');
  }
  const u = new URL(req.url, 'http://127.0.0.1');
  const q = u.searchParams;

  try {
    if (u.pathname === '/api/ping') {
      return ok(res, {
        version: VERSION,
        workspaces: cfg.workspaces.map((w) => ({ id: w.id, name: w.name, dir: w.dir })),
        maxConcurrent: cfg.maxConcurrent,
      });
    }
    if (u.pathname === '/api/workspaces') {
      return ok(res, {
        workspaces: cfg.workspaces.map((w) => ({
          id: w.id, name: w.name, dir: w.dir,
          referencesExists: fs.existsSync(referencesRoot(w)),
        })),
      });
    }
    if (u.pathname === '/api/tree') {
      const ws = wsById(cfg.workspaces, q.get('workspace'));
      return ok(res, { categories: listCategories(ws) });
    }
    if (u.pathname === '/api/registry') {
      const ws = wsById(cfg.workspaces, q.get('workspace'));
      const file = path.join(ws.dir, 'registry_references.yaml');
      if (!fs.existsSync(file)) return ok(res, { projects: [], missing: true });
      return ok(res, { projects: parseRegistry(fs.readFileSync(file, 'utf8')) });
    }
    if (u.pathname === '/api/list') {
      const ws = wsById(cfg.workspaces, q.get('workspace'));
      const list = listCategoryRepos(ws, q.get('category') || '');
      if (list === null) return fail(res, 400, 'invalid category');
      return ok(res, { repos: list });
    }
    if (u.pathname === '/api/clone' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return fail(res, 400, 'bad json'); }
      if (typeof body.url !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\.git)?$/i.test(body.url)) {
        return fail(res, 400, 'url must be an https github repo url');
      }
      if (typeof body.category !== 'string' || /[\\]|\.\.|^\/|^$|[\x00-\x1f]/.test(body.category)) {
        return fail(res, 400, 'invalid category (single relative path, no .. or backslash)');
      }
      const job = core.enqueueClone(body);
      if (job.error) return fail(res, 400, job.error);
      if (job.duplicate) return ok(res, { duplicate: true, job: { id: job.job.id, status: job.job.status, path: job.job.path } });
      return send(res, 202, { ok: true, queued: true, job: { id: job.id, status: job.status, path: job.path } });
    }
    if (u.pathname === '/api/jobs') {
      const limit = Math.min(Number(q.get('limit')) || 50, 200);
      return ok(res, {
        jobs: core.getJobs(limit),
        running: core.running.size,
        maxConcurrent: cfg.maxConcurrent,
      });
    }
    if (u.pathname === '/api/retry' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return fail(res, 400, 'bad json'); }
      const r = core.retryJob(body.id);
      if (r.error) return fail(res, 404, r.error);
      if (r.skipped) return ok(res, { job: { id: r.job.id, status: r.job.status }, skipped: true });
      return send(res, 202, { ok: true, queued: true, job: { id: r.job.id, status: r.job.status, retriedFrom: body.id } });
    }
    if (u.pathname === '/api/cancel' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return fail(res, 400, 'bad json'); }
      const r = core.cancelJob(body.id);
      if (r.error) return fail(res, 404, r.error);
      if (r.skipped) return ok(res, { job: { id: r.job.id, status: r.job.status }, skipped: true });
      return ok(res, { job: { id: r.job.id, status: r.job.status }, cancelled: !r.cancelling, cancelling: Boolean(r.cancelling) });
    }
    // ---------- 用户设置（server/settings.json，插件卸载不丢失）----------
    if (u.pathname === '/api/settings' && req.method === 'GET') {
      const s = loadSettings();
      return ok(res, {
        defaultWorkspaceId: s.defaultWorkspaceId || cfg.workspaces[0].id,
        topics: settingsTopics(s),
        workspaces: cfg.workspaces.map((w) => ({ id: w.id, name: w.name, dir: w.dir })),
      });
    }
    if (u.pathname === '/api/settings' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return fail(res, 400, 'bad json'); }
      const patch = {};
      let restartHint = false;
      if (body.defaultWorkspaceId != null) {
        if (!cfg.workspaces.some((w) => w.id === body.defaultWorkspaceId)) return fail(res, 400, 'unknown workspace: ' + body.defaultWorkspaceId);
        patch.defaultWorkspaceId = body.defaultWorkspaceId;
      }
      if (body.topics != null) {
        if (!Array.isArray(body.topics)) return fail(res, 400, 'topics must be an array of strings');
        const arr = [...new Set(body.topics.map((t) => String(t).trim()).filter(Boolean))];
        if (!arr.length || !arr.every(validTopicName)) return fail(res, 400, 'invalid topic name (letters/digits/dash/dot, no spaces, ≤40 chars)');
        patch.topics = arr;
      }
      if (body.workspaceDir != null) {
        const dir = path.resolve(expandHome(String(body.workspaceDir).trim()));
        if (!dir || dir === path.parse(dir).root) return fail(res, 400, 'invalid workspaceDir');
        patch.workspaceDir = dir;
        restartHint = true;
      }
      if (!Object.keys(patch).length) return fail(res, 400, 'nothing to update (defaultWorkspaceId / topics / workspaceDir)');
      const next = saveSettings(patch);
      if (patch.topics != null) console.log(`[keepit] settings: topics → [${patch.topics.join(', ')}]`);
      if (patch.defaultWorkspaceId != null) console.log(`[keepit] settings: defaultWorkspaceId → ${patch.defaultWorkspaceId}`);
      if (patch.workspaceDir != null) console.log(`[keepit] settings: workspaceDir → ${patch.workspaceDir} (重启后生效: scripts/service.sh restart)`);
      return ok(res, {
        settings: next,
        ...(restartHint ? { restartHint: 'workspaceDir 已保存，重启服务后生效: scripts/service.sh restart' } : {}),
      });
    }
    // ---------- 稍后读 & 克隆网站记录 (统一存入 collected.json, category: collection | clone) ----------
    if (u.pathname === '/api/collected') {
      const cat = q.get('category') || q.get('type') || null;
      return ok(res, { collected: listCollected(cfg, cat) });
    }
    if (u.pathname === '/api/collect' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return fail(res, 400, 'bad json'); }
      const r = addCollected(cfg, { ...body, category: body.category || body.type || 'collection' });
      if (r.code === 409) return send(res, 409, { ok: false, error: r.error, entry: r.entry });
      if (r.code !== 200) return fail(res, r.code, r.error);
      return send(res, 201, { ok: true, collected: r.entry });
    }
    if (u.pathname === '/api/collect/remove' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return fail(res, 400, 'bad json'); }
      const r = removeCollected(cfg, body.id);
      if (r.code !== 200) return fail(res, r.code, r.error);
      return ok(res, { removed: r.entry });
    }
    if (u.pathname === '/api/clone-website' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return fail(res, 400, 'bad json'); }
      if (!isHttpUrl(body.url)) return fail(res, 400, 'url must be an http(s) address');
      const r = doCloneWebsite(cfg, body);
      return send(res, r.code, r.body);
    }
    return fail(res, 404, 'not found: ' + u.pathname);
  } catch (e) {
    return fail(res, 500, 'server error: ' + e.message);
  }
});

server.on('error', (e) => {
  console.error('[keepit] server error:', e.message);
  process.exit(1);
});

server.listen(cfg.port, '127.0.0.1', () => {
  console.log(`[keepit] v${VERSION} listening on http://127.0.0.1:${cfg.port}`);
  if (cfg.loadedConfigFile) console.log(`[keepit]   config: ${cfg.loadedConfigFile}`);
  for (const w of cfg.workspaces) console.log(`[keepit]   workspace ${w.id}: ${w.dir}`);
  console.log(`[keepit]   默认设置 server/settings.json → 默认地址 ${loadSettings().defaultWorkspaceId || cfg.workspaces[0].id} · topics [${settingsTopics().join(', ')}]（插件里可随时修改）`);
  if (cfg.token) console.log('[keepit]   token auth enabled');
  if (cfg.watchClipboard) console.log('[keepit]   clipboard sentinel watching (KEEPIT://clone?...)');
  if (cfg.mirror) console.log('[keepit]   mirror: ' + cfg.mirror);
  if (cfg.proxy) console.log('[keepit]   proxy: ' + cfg.proxy);
  console.log(`[keepit]   max concurrent clones: ${cfg.maxConcurrent}, git shallow: ${cfg.full ? 'full' : '--depth=1'}, retries: ${cfg.retry}`);
});

if (cfg.watchClipboard) watchClipboardLoop().catch((e) => console.error('[keepit] clipboard watcher crashed:', e));
