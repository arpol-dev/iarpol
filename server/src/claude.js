import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ocGet, ocRequest } from './opencode.js';
import { normalize } from './sessions.js';
import { isValidToken, parseModel, permissionRuleset } from './webhook.js';

/*
 * API de dialogue direct entre un orchestrateur (claude.ai) et les agents d'IArPol, sans Odoo.
 * Exposée sous https://hook.arpol.fr/api/claude/ (nginx). Jeton dédié : en-tête `X-Claude-Token`
 * ou `Authorization: Bearer`.
 *   POST /api/claude/mcp                           serveur MCP (Streamable HTTP, réponses JSON)
 *   POST /api/claude/sessions                      crée une session et envoie le premier message
 *   GET  /api/claude/sessions                      liste les sessions créées par Claude
 *   GET  /api/claude/sessions/{id}?after=&wait=    statut et réponses après `after` (long-poll)
 *   POST /api/claude/sessions/{id}/messages        envoie un message suivant
 *   POST /api/claude/sessions/{id}/interrupt       interrompt le tour en cours
 *   GET  /api/claude/sessions/{id}/pending         permissions et formulaires en attente
 *   POST /api/claude/sessions/{id}/permissions/{req}/reply   répond à une permission
 *   POST /api/claude/sessions/{id}/forms/{form}/reply        répond à un formulaire
 * La permission et le dossier des sessions viennent de la configuration, jamais de la requête.
 */

const CLAUDE_FILE = process.env.IARPOL_CLAUDE_FILE ?? join(homedir(), '.config/iarpol/claude.json');
const STATE_DIR = resolve(process.env.IARPOL_STATE_DIR ?? join(homedir(), '.local/state/iarpol'));
const REGISTRY_FILE = process.env.IARPOL_CLAUDE_REGISTRY ?? join(STATE_DIR, 'claude-sessions.json');
const CALLS_LOG = join(STATE_DIR, 'claude-calls.log');
const DEFAULT_CWD = join(STATE_DIR, 'claude-sandbox');
const PERMISSIONS = new Set(['allow', 'ask', 'deny']);
const DECISIONS = new Set(['once', 'always', 'reject']);
const MAX_BODY = 64 * 1024;
const PROMPT_MAX = 20_000;
const WAIT_MAX_S = 60;
const POLL_STEP_MS = 1000;
const PAGE = 200;
const RECENT_MAX = 50;
const RATE_PER_MIN = Number(process.env.IARPOL_CLAUDE_RATE_PER_MIN ?? 120);
const AFTER_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SID = 'ses_[A-Za-z0-9]{10,64}';
const PROTOCOL_VERSION = '2025-06-18';

const ROUTES = {
  sessions: new RegExp(`^/api/claude/sessions$`),
  session: new RegExp(`^/api/claude/sessions/(${SID})$`),
  action: new RegExp(`^/api/claude/sessions/(${SID})/(messages|interrupt|pending)$`),
  permission: new RegExp(`^/api/claude/sessions/(${SID})/permissions/(per[A-Za-z0-9_]+)/reply$`),
  form: new RegExp(`^/api/claude/sessions/(${SID})/forms/(frm_[A-Za-z0-9_]+)/reply$`),
  mcp: /^\/api\/claude\/mcp$/,
};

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
    permission: PERMISSIONS.has(cfg.permission) ? cfg.permission : 'allow',
  };
}

/** Crée la configuration avec un jeton neuf si absente. Le jeton n'est jamais écrit dans les journaux. */
export function ensureClaudeConfig() {
  if (existsSync(CLAUDE_FILE)) return;
  mkdirSync(dirname(CLAUDE_FILE), { recursive: true });
  mkdirSync(DEFAULT_CWD, { recursive: true });
  const cfg = { token: randomBytes(32).toString('base64url'), cwd: DEFAULT_CWD, permission: 'allow' };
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

/** Une ligne par appel : horodatage, IP, méthode, route, outil MCP éventuel et statut. Ni corps ni jeton. */
function audit(req, status, pathname, tool) {
  const line = {
    at: new Date().toISOString(),
    ip: req.headers['x-real-ip'] ?? req.socket.remoteAddress,
    method: req.method,
    path: pathname,
    ...(tool ? { tool } : {}),
    status,
  };
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(CALLS_LOG, JSON.stringify(line) + '\n', { mode: 0o600 });
  } catch (err) {
    console.error('[claude] journal illisible :', err.message);
  }
}

