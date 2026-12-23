import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ocGet, ocRequest } from './opencode.js';
import { normalize, SESSION_ID_RE } from './sessions.js';
import { isValidToken, parseModel, permissionRuleset } from './webhook.js';

/*
 * API de dialogue direct entre Claude (claude.ai) et les agents d'IArPol, sans passer par Odoo.
 * Exposée sous https://hook.arpol.fr/api/claude/ (nginx). Jeton dédié en en-tête `X-Claude-Token`.
 *   POST /api/claude/sessions                      crée une session et envoie le premier message
 *   GET  /api/claude/sessions                      liste les sessions créées par Claude
 *   GET  /api/claude/sessions/{id}?after=&wait=    statut et réponses après `after` (long-poll)
 *   POST /api/claude/sessions/{id}/messages        envoie un message suivant
 *   POST /api/claude/sessions/{id}/interrupt       interrompt le tour en cours
 * La permission et le dossier des sessions viennent de la configuration, jamais de la requête.
 */

const CLAUDE_FILE = process.env.IARPOL_CLAUDE_FILE ?? join(homedir(), '.config/iarpol/claude.json');
const STATE_DIR = resolve(process.env.IARPOL_STATE_DIR ?? join(homedir(), '.local/state/iarpol'));
const REGISTRY_FILE = process.env.IARPOL_CLAUDE_REGISTRY ?? join(STATE_DIR, 'claude-sessions.json');
const CALLS_LOG = join(STATE_DIR, 'claude-calls.log');
const DEFAULT_CWD = join(STATE_DIR, 'claude-sandbox');
const PERMISSIONS = new Set(['ask', 'allow', 'deny']);
const MAX_BODY = 64 * 1024;
const PROMPT_MAX = 20_000;
const WAIT_MAX_S = 60;
const POLL_STEP_MS = 1000;
const PAGE = 200;
const RECENT_MAX = 50;
const RATE_PER_MIN = Number(process.env.IARPOL_CLAUDE_RATE_PER_MIN ?? 120);
const AFTER_RE = /^[A-Za-z0-9_-]{1,80}$/;

const SESSIONS = /^\/api\/claude\/sessions$/;
const SESSION = /^\/api\/claude\/sessions\/(ses_[A-Za-z0-9]{10,64})$/;
const ACTION = /^\/api\/claude\/sessions\/(ses_[A-Za-z0-9]{10,64})\/(messages|interrupt)$/;

/** `{ token, cwd, permission }` depuis le fichier de configuration, ou `null` si absent. */
async function loadConfig() {
  let cfg;
  try {
    cfg = JSON.parse(await readFile(CLAUDE_FILE, 'utf8'));
  } catch {
    return null;
  }
  if (typeof cfg.token !== 'string' || !cfg.token) return null;
  return {
    token: cfg.token,
    cwd: typeof cfg.cwd === 'string' && cfg.cwd.startsWith('/') ? cfg.cwd : DEFAULT_CWD,
    permission: PERMISSIONS.has(cfg.permission) ? cfg.permission : 'ask',
  };
}

