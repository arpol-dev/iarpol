import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ocGet, ocRequest } from './opencode.js';
import { httpError, registeredSessions, registerSession, unregisterSession } from './registry.js';
import { normalize } from './sessions.js';
import { isValidToken, parseModel, permissionRuleset } from './webhook.js';

/*
 * API de dialogue direct entre un orchestrateur (claude.ai) et les agents d'IArPol, sans Odoo.
 * Exposée sous https://hook.arpol.fr/api/claude/ (nginx). Jeton dédié : en-tête `X-Claude-Token`
 * ou `Authorization: Bearer`.
 *   POST /api/claude/mcp                           serveur MCP (Streamable HTTP, réponses JSON)
 *   POST /api/claude/sessions                      crée une session et envoie le premier message
 *   GET  /api/claude/sessions?limit=&search=&include_archived=&include_subagents=
 *                                                  liste les sessions ouvertes d'OpenCode, quelle que soit leur origine
 *   GET  /api/claude/sessions/{id}?after=&wait=    statut et réponses après `after` (long-poll)
 *   POST /api/claude/sessions/{id}/messages        envoie un message suivant
 *   POST /api/claude/sessions/{id}/interrupt       interrompt le tour en cours
 *   GET  /api/claude/sessions/{id}/pending         permissions et formulaires en attente
 *   POST /api/claude/sessions/{id}/permissions/{req}/reply   répond à une permission
 *   POST /api/claude/sessions/{id}/forms/{form}/reply        répond à un formulaire
 * La permission et le dossier des sessions créées viennent de la configuration, jamais de la requête.
 * Rangement (MCP seulement, volontairement absent du REST) : archive_session (réversible) et
 * delete_session (définitif, `confirm: true`), une session précise à la fois, jamais une session qui
 * tourne ou attend une réponse (ni dont un sous-agent tourne ou attend : la suppression emporte les filles).
 * Toute session existante d'OpenCode est lisible et pilotable (TUI, bureau, Odoo, claude.ai) ; le
 * registre (registry.js) n'apporte que l'origine et le libellé des sessions créées par IArPol.
 */

const CLAUDE_FILE = process.env.IARPOL_CLAUDE_FILE ?? join(homedir(), '.config/iarpol/claude.json');
const STATE_DIR = resolve(process.env.IARPOL_STATE_DIR ?? join(homedir(), '.local/state/iarpol'));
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
const LIST_DEFAULT = 50;
const LIST_CAP = 200;
const LIST_PAGE = 100;
const LIST_PAGES_MAX = 10;
const DESCENDANTS_MAX = 50;
const SEARCH_MAX = 100;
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

/* ── Journal des appels et limitation de débit (en mémoire, par minute) ── */

const recentCalls = [];

function rateLimited() {
  const now = Date.now();
  while (recentCalls.length && recentCalls[0] < now - 60_000) recentCalls.shift();
  if (recentCalls.length >= RATE_PER_MIN) return true;
  recentCalls.push(now);
  return false;
}