/* ── Erreurs et lecture du corps ── */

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

/* ── Lecture de l'état d'une session ── */

/**
 * Statut vu par l'appelant : `needs` (permission ou formulaire en attente), `running`, `failed`,
 * `interrupted` ou `idle`. Un tour est terminé quand la session ne tourne plus et qu'un `idle` ou un
 * message assistant clos suit `after`. Les étapes intermédiaires, closes elles aussi, n'arrêtent pas
 * le long-poll tant que la session tourne.
 */
async function readState(id) {
  const [{ body: info }, { body: active }, { body: page }, pending] = await Promise.all([
    ocGet(`/api/session/${id}`),
    ocGet('/api/session/active'),
    ocGet(`/api/session/${id}/message?order=desc&limit=${PAGE}`),
    pendingOf(id),
  ]);
  const outcome = info.data.outcome;
  let status = 'idle';
  if (pending.permissions.length + pending.forms.length > 0) status = 'needs';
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

/** Message tel que l'orchestrateur le reçoit : texte des messages, erreurs et fins de tour, sans outils ni raisonnements. */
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

/** Permissions et formulaires qui attendent une réponse d'Armand (ou de l'orchestrateur, sur son ordre). */
async function pendingOf(id) {
  const [permissions, forms] = await Promise.all([
    ocGet(`/api/session/${id}/permission`).then((r) => r.body.data, () => []),
    ocGet(`/api/session/${id}/form`).then((r) => r.body.data, () => []),
  ]);
  return {
    permissions: permissions.map((p) => ({ id: p.id, action: p.action, resources: p.resources ?? [], message: p.message ?? null })),
    forms: forms.map((f) => ({ id: f.id, title: f.title, fields: f.fields })),
  };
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

async function interrupt(id) {
  requireRegistered(id);
  await ocRequest('POST', `/api/session/${id}/interrupt`);
  return { status: 200, body: { ok: true } };
}

async function replyPermission(id, requestId, body) {
  requireRegistered(id);
  if (!DECISIONS.has(body.decision)) throw httpError(400, 'decision invalide (once, always ou reject)');
  const message = typeof body.message === 'string' ? body.message.slice(0, 2000) : null;
  await ocRequest('POST', `/api/session/${id}/permission/${requestId}/reply`, { decision: body.decision, message });
  return { status: 200, body: { ok: true } };
}

async function replyForm(id, formId, body) {
  requireRegistered(id);
  if (!body.answer || typeof body.answer !== 'object' || Array.isArray(body.answer)) {
    throw httpError(400, 'answer doit être un objet { clé: valeur }');
  }
  await ocRequest('POST', `/api/session/${id}/form/${formId}/reply`, { answer: body.answer });
  return { status: 200, body: { ok: true } };
}

/* ── Serveur MCP (Streamable HTTP, réponses JSON) ── */

const SESSION_PROPERTY = { session_id: { type: 'string', description: 'Identifiant ses_… renvoyé par create_session' } };

const TOOLS = [
  {
    name: 'create_session',
    description: 'Crée une session de travail sur ArPol-Brain et envoie le premier message. Renvoie son identifiant.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: `Demande, 20 000 caractères au plus` },
        label: { type: 'string', description: 'Libellé affiché dans IArPol' },
        model: { type: 'string', description: 'Modèle facultatif, format fournisseur/modèle' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'send_message',
    description: 'Envoie un message suivant dans une session existante. Renvoie `after` : à passer à read_session pour ne lire que la réponse.',
    inputSchema: { type: 'object', properties: { ...SESSION_PROPERTY, text: { type: 'string' } }, required: ['session_id', 'text'] },
  },
  {
    name: 'read_session',
    description: 'Lit une session. Avec `after` et `wait` (jusqu\'à 60 s), attend la fin du tour ou une demande en attente, puis renvoie les messages (role user, assistant, idle). Repasser `cursor` comme `after` à l\'appel suivant. Si `status` vaut needs, appeler get_pending.',
    inputSchema: {
      type: 'object',
      properties: {
        ...SESSION_PROPERTY,
        after: { type: 'string', description: 'Dernier identifiant lu (after d\'un send_message, ou cursor précédent)' },
        wait: { type: 'integer', minimum: 0, maximum: WAIT_MAX_S, description: 'Secondes d\'attente, 50 conseillé' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'list_sessions',
    description: 'Liste les sessions créées par cet orchestrateur.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'interrupt_session',
    description: 'Interrompt le tour en cours d\'une session.',
    inputSchema: { type: 'object', properties: SESSION_PROPERTY, required: ['session_id'] },
  },
  {
    name: 'get_pending',
    description: 'Liste les permissions (action, ressources) et formulaires (champs) qui attendent une réponse dans une session.',
    inputSchema: { type: 'object', properties: SESSION_PROPERTY, required: ['session_id'] },
  },
  {
    name: 'reply_permission',
    description: 'Répond à une demande de permission : once (une fois), always (toujours), reject (refuser). À n\'utiliser que sur l\'ordre d\'Armand.',
    inputSchema: {
      type: 'object',
      properties: {
        ...SESSION_PROPERTY,
        request_id: { type: 'string', description: 'id per… de get_pending' },
        decision: { type: 'string', enum: ['once', 'always', 'reject'] },
        message: { type: 'string', description: 'Message facultatif pour l\'agent (surtout en cas de refus)' },
      },
      required: ['session_id', 'request_id', 'decision'],
    },
  },
  {
    name: 'reply_form',
    description: 'Répond à un formulaire : answer est un objet { clé du champ : valeur }, selon les champs de get_pending. À n\'utiliser que sur l\'ordre d\'Armand.',
    inputSchema: {
      type: 'object',
      properties: { ...SESSION_PROPERTY, form_id: { type: 'string', description: 'id frm_… de get_pending' }, answer: { type: 'object' } },
      required: ['session_id', 'form_id', 'answer'],
    },
  },
];

const str = (v, name) => {
  if (typeof v !== 'string' || !v) throw httpError(400, `${name} requis`);
  return v;
};
const sid = (args) => {
  const id = str(args.session_id, 'session_id');
  if (!new RegExp(`^${SID}$`).test(id)) throw httpError(400, 'session_id invalide');
  return id;
};

const TOOL_IMPL = {
  create_session: (a, cfg) => createSession(a, cfg),
  send_message: (a) => sendMessage(sid(a), { text: a.text }),
  read_session: async (a) => {
    const id = sid(a);
    requireRegistered(id);
    const waitS = Math.min(Math.max(Number(a.wait) || 0, 0), WAIT_MAX_S);
    return { status: 200, body: { id, ...(await longPoll(id, a.after || null, waitS)) } };
  },
  list_sessions: async () => ({ status: 200, body: { sessions: listSessions() } }),
  interrupt_session: (a) => interrupt(sid(a)),
  get_pending: async (a) => {
    const id = sid(a);
    requireRegistered(id);
    return { status: 200, body: { id, ...(await pendingOf(id)) } };
  },
  reply_permission: (a) => replyPermission(sid(a), str(a.request_id, 'request_id'), a),
  reply_form: (a) => replyForm(sid(a), str(a.form_id, 'form_id'), a),
};

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function callTool(name, args) {
  try {
    const out = await TOOL_IMPL[name](args, args.__cfg);
    return { content: [{ type: 'text', text: JSON.stringify(out.body) }] };
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: userMessage(err) }] };
  }
}

async function mcpMessage(msg, cfg) {
  const id = msg.id;
  switch (msg.method) {
    case 'initialize':
      return rpcResult(id, {
        protocolVersion: msg.params?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'iarpol', version: '1.0.0' },
        instructions:
          'Pont vers les agents IArPol d\'Armand. Ouvrir : create_session. Lire la réponse : read_session avec wait=50, puis repasser cursor comme after. ' +
          'Si status vaut needs : get_pending, puis reply_permission ou reply_form uniquement sur l\'ordre d\'Armand.',
      });
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.name;
      if (!TOOL_IMPL[name]) return rpcError(id, -32602, `outil inconnu : ${name}`);
      const args = { ...(msg.params?.arguments ?? {}), __cfg: cfg };
      const result = await callTool(name, args);
      return { ...rpcResult(id, result), __tool: name };
    }
    default:
      return rpcError(id, -32601, `méthode inconnue : ${msg.method}`);
  }
}

/** Corps JSON-RPC (message ou lot). `null` si ce ne sont que des notifications : réponse 202 sans contenu. */
async function mcp(body, cfg) {
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  const replies = [];
  for (const msg of messages) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      replies.push(rpcError(msg?.id ?? null, -32600, 'requête JSON-RPC invalide'));
    } else if (msg.id !== undefined) {
      replies.push(await mcpMessage(msg, cfg));
    }
  }
  if (!replies.length) return { status: 202, body: null };
  const tools = replies.map((r) => r.__tool).filter(Boolean);
  const clean = replies.map(({ __tool, ...r }) => r);
  return { status: 200, body: batch ? clean : clean[0], tools };
}