/** Crée la configuration avec un jeton neuf si absente. Le jeton n'est jamais écrit dans les journaux. */
export function ensureClaudeConfig() {
  if (existsSync(CLAUDE_FILE)) return;
  mkdirSync(dirname(CLAUDE_FILE), { recursive: true });
  mkdirSync(DEFAULT_CWD, { recursive: true });
  const cfg = { token: randomBytes(32).toString('base64url'), cwd: DEFAULT_CWD, permission: 'ask' };
  writeFileSync(CLAUDE_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  console.log(`[claude] configuration créée : ${CLAUDE_FILE} (jeton à transmettre par un canal sûr)`);
}

/* ── Registre des sessions créées par Claude : seules celles-ci sont accessibles ── */

function readRegistry() {
  try {
    return JSON.parse(readFileSync(REGISTRY_FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

function writeRegistry(registry) {
  mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${REGISTRY_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(registry, null, 2), { mode: 0o600 });
  renameSync(tmp, REGISTRY_FILE);
}

function requireRegistered(id) {
  const entry = readRegistry()[id];
  if (!entry) throw httpError(404, 'session inconnue');
  return entry;
}

/* ── Journal des appels et limitation de débit (en mémoire, par minute) ── */

const recentCalls = [];

function rateLimited() {
  const now = Date.now();
  while (recentCalls.length && recentCalls[0] < now - 60_000) recentCalls.shift();
  if (recentCalls.length >= RATE_PER_MIN) return true;
  recentCalls.push(now);
  return false;
}

/** Une ligne par appel : horodatage, IP, méthode, route et statut. Ni corps ni jeton. */
function audit(req, status, pathname) {
  const line = {
    at: new Date().toISOString(),
    ip: req.headers['x-real-ip'] ?? req.socket.remoteAddress,
    method: req.method,
    path: pathname,
    status,
  };
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(CALLS_LOG, JSON.stringify(line) + '\n', { mode: 0o600 });
  } catch (err) {
    console.error('[claude] journal illisible :', err.message);
  }
}

/* ── Lecture de l'état d'une session ── */

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw httpError(413, 'requête trop volumineuse');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw httpError(400, 'JSON invalide');
  }
}

/**
 * Statut vu par Claude : `needs` (permission ou formulaire en attente), `running`, `failed`,
 * `interrupted` ou `idle`. Un tour terminé se repère à son message `idle` ou à un message assistant
 * clos. Les étapes intermédiaires, closes elles aussi, n'arrêtent pas le long-poll tant que la
 * session tourne.
 */
async function readState(id) {
  const [{ body: info }, { body: active }, { body: page }, permissions, forms] = await Promise.all([
    ocGet(`/api/session/${id}`),
    ocGet('/api/session/active'),
    ocGet(`/api/session/${id}/message?order=desc&limit=${PAGE}`),
    ocGet(`/api/session/${id}/permission`).then((r) => r.body.data.length, () => 0),
    ocGet(`/api/session/${id}/form`).then((r) => r.body.data.length, () => 0),
  ]);
  const outcome = info.data.outcome;
  let status = 'idle';
  if (permissions + forms > 0) status = 'needs';
  else if (active.data?.[id]) status = 'running';
  else if (outcome === 'failed') status = 'failed';
  else if (outcome === 'interrupted') status = 'interrupted';
  return {
    status,
    archived: Boolean(info.data.time?.archived),
    raw: page.data.map(normalize).reverse(),
    truncated: page.data.length === PAGE,
  };
}

/** Message tel que Claude le reçoit : texte des messages, erreurs et fins de tour, sans outils ni raisonnements. */
function forClaude(m) {
  if (m.role === 'user') return { id: m.id, role: 'user', time: m.time, text: m.text };
  if (m.role === 'assistant' && (m.text || m.error)) {
    return { id: m.id, role: 'assistant', time: m.time, completed: m.completed, text: m.text, error: m.error?.message ?? null };
  }
  if (m.role === 'idle') return { id: m.id, role: 'idle', time: m.time, outcome: m.outcome, error: m.error?.message ?? null };
  return null;
}

async function sessionView(id, after) {
  const state = await readState(id);
  const index = after ? state.raw.findIndex((m) => m.id === after) : -1;
  const fresh = after ? (index < 0 ? state.raw : state.raw.slice(index + 1)) : state.raw.slice(-RECENT_MAX);
  const done = fresh.some((m) => m.role === 'idle' || (m.role === 'assistant' && m.completed));
  return {
    status: state.status,
    archived: state.archived,
    done,
    // À renvoyer comme `after` à l'appel suivant.
    cursor: state.raw.at(-1)?.id ?? after ?? null,
    truncated: state.truncated || (Boolean(after) && index < 0),
    messages: fresh.map(forClaude).filter(Boolean),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sans `wait` : état immédiat. Avec `wait` : attend une réponse terminée (après `after`, ou depuis le
 * début de la session si `after` est absent, ex. première réponse d'une session neuve), un besoin de
 * réponse, ou la fin du délai.
 */
async function longPoll(id, after, waitS) {
  const deadline = Date.now() + waitS * 1000;
  for (;;) {
    const view = await sessionView(id, after);
    if (waitS === 0 || view.status === 'needs' || (view.done && view.status !== 'running') || Date.now() >= deadline) {
      return view;
    }
    await sleep(POLL_STEP_MS);
  }
}

/* ── Actions ── */

async function createSession(body, cfg) {
  const { prompt, label, model } = body;
  if (body.permission !== undefined || body.permissionMode !== undefined || body.cwd !== undefined) {
    throw httpError(400, 'permission et dossier sont fixés par IArPol, pas par la requête');
  }
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > PROMPT_MAX) {
    throw httpError(400, `prompt requis (${PROMPT_MAX} caractères au plus)`);
  }
  const sessionLabel = typeof label === 'string' && label.trim() ? label.trim().slice(0, 120) : 'Claude';
  const modelRef = parseModel(model);
  mkdirSync(cfg.cwd, { recursive: true });

  const { body: created } = await ocRequest('POST', '/api/session', {
    title: `Claude · ${sessionLabel}`,
    location: { directory: cfg.cwd },
    ...(modelRef ? { model: modelRef } : {}),
    permissions: permissionRuleset(cfg.permission),
  });
  const id = created.data.id;

  try {
    await ocRequest('POST', `/api/session/${id}/prompt`, { text: prompt });
  } catch (err) {
    await ocRequest('DELETE', `/api/session/${id}`).catch(() => {});
    throw err;
  }

  const registry = readRegistry();
  registry[id] = {
    label: sessionLabel,
    model: modelRef ? `${modelRef.providerID}/${modelRef.id}` : null,
    permission: cfg.permission,
    created: new Date().toISOString(),
  };
  writeRegistry(registry);
  return { status: 201, body: { id, label: sessionLabel, model: registry[id].model, permission: cfg.permission } };
}

async function sendMessage(id, body) {
  requireRegistered(id);
  const { text } = body;
  if (typeof text !== 'string' || !text.trim() || text.length > PROMPT_MAX) {
    throw httpError(400, `texte vide ou trop long (${PROMPT_MAX} caractères au plus)`);
  }
  const { body: info } = await ocGet(`/api/session/${id}`);
  if (info.data.time?.archived) throw httpError(409, 'session clôturée');
  // Dernier message avant l'envoi : `after` de la lecture qui suivra, pour ne recevoir que la réponse.
  const { body: last } = await ocGet(`/api/session/${id}/message?order=desc&limit=1`);
  await ocRequest('POST', `/api/session/${id}/prompt`, { text });
  return { status: 202, body: { ok: true, after: last.data[0]?.id ?? null } };
}

function listSessions() {
  return Object.entries(readRegistry())
    .map(([id, entry]) => ({ id, ...entry }))
    .sort((a, b) => b.created.localeCompare(a.created));
}

async function handle(req, url, cfg) {
  const { pathname, searchParams } = url;
  const method = req.method;

  if (SESSIONS.test(pathname)) {
    if (method === 'POST') return createSession(await readJson(req), cfg);
    if (method === 'GET') return { status: 200, body: { sessions: listSessions() } };
    throw httpError(405, 'méthode non permise');
  }

  const action = pathname.match(ACTION);
  if (action) {
    if (method !== 'POST') throw httpError(405, 'méthode non permise');
    const [, id, verb] = action;
    if (verb === 'messages') return sendMessage(id, await readJson(req));
    requireRegistered(id);
    await ocRequest('POST', `/api/session/${id}/interrupt`);
    return { status: 200, body: { ok: true } };
  }

  const one = pathname.match(SESSION);
  if (one) {
    if (method !== 'GET') throw httpError(405, 'méthode non permise');
    const id = one[1];
    requireRegistered(id);
    const after = searchParams.get('after') || null;
    if (after && !AFTER_RE.test(after)) throw httpError(400, 'after invalide');
    const waitS = Math.min(Math.max(Number(searchParams.get('wait')) || 0, 0), WAIT_MAX_S);
    return { status: 200, body: { id, ...(await longPoll(id, after, waitS)) } };
  }

  throw httpError(404, 'inconnu');
}

/** Routeur de `/api/claude/...`. Renvoie `false` si la route ne lui appartient pas. */
export async function claudeRoute(req, res, url) {
  const { pathname } = url;
  if (!pathname.startsWith('/api/claude/')) return false;

  let out;
  try {
    const cfg = await loadConfig();
    if (!cfg) throw httpError(503, 'API Claude non configurée (fichier de configuration absent)');
    if (!isValidToken(req.headers['x-claude-token'], cfg.token)) throw httpError(401, 'jeton invalide');
    if (rateLimited()) throw httpError(429, 'trop de requêtes, réessayer dans une minute');
    out = await handle(req, url, cfg);
  } catch (err) {
    if (err.status) out = { status: err.status, body: { error: err.message } };
    else if (err.upstream === 404) out = { status: 404, body: { error: 'introuvable côté OpenCode' } };
    else {
      console.error('[claude]', err);
      out = err.upstream
        ? { status: 502, body: { error: 'OpenCode a refusé la requête' } }
        : { status: 500, body: { error: 'erreur interne' } };
    }
  }

  res.writeHead(out.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(out.body));
  audit(req, out.status, pathname);
  return true;
}