/** Une ligne par appel : horodatage, IP, méthode, route, outil MCP éventuel, session visée (`target`, `title`) pour un rangement, et statut. Ni corps ni jeton. */
function audit(req, status, pathname, tool, target) {
  const line = {
    at: new Date().toISOString(),
    ip: req.headers['x-real-ip'] ?? req.socket.remoteAddress,
    method: req.method,
    path: pathname,
    ...(tool ? { tool } : {}),
    ...(target ?? {}),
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

/* ── Accès aux sessions ── */

/**
 * Session d'OpenCode, qu'elle ait été créée par IArPol, par Odoo ou ouverte ailleurs (TUI, bureau).
 * 404 si elle n'existe pas. Renvoie son `Session.Info`.
 */
async function requireSession(id) {
  try {
    return (await ocGet(`/api/session/${id}`)).body.data;
  } catch (err) {
    if (err.upstream === 404) throw httpError(404, 'session inconnue');
    throw err;
  }
}

/**
 * Statut d'une session : `needs` (permission ou formulaire en attente), `running`, `failed` ou
 * `interrupted` (issue du dernier tour, persistante jusqu'à la relance), sinon `idle`.
 */
function statusOf(id, info, active, pending) {
  if (pending.permissions.length + pending.forms.length > 0) return 'needs';
  if (active?.[id]) return 'running';
  if (info.outcome === 'failed') return 'failed';
  if (info.outcome === 'interrupted') return 'interrupted';
  return 'idle';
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
  return {
    status: statusOf(id, info.data, active.data, pending),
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

  const entry = {
    origin: 'claude',
    label: sessionLabel,
    model: modelRef ? `${modelRef.providerID}/${modelRef.id}` : null,
    permission: cfg.permission,
    created: new Date().toISOString(),
  };
  registerSession(id, entry);
  return { status: 201, body: { id, label: sessionLabel, model: entry.model, permission: cfg.permission } };
}

async function sendMessage(id, body) {
  const info = await requireSession(id);
  const { text } = body;
  if (typeof text !== 'string' || !text.trim() || text.length > PROMPT_MAX) {
    throw httpError(400, `texte vide ou trop long (${PROMPT_MAX} caractères au plus)`);
  }
  if (info.time?.archived) throw httpError(409, 'session clôturée');
  // Dernier message avant l'envoi : `after` de la lecture qui suivra, pour ne recevoir que la réponse.
  const { body: last } = await ocGet(`/api/session/${id}/message?order=desc&limit=1`);
  await ocRequest('POST', `/api/session/${id}/prompt`, { text });
  return { status: 202, body: { ok: true, after: last.data[0]?.id ?? null } };
}

const isTrue = (v) => v === true || v === 'true' || v === '1';

/** Options de `list_sessions`, identiques en REST (chaînes de la requête) et en MCP (arguments de l'outil). */
function listOptions({ limit, search, include_archived: archived, include_subagents: subagents } = {}) {
  const n = Math.floor(Number(limit));
  return {
    limit: limit == null || limit === '' || !Number.isFinite(n) ? LIST_DEFAULT : Math.min(Math.max(n, 1), LIST_CAP),
    search: typeof search === 'string' ? search.trim().slice(0, SEARCH_MAX) : '',
    includeArchived: isTrue(archived),
    includeSubagents: isTrue(subagents),
  };
}

/** Sessions d'OpenCode, la plus récemment active d'abord, en suivant les pages jusqu'à `limit`. */
async function fetchSessions({ limit, search, includeArchived, includeSubagents }) {
  const found = [];
  let query = new URLSearchParams({ limit: String(Math.min(limit, LIST_PAGE)), order: 'desc' });
  if (!includeArchived) query.set('archived', 'false');
  if (!includeSubagents) query.set('parentID', 'null');
  if (search) query.set('search', search);
  for (let page = 0; page < LIST_PAGES_MAX && found.length < limit; page++) {
    const { body } = await ocGet(`/api/session?${query}`);
    if (!body.data.length) break;
    found.push(...body.data);
    // `cursor.next` est toujours présent : la fin se reconnaît à une page vide. Le curseur porte déjà les filtres.
    const next = body.cursor?.next;
    if (!next) break;
    query = new URLSearchParams({ cursor: next, limit: String(Math.min(limit - found.length, LIST_PAGE)) });
  }
  return found.slice(0, limit);
}

/** `fn` sur chaque élément, `width` appels simultanés au plus (chaque session coûte 2 requêtes à OpenCode). */
async function mapLimited(items, width, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  return out;
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

/**
 * Sessions ouvertes d'OpenCode, la plus récemment active d'abord, avec leur statut (cf. `statusOf`).
 * `origin` : `claude` (créée par claude.ai), `webhook` (lancée depuis Odoo), sinon `opencode`
 * (ouverte directement dans OpenCode ou lancée avant l'inscription au registre). Les sessions
 * archivées et les sous-agents n'y figurent que sur demande.
 */
async function listSessions(options) {
  const [infos, { body: active }] = await Promise.all([fetchSessions(options), ocGet('/api/session/active')]);
  const registry = registeredSessions();
  return mapLimited(infos, 8, async (info) => {
    const pending = await pendingOf(info.id);
    const meta = registry[info.id];
    return {
      id: info.id,
      title: info.title ?? null,
      origin: meta ? (meta.origin ?? 'claude') : 'opencode',
      label: meta?.label ?? null,
      model: meta?.model ?? null,
      permission: meta?.permission ?? null,
      directory: info.location?.directory ?? null,
      parentID: info.parentID ?? null,
      archived: Boolean(info.time?.archived),
      status: statusOf(info.id, info, active.data, pending),
      created: iso(info.time?.created),
      updated: iso(info.time?.updated),
    };
  });
}

/** Libellé du refus d'une session occupée, ou `null` si elle peut être rangée. */
function busyReason(status, own) {
  if (status === 'running') return own ? 'session en cours de travail : l\'interrompre d\'abord, ou attendre la fin du tour' : 'un sous-agent de cette session est en cours de travail';
  if (status === 'needs') return own ? 'session en attente d\'une réponse (permission ou formulaire) : y répondre d\'abord' : 'un sous-agent de cette session attend une réponse (permission ou formulaire)';
  return null;
}

/** Sous-sessions (sous-agents) d'une session, sur plusieurs niveaux, bornées par `DESCENDANTS_MAX`. */
async function descendantsOf(id) {
  const found = [];
  const queue = [id];
  while (queue.length && found.length < DESCENDANTS_MAX) {
    const parent = queue.shift();
    const { body } = await ocGet(`/api/session?parentID=${parent}&limit=${LIST_PAGE}`);
    for (const child of body.data) {
      found.push(child.id);
      queue.push(child.id);
    }
  }
  return found;
}

/**
 * Garde-fou commun à l'archivage et à la suppression : refuse (409) une session, ou une de ses
 * sous-sessions, qui tourne ou attend une réponse. Renvoie son `Session.Info`.
 */
async function requireRestingSession(id) {
  const info = await requireSession(id);
  const [{ body: active }, ...pendings] = await Promise.all([ocGet('/api/session/active'), pendingOf(id)]);
  const own = busyReason(statusOf(id, info, active.data, pendings[0]), true);
  if (own) throw httpError(409, own);
  for (const childId of await descendantsOf(id)) {
    const reason = busyReason(statusOf(childId, {}, active.data, await pendingOf(childId)), false);
    if (reason) throw httpError(409, reason);
  }
  return info;
}

/** Archive une session au repos (réversible : historique conservé, restaurable depuis OpenCode). */
async function archiveSession(id) {
  const info = await requireRestingSession(id);
  if (!info.time?.archived) await ocRequest('PATCH', `/api/session/${id}`, { archived: true });
  const title = info.title ?? null;
  return { status: 200, body: { id, title, archived: true }, target: { target: id, title } };
}

/** Supprime définitivement une session au repos, et ses sous-sessions. `confirm` doit valoir exactement `true`. */
async function deleteSession(id, confirm) {
  if (confirm !== true) throw httpError(400, 'confirm: true requis : suppression définitive, seulement sur l\'ordre exprès d\'Armand pour cette session');
  const info = await requireRestingSession(id);
  await ocRequest('DELETE', `/api/session/${id}`);
  unregisterSession(id);
  const title = info.title ?? null;
  return { status: 200, body: { id, title, deleted: true }, target: { target: id, title } };
}

async function interrupt(id) {
  await requireSession(id);
  await ocRequest('POST', `/api/session/${id}/interrupt`);
  return { status: 200, body: { ok: true } };
}

async function replyPermission(id, requestId, body) {
  await requireSession(id);
  if (!DECISIONS.has(body.decision)) throw httpError(400, 'decision invalide (once, always ou reject)');
  const message = typeof body.message === 'string' ? body.message.slice(0, 2000) : null;
  await ocRequest('POST', `/api/session/${id}/permission/${requestId}/reply`, { decision: body.decision, message });
  return { status: 200, body: { ok: true } };
}

async function replyForm(id, formId, body) {
  await requireSession(id);
  if (!body.answer || typeof body.answer !== 'object' || Array.isArray(body.answer)) {
    throw httpError(400, 'answer doit être un objet { clé: valeur }');
  }
  await ocRequest('POST', `/api/session/${id}/form/${formId}/reply`, { answer: body.answer });
  return { status: 200, body: { ok: true } };
}

/* ── Serveur MCP (Streamable HTTP, réponses JSON) ── */

const SESSION_PROPERTY = { session_id: { type: 'string', description: 'Identifiant ses_… renvoyé par create_session ou list_sessions' } };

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
    description: 'Envoie un message suivant dans une session existante (quelle que soit son origine). Si la session travaille déjà, le message est mis en file. Renvoie `after` : à passer à read_session pour ne lire que la réponse.',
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
    description:
      'Liste les sessions ouvertes sur ArPol-Brain, la plus récemment active d\'abord, quelle que soit leur origine : origin `claude` (créée ici), `webhook` (lancée depuis Odoo) ou `opencode` (ouverte directement dans OpenCode). ' +
      'Chaque session a un `title`, un `directory` et un `status` : needs (attend une réponse : get_pending), running (en cours), failed ou interrupted (issue du dernier tour), idle (au repos). ' +
      'Pour retrouver une session par son nom, passer `search` (extrait du titre).',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Extrait du titre, sans tenir compte de la casse' },
        limit: { type: 'integer', minimum: 1, maximum: LIST_CAP, description: `Nombre maximal de sessions (${LIST_DEFAULT} par défaut)` },
        include_archived: { type: 'boolean', description: 'Inclure les sessions archivées (lisibles, mais plus pilotables)' },
        include_subagents: { type: 'boolean', description: 'Inclure les sous-sessions des sous-agents' },
      },
    },
  },
  {
    name: 'interrupt_session',
    description: 'Interrompt le tour en cours d\'une session.',
    inputSchema: { type: 'object', properties: SESSION_PROPERTY, required: ['session_id'] },
  },
  {
    name: 'archive_session',
    description:
      'Archive une session terminée pour qu\'elle disparaisse de list_sessions (réversible : l\'historique est conservé et la session reste lisible avec include_archived). ' +
      'Refusée si la session, ou un de ses sous-agents, tourne (running) ou attend une réponse (needs). Une session précise à la fois, jamais en masse. Renvoie son titre pour contrôle.',
    inputSchema: { type: 'object', properties: SESSION_PROPERTY, required: ['session_id'] },
  },
  {
    name: 'delete_session',
    description:
      'SUPPRIME DÉFINITIVEMENT une session et ses sous-sessions : historique perdu, aucune récupération possible (pour ranger sans perdre, utiliser archive_session). ' +
      'À n\'utiliser que sur l\'ordre exprès d\'Armand pour une session précise, identifiée par son titre lu avec list_sessions : jamais de sa propre initiative, jamais pour « nettoyer » plusieurs sessions d\'un coup, jamais en bouclant sur une liste. ' +
      'Une seule session par appel ; confirm doit valoir true. Refusée si la session, ou un de ses sous-agents, tourne (running) ou attend une réponse (needs). Renvoie le titre de la session supprimée : le relire à Armand.',
    inputSchema: {
      type: 'object',
      properties: { ...SESSION_PROPERTY, confirm: { type: 'boolean', description: 'Doit valoir true : confirmation explicite d\'Armand pour cette session' } },
      required: ['session_id', 'confirm'],
    },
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
    await requireSession(id);
    const waitS = Math.min(Math.max(Number(a.wait) || 0, 0), WAIT_MAX_S);
    return { status: 200, body: { id, ...(await longPoll(id, a.after || null, waitS)) } };
  },
  list_sessions: async (a) => ({ status: 200, body: { sessions: await listSessions(listOptions(a)) } }),
  interrupt_session: (a) => interrupt(sid(a)),
  archive_session: (a) => archiveSession(sid(a)),
  delete_session: (a) => deleteSession(sid(a), a.confirm),
  get_pending: async (a) => {
    const id = sid(a);
    await requireSession(id);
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
    return { content: [{ type: 'text', text: JSON.stringify(out.body) }], __target: out.target };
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
          'Pont vers les agents IArPol d\'Armand. Retrouver une session existante (ouverte dans OpenCode, lancée depuis Odoo ou ici) : list_sessions, avec search pour filtrer par titre. Ouvrir : create_session. Lire la réponse : read_session avec wait=50, puis repasser cursor comme after. ' +
          'Si status vaut needs : get_pending, puis reply_permission ou reply_form uniquement sur l\'ordre d\'Armand. ' +
          'Ranger : archive_session (réversible) ; delete_session est définitif, une session précise à la fois, uniquement sur l\'ordre exprès d\'Armand.',
      });
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.name;
      if (!TOOL_IMPL[name]) return rpcError(id, -32602, `outil inconnu : ${name}`);
      const args = { ...(msg.params?.arguments ?? {}), __cfg: cfg };
      const { __target, ...result } = await callTool(name, args);
      return { ...rpcResult(id, result), __tool: name, __target };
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
  const target = replies.map((r) => r.__target).find(Boolean);
  const clean = replies.map(({ __tool, __target, ...r }) => r);
  return { status: 200, body: batch ? clean : clean[0], tools, target };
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
    if (method === 'GET') return { status: 200, body: { sessions: await listSessions(listOptions(Object.fromEntries(searchParams))) } };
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
      await requireSession(id);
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
    await requireSession(id);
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
  audit(req, out.status, pathname, tool, out.target);
  return true;
}