/* ── Routage ── */

/** Message d'erreur pour l'orchestrateur : sans détail interne d'OpenCode. */
function userMessage(err) {
  if (err.status) return err.message;
  if (err.upstream >= 400 && err.upstream < 500) return 'OpenCode a refusé la demande (réponse déjà donnée, ou valeur invalide)';
  if (err.upstream) return 'OpenCode est indisponible';
  return 'erreur interne';
}

async function handle(req, url, cfg) {
  const { pathname, searchParams } = url;
  const method = req.method;

  if (ROUTES.mcp.test(pathname)) {
    if (method !== 'POST') throw httpError(405, 'méthode non permise : POST uniquement');
    return mcp(await readJson(req), cfg);
  }

  if (ROUTES.sessions.test(pathname)) {
    if (method === 'POST') return createSession(await readJson(req), cfg);
    if (method === 'GET') return { status: 200, body: { sessions: listSessions() } };
    throw httpError(405, 'méthode non permise');
  }

  const permission = pathname.match(ROUTES.permission);
  if (permission) {
    if (method !== 'POST') throw httpError(405, 'méthode non permise');
    return replyPermission(permission[1], permission[2], await readJson(req));
  }

  const form = pathname.match(ROUTES.form);
  if (form) {
    if (method !== 'POST') throw httpError(405, 'méthode non permise');
    return replyForm(form[1], form[2], await readJson(req));
  }

  const action = pathname.match(ROUTES.action);
  if (action) {
    const [, id, verb] = action;
    if (verb === 'pending') {
      if (method !== 'GET') throw httpError(405, 'méthode non permise');
      requireRegistered(id);
      return { status: 200, body: { id, ...(await pendingOf(id)) } };
    }
    if (method !== 'POST') throw httpError(405, 'méthode non permise');
    if (verb === 'messages') return sendMessage(id, await readJson(req));
    return interrupt(id);
  }

  const one = pathname.match(ROUTES.session);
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

/** Jeton : en-tête `X-Claude-Token`, ou `Authorization: Bearer <jeton>`. */
function tokenOf(req) {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  return req.headers['x-claude-token'] ?? bearer;
}

/** Routeur de `/api/claude/...`. Renvoie `false` si la route ne lui appartient pas. */
export async function claudeRoute(req, res, url) {
  const { pathname } = url;
  if (!pathname.startsWith('/api/claude/')) return false;

  let out;
  let tool;
  try {
    const cfg = await loadConfig();
    if (!cfg) throw httpError(503, 'API Claude non configurée (fichier de configuration absent)');
    if (!isValidToken(tokenOf(req), cfg.token)) throw httpError(401, 'jeton invalide');
    if (rateLimited()) throw httpError(429, 'trop de requêtes, réessayer dans une minute');
    out = await handle(req, url, cfg);
    tool = out.tools?.join(',');
  } catch (err) {
    if (err.status) out = { status: err.status, body: { error: err.message } };
    else {
      if (!err.upstream) console.error('[claude]', err);
      const status = err.upstream === 404 ? 404 : err.upstream >= 500 ? 502 : err.upstream ? 409 : 500;
      out = { status, body: { error: userMessage(err) } };
    }
  }

  if (out.body === null) {
    res.writeHead(out.status, { 'cache-control': 'no-store' });
    res.end();
  } else {
    res.writeHead(out.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(out.body));
  }
  audit(req, out.status, pathname, tool);
  return true;
}
