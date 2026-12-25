import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Faux serveur OpenCode : répond aux routes utilisées par claude.js et simule un tour de réponse.
const dir = mkdtempSync(join(tmpdir(), 'iarpol-claude-'));
const cwd = join(dir, 'sandbox');
mkdirSync(cwd);
const TOKEN = 'jeton-claude-de-test';
const WEBHOOK_TOKEN = 'jeton-odoo-de-test';
const CLAUDE_FILE = join(dir, 'claude.json');
writeFileSync(CLAUDE_FILE, JSON.stringify({ token: TOKEN, cwd, permission: 'ask' }));
const WEBHOOK_FILE = join(dir, 'webhook.json');
writeFileSync(WEBHOOK_FILE, JSON.stringify({ token: WEBHOOK_TOKEN, allowedRoots: [dir], modelAliases: {} }));
process.env.IARPOL_WEBHOOK_FILE = WEBHOOK_FILE;
process.env.IARPOL_CLAUDE_FILE = CLAUDE_FILE;
process.env.IARPOL_STATE_DIR = dir;
process.env.IARPOL_CLAUDE_REGISTRY = join(dir, 'claude-sessions.json');
process.env.IARPOL_CLAUDE_RATE_PER_MIN = '100000';

const fake = { sessions: new Map(), active: new Set(), pending: new Map(), messages: new Map(), requests: [], replies: [], listCalls: [], pageSize: 100, n: 0 };
const view = (s) => ({ ...s, time: { ...s.time, archived: s.archived ? 1 : undefined } });
let rpcId = 0;
const rpc = (method, params) => ({ jsonrpc: '2.0', id: ++rpcId, method, params });
const call = (name, args) => rpc('tools/call', { name, arguments: args });
const toolResult = (reply) => {
  assert.ok(!reply.result.isError, reply.result.content?.[0]?.text);
  return JSON.parse(reply.result.content[0].text);
};
const nid = (prefix) => `${prefix}_${String(++fake.n).padStart(12, '0')}`;
let mockServer;
let iarpolServer;
let base;

function reply(id, text) {
  setTimeout(() => {
    const list = fake.messages.get(id);
    const now = Date.now();
    list.push({ id: nid('msg'), type: 'assistant', content: [{ type: 'text', text: `Reçu : ${text}` }], time: { created: now, completed: now }, agent: 'build', model: { id: 'claude-haiku-5-5' } });
    list.push({ id: nid('msg'), type: 'idle', outcome: 'succeeded', time: { created: now } });
    fake.active.delete(id);
    fake.sessions.get(id).outcome = 'succeeded';
  }, 300);
}

function startMock() {
  return new Promise((resolve) => {
    mockServer = createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      const payload = body ? JSON.parse(body) : undefined;
      fake.requests.push({ method: req.method, url: req.url, payload });
      const send = (status, data) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(data === undefined ? '' : JSON.stringify(data));
      };
      if (req.headers.authorization !== 'Basic ' + Buffer.from('opencode:mdp').toString('base64')) return send(401, {});
      const url = new URL(req.url, 'http://x');
      const answer = url.pathname.match(/^\/api\/session\/(ses_[A-Za-z0-9]+)\/(permission|form)\/([^/]+)\/reply$/);
      if (answer && req.method === 'POST') {
        fake.replies.push({ sid: answer[1], kind: answer[2], rid: answer[3], payload });
        if (answer[2] === 'permission') fake.pending.delete(answer[1]);
        return send(200, {});
      }
      if (req.method === 'POST' && url.pathname === '/api/session') {
        const id = nid('ses');
        const s = { id, title: payload.title, location: payload.location, permissions: payload.permissions, outcome: null, time: { created: Date.now(), updated: Date.now() }, archived: false };
        fake.sessions.set(id, s);
        fake.messages.set(id, []);
        return send(200, { data: s });
      }
      if (req.method === 'GET' && url.pathname === '/api/session/active') {
        return send(200, { data: Object.fromEntries([...fake.active].map((id) => [id, { type: 'running' }])) });
      }
      if (req.method === 'GET' && url.pathname === '/api/session') {
        // Comme OpenCode : le curseur porte les filtres, les autres filtres de la page suivante sont ignorés.
        const q = url.searchParams;
        const carried = q.has('cursor')
          ? JSON.parse(Buffer.from(q.get('cursor'), 'base64url').toString())
          : { offset: 0, archived: q.get('archived'), parentID: q.get('parentID'), search: q.get('search')?.toLowerCase() };
        const limit = Math.min(Number(q.get('limit') ?? 50), fake.pageSize);
        const all = [...fake.sessions.values()]
          .filter((s) => (carried.archived === 'false' ? !s.archived : carried.archived === 'true' ? s.archived : true))
          .filter((s) => (carried.parentID === 'null' ? !s.parentID : carried.parentID ? s.parentID === carried.parentID : true))
          .filter((s) => !carried.search || (s.title ?? '').toLowerCase().includes(carried.search))
          .sort((a, b) => b.time.updated - a.time.updated);
        const page = all.slice(carried.offset, carried.offset + limit);
        fake.listCalls.push(req.url);
        const next = Buffer.from(JSON.stringify({ ...carried, offset: carried.offset + page.length })).toString('base64url');
        return send(200, { data: page.map(view), cursor: { next } });
      }
      const m = url.pathname.match(/^\/api\/session\/(ses_[A-Za-z0-9]+)(\/[a-z]+)?$/);
      if (!m) return send(404, { error: 'inconnu' });
      const [, id, sub] = m;
      const s = fake.sessions.get(id);
      if (!s) return send(404, {});
      if (!sub && req.method === 'GET') return send(200, { data: view(s) });
      if (!sub && req.method === 'PATCH') { s.archived = Boolean(payload.archived); return send(204); }
      if (!sub && req.method === 'DELETE') {
        // Comme OpenCode : supprime aussi les sessions filles.
        for (const [childId, child] of fake.sessions) if (child.parentID === id) { fake.sessions.delete(childId); fake.messages.delete(childId); }
        fake.sessions.delete(id);
        fake.messages.delete(id);
        return send(204);
      }
      if (sub === '/message' && req.method === 'GET') return send(200, { data: [...fake.messages.get(id)].reverse(), cursor: {} });
      if (sub === '/permission' && req.method === 'GET') return send(200, { data: fake.pending.get(id) ?? [] });
      if (sub === '/form' && req.method === 'GET') return send(200, { data: [] });
      if (sub === '/prompt' && req.method === 'POST') {
        fake.messages.get(id).push({ id: nid('msg'), type: 'user', text: payload.text, time: { created: Date.now() }, files: [] });
        fake.active.add(id);
        reply(id, payload.text);
        return send(200, { ok: true });
      }
      if (sub === '/interrupt' && req.method === 'POST') { fake.active.delete(id); return send(200, { interrupted: true }); }
      send(404, { error: 'inconnu' });
    });
    mockServer.listen(0, '127.0.0.1', () => {
      const svc = join(dir, 'service.json');
      writeFileSync(svc, JSON.stringify({ url: `http://127.0.0.1:${mockServer.address().port}`, password: 'mdp', version: '2.1.4' }));
      process.env.OPENCODE_SERVICE_FILE = svc;
      resolve();
    });
  });
}

before(async () => {
  await startMock();
  const { claudeRoute } = await import('../src/claude.js');
  const { webhookRoute } = await import('../src/webhook.js');
  iarpolServer = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/webhook/') && (await webhookRoute(req, res, url.pathname))) return;
    if (!(await claudeRoute(req, res, url))) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => iarpolServer.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${iarpolServer.address().port}`;
});

after(() => {
  mockServer?.close();
  iarpolServer?.close();
  rmSync(dir, { recursive: true, force: true });
});

const api = (path, init = {}) =>
  fetch(base + path, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-claude-token': TOKEN, ...(init.headers ?? {}) },
  });

const create = (extra) => api('/api/claude/sessions', { method: 'POST', body: JSON.stringify({ prompt: 'Bonjour', label: 'Test', ...extra }) });

async function untilIdle(id) {
  for (let i = 0; i < 50; i++) {
    const state = await (await api(`/api/claude/sessions/${id}`)).json();
    if (state.status === 'idle') return state;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('session jamais revenue au repos');
}

test('refuse un jeton absent, faux, ou celui d’Odoo', async () => {
  assert.equal((await fetch(base + '/api/claude/sessions', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await api('/api/claude/sessions', { headers: { 'x-claude-token': 'nope' } })).status, 401);
  assert.equal((await api('/api/claude/sessions', { headers: { 'x-claude-token': WEBHOOK_TOKEN } })).status, 401);
});

test('crée une session dans le dossier configuré, permission ask, et refuse de la choisir', async () => {
  const res = await create();
  assert.equal(res.status, 201);
  const out = await res.json();
  assert.match(out.id, /^ses_/);
  assert.equal(out.permission, 'ask');
  const created = fake.requests.find((r) => r.method === 'POST' && r.url === '/api/session').payload;
  assert.deepEqual(created.location, { directory: cwd });
  assert.deepEqual(created.permissions, [{ action: '*', resource: '*', effect: 'ask' }]);
  assert.equal(created.title, 'Claude · Test');
  const registry = JSON.parse(readFileSync(join(dir, 'claude-sessions.json'), 'utf8'));
  assert.ok(registry[out.id]);
  assert.equal((await create({ permission: 'allow' })).status, 400);
  assert.equal((await create({ cwd: '/etc' })).status, 400);
  assert.equal((await create({ prompt: '' })).status, 400);
  assert.equal((await create({ prompt: 'x'.repeat(20_001) })).status, 400);
});

test('envoi d’un message suivant, puis lecture de la réponse avec after et wait', async () => {
  const { id } = await (await create()).json();
  await untilIdle(id);
  const sent = await api(`/api/claude/sessions/${id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Suite' }) });
  assert.equal(sent.status, 202);
  const { after } = await sent.json();
  assert.ok(after);
  const state = await (await api(`/api/claude/sessions/${id}?after=${after}&wait=10`)).json();
  assert.equal(state.done, true);
  assert.equal(state.status, 'idle');
  const reply = state.messages.find((m) => m.role === 'assistant');
  assert.equal(reply.text, 'Reçu : Suite');
  assert.ok(state.messages.some((m) => m.role === 'user' && m.text === 'Suite'));
  assert.ok(!state.messages.some((m) => m.text === 'Bonjour'));
  assert.ok(state.cursor);
});

test('sans wait : état immédiat, sans attendre ; sans after avec wait : première réponse', async () => {
  const { id } = await (await create()).json();
  const started = Date.now();
  const state = await (await api(`/api/claude/sessions/${id}`)).json();
  assert.ok(Date.now() - started < 2000);
  assert.equal(state.status, 'running');
  const first = await (await api(`/api/claude/sessions/${id}?wait=10`)).json();
  assert.equal(first.done, true);
  assert.equal(first.status, 'idle');
  assert.ok(first.messages.some((m) => m.role === 'assistant' && m.text === 'Reçu : Bonjour'));
});

test('une demande de permission en attente remonte immédiatement comme needs', async () => {
  const { id } = await (await create()).json();
  await untilIdle(id);
  fake.pending.set(id, [{ id: 'per_1' }]);
  try {
    const { after } = await (await api(`/api/claude/sessions/${id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Lance la commande' }) })).json();
    const started = Date.now();
    const state = await (await api(`/api/claude/sessions/${id}?after=${after}&wait=20`)).json();
    assert.equal(state.status, 'needs');
    assert.ok(Date.now() - started < 3000);
  } finally {
    fake.pending.delete(id);
  }
});

test('session lancée par le webhook (Odoo) : listée avec son statut, lue et pilotée depuis l’API Claude', async () => {
  const launched = await fetch(base + '/api/webhook/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-token': WEBHOOK_TOKEN },
    body: JSON.stringify({ cwd, prompt: 'Lancement depuis Odoo', label: 'Tâche Odoo', permission: 'ask' }),
  });
  assert.equal(launched.status, 200);
  const { name } = await launched.json();

  const list = await (await api('/api/claude/sessions')).json();
  const entry = list.sessions.find((s) => s.id === name);
  assert.ok(entry);
  assert.equal(entry.origin, 'webhook');
  assert.equal(entry.label, 'Tâche Odoo');
  assert.equal(entry.permission, 'ask');
  assert.equal(entry.status, 'running');

  const first = await (await api(`/api/claude/sessions/${name}?wait=10`)).json();
  assert.ok(first.messages.some((m) => m.role === 'assistant' && m.text === 'Reçu : Lancement depuis Odoo'));
  const idle = (await (await api('/api/claude/sessions')).json()).sessions.find((s) => s.id === name);
  assert.equal(idle.status, 'idle');

  const sent = await (await api(`/api/claude/sessions/${name}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Suite Odoo' }) })).json();
  const read = await (await api(`/api/claude/sessions/${name}?after=${sent.after}&wait=10`)).json();
  assert.ok(read.messages.some((m) => m.text === 'Reçu : Suite Odoo'));

  fake.pending.set(name, [{ id: 'per_odoo' }]);
  try {
    const needs = (await (await api('/api/claude/sessions')).json()).sessions.find((s) => s.id === name);
    assert.equal(needs.status, 'needs');
  } finally {
    fake.pending.delete(name);
  }
});

test('session clôturée : refus d’envoi ; session inconnue : 404', async () => {
  const { id } = await (await create()).json();
  await untilIdle(id);
  fake.sessions.get(id).archived = true;
  try {
    const archived = await api(`/api/claude/sessions/${id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Oui' }) });
    assert.equal(archived.status, 409);
  } finally {
    fake.sessions.get(id).archived = false;
  }
  assert.equal((await api('/api/claude/sessions/ses_000000000099', { method: 'GET' })).status, 404);
  assert.equal((await api('/api/claude/sessions/ses_000000000099/messages', { method: 'POST', body: '{"text":"x"}' })).status, 404);
});

test('liste des sessions de Claude, interruption, méthodes et routes inconnues', async () => {
  const { id } = await (await create({ label: 'Liste' })).json();
  const list = await (await api('/api/claude/sessions')).json();
  assert.ok(list.sessions.some((s) => s.id === id && s.label === 'Liste'));
  const stop = await api(`/api/claude/sessions/${id}/interrupt`, { method: 'POST' });
  assert.equal(stop.status, 200);
  assert.equal((await api(`/api/claude/sessions/${id}`, { method: 'POST', body: '{}' })).status, 405);
  assert.equal((await api('/api/claude/inconnu')).status, 404);
});

const mcpCall = (body) => api('/api/claude/mcp', { method: 'POST', body: JSON.stringify(body) });

test('serveur MCP : initialize, liste des outils, notification, méthode inconnue', async () => {
  const init = await (await mcpCall(rpc('initialize', { protocolVersion: '2025-06-18' }))).json();
  assert.equal(init.result.serverInfo.name, 'iarpol');
  assert.ok(init.result.capabilities.tools);
  const list = await (await mcpCall(rpc('tools/list'))).json();
  const names = list.result.tools.map((t) => t.name);
  for (const n of ['create_session', 'send_message', 'read_session', 'get_pending', 'reply_permission', 'reply_form']) {
    assert.ok(names.includes(n), n);
  }
  const note = await mcpCall({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202);
  const unknown = await (await mcpCall(rpc('foo'))).json();
  assert.equal(unknown.error.code, -32601);
  assert.equal((await api('/api/claude/mcp')).status, 405);
});

test('MCP : ouvrir, lire la réponse, puis répondre à une permission en attente', async () => {
  const { id } = toolResult(await (await mcpCall(call('create_session', { prompt: 'Bonjour', label: 'MCP' }))).json());
  assert.match(id, /^ses_/);
  const first = toolResult(await (await mcpCall(call('read_session', { session_id: id, wait: 10 }))).json());
  assert.equal(first.done, true);
  const sent = toolResult(await (await mcpCall(call('send_message', { session_id: id, text: 'Suite' }))).json());
  const read = toolResult(await (await mcpCall(call('read_session', { session_id: id, after: sent.after, wait: 10 }))).json());
  assert.ok(read.messages.some((m) => m.text === 'Reçu : Suite'));

  fake.pending.set(id, [{ id: 'per_42', action: 'shell', resources: ['date'] }]);
  const pending = toolResult(await (await mcpCall(call('get_pending', { session_id: id }))).json());
  assert.equal(pending.permissions[0].id, 'per_42');
  assert.deepEqual(pending.permissions[0].resources, ['date']);
  toolResult(await (await mcpCall(call('reply_permission', { session_id: id, request_id: 'per_42', decision: 'once' }))).json());
  const reply = fake.replies.at(-1);
  assert.equal(reply.rid, 'per_42');
  assert.deepEqual(reply.payload, { decision: 'once', message: null });
  assert.equal(fake.pending.has(id), false);
});

test('MCP : réponse à un formulaire, erreurs d’outil et sessions hors registre', async () => {
  const { id } = toolResult(await (await mcpCall(call('create_session', { prompt: 'Bonjour' }))).json());
  await (await mcpCall(call('read_session', { session_id: id, wait: 10 }))).json();
  const form = toolResult(await (await mcpCall(call('reply_form', { session_id: id, form_id: 'frm_1', answer: { choix: 'oui' } }))).json());
  assert.deepEqual(form, { ok: true });
  assert.deepEqual(fake.replies.at(-1).payload, { answer: { choix: 'oui' } });

  const badDecision = await (await mcpCall(call('reply_permission', { session_id: id, request_id: 'per_1', decision: 'maybe' }))).json();
  assert.equal(badDecision.result.isError, true);
  const noAnswer = await (await mcpCall(call('reply_form', { session_id: id, form_id: 'frm_1' }))).json();
  assert.equal(noAnswer.result.isError, true);
  const unknownSession = await (await mcpCall(call('read_session', { session_id: 'ses_000000000099' }))).json();
  assert.equal(unknownSession.result.isError, true);
  const unknownTool = await (await mcpCall(call('delete_everything', {}))).json();
  assert.equal(unknownTool.error.code, -32602);
});

test('jeton accepté en Authorization: Bearer', async () => {
  const bearer = (token) => fetch(base + '/api/claude/sessions', { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await bearer(TOKEN)).status, 200);
  assert.equal((await bearer('faux')).status, 401);
});

test('réponses à une permission ou un formulaire via REST, avec pending', async () => {
  const { id } = await (await create()).json();
  await untilIdle(id);
  fake.pending.set(id, [{ id: 'per_7', action: 'shell', resources: ['ls'] }]);
  try {
    const pending = await (await api(`/api/claude/sessions/${id}/pending`)).json();
    assert.equal(pending.permissions[0].id, 'per_7');
    const rep = await api(`/api/claude/sessions/${id}/permissions/per_7/reply`, { method: 'POST', body: JSON.stringify({ decision: 'reject', message: 'Non' }) });
    assert.equal(rep.status, 200);
    assert.deepEqual(fake.replies.at(-1).payload, { decision: 'reject', message: 'Non' });
  } finally {
    fake.pending.delete(id);
  }
});

test('paramètres invalides : after et texte', async () => {
  const { id } = await (await create()).json();
  assert.equal((await api(`/api/claude/sessions/${id}?after=../../etc`)).status, 400);
  assert.equal((await api(`/api/claude/sessions/${id}/messages`, { method: 'POST', body: JSON.stringify({ text: '  ' }) })).status, 400);
});

/* ── Sessions ouvertes hors connecteur (OpenCode, TUI, autres interfaces) ── */

function addExternal(id, title, extra = {}) {
  const t = Date.now() - 1_000_000;
  fake.sessions.set(id, { id, title, location: { directory: '/home/test' }, permissions: [], outcome: 'succeeded', time: { created: t, updated: t }, archived: false, ...extra });
  fake.messages.set(id, [
    { id: nid('msg'), type: 'user', text: 'Question initiale', time: { created: t }, files: [] },
    { id: nid('msg'), type: 'assistant', content: [{ type: 'text', text: 'Réponse initiale' }], time: { created: t, completed: t }, agent: 'build', model: { id: 'claude-haiku-5-5' } },
    { id: nid('msg'), type: 'idle', outcome: 'succeeded', time: { created: t } },
  ]);
}

const listOf = async (query = '') => (await (await api(`/api/claude/sessions${query}`)).json()).sessions;

test('session ouverte hors connecteur : listée (origin opencode), lue, pilotée', async () => {
  addExternal('ses_externe000001', 'Droits MCP par utilisateur (relance)');
  const entry = (await listOf()).find((s) => s.id === 'ses_externe000001');
  assert.ok(entry, 'absente de list_sessions');
  assert.equal(entry.origin, 'opencode');
  assert.equal(entry.title, 'Droits MCP par utilisateur (relance)');
  assert.equal(entry.directory, '/home/test');
  assert.equal(entry.status, 'idle');
  assert.equal(entry.archived, false);
  assert.match(entry.updated, /^\d{4}-\d\d-\d\dT/);

  const read = await (await api('/api/claude/sessions/ses_externe000001')).json();
  assert.ok(read.messages.some((m) => m.role === 'assistant' && m.text === 'Réponse initiale'));

  const sent = await api('/api/claude/sessions/ses_externe000001/messages', { method: 'POST', body: JSON.stringify({ text: 'Relance' }) });
  assert.equal(sent.status, 202);
  const { after } = await sent.json();
  const answer = await (await api(`/api/claude/sessions/ses_externe000001?after=${after}&wait=10`)).json();
  assert.ok(answer.messages.some((m) => m.text === 'Reçu : Relance'));

  assert.equal((await api('/api/claude/sessions/ses_externe000001/pending')).status, 200);
  assert.equal((await api('/api/claude/sessions/ses_externe000001/interrupt', { method: 'POST' })).status, 200);
});

test('session externe : même outils MCP, et une session inexistante reste refusée', async () => {
  addExternal('ses_externe000002', 'Session MCP externe');
  const found = toolResult(await (await mcpCall(call('list_sessions', {}))).json()).sessions;
  assert.ok(found.some((s) => s.id === 'ses_externe000002' && s.origin === 'opencode'));
  const read = toolResult(await (await mcpCall(call('read_session', { session_id: 'ses_externe000002' }))).json());
  assert.ok(read.messages.length >= 2);
  toolResult(await (await mcpCall(call('send_message', { session_id: 'ses_externe000002', text: 'Bonjour' }))).json());
  assert.equal((await (await mcpCall(call('read_session', { session_id: 'ses_inexistant99' }))).json()).result.isError, true);
});

test('archivées et sous-agents exclus par défaut, inclus à la demande ; archivée en lecture seule', async () => {
  addExternal('ses_archivee00001', 'Vieille session', { archived: true });
  addExternal('ses_sousagent0001', 'Sous-agent', { parentID: 'ses_externe000001' });
  const base = await listOf();
  assert.ok(!base.some((s) => s.id === 'ses_archivee00001'));
  assert.ok(!base.some((s) => s.id === 'ses_sousagent0001'));
  const withArchived = await listOf('?include_archived=true');
  const archived = withArchived.find((s) => s.id === 'ses_archivee00001');
  assert.equal(archived.archived, true);
  const withSub = await listOf('?include_subagents=true');
  assert.equal(withSub.find((s) => s.id === 'ses_sousagent0001').parentID, 'ses_externe000001');
  const viaMcp = toolResult(await (await mcpCall(call('list_sessions', { include_archived: true }))).json()).sessions;
  assert.ok(viaMcp.some((s) => s.id === 'ses_archivee00001'));

  assert.equal((await api('/api/claude/sessions/ses_archivee00001')).status, 200);
  assert.equal((await api('/api/claude/sessions/ses_archivee00001/messages', { method: 'POST', body: JSON.stringify({ text: 'Non' }) })).status, 409);
});

test('statuts des sessions listées : running, needs, failed, interrupted, idle', async () => {
  addExternal('ses_statut0000001', 'En cours');
  addExternal('ses_statut0000002', 'Attend', {});
  addExternal('ses_statut0000003', 'Échec', { outcome: 'failed' });
  addExternal('ses_statut0000004', 'Interrompue', { outcome: 'interrupted' });
  fake.active.add('ses_statut0000001');
  fake.pending.set('ses_statut0000002', [{ id: 'per_x' }]);
  try {
    const byId = Object.fromEntries((await listOf()).map((s) => [s.id, s.status]));
    assert.equal(byId.ses_statut0000001, 'running');
    assert.equal(byId.ses_statut0000002, 'needs');
    assert.equal(byId.ses_statut0000003, 'failed');
    assert.equal(byId.ses_statut0000004, 'interrupted');
    assert.equal(byId.ses_externe000001, 'idle');
  } finally {
    fake.active.delete('ses_statut0000001');
    fake.pending.delete('ses_statut0000002');
  }
});

test('list_sessions : search sur le titre, limit et pagination vers OpenCode', async () => {
  const found = await listOf('?search=droits%20mcp');
  assert.deepEqual(found.map((s) => s.id), ['ses_externe000001']);

  fake.pageSize = 2;
  fake.listCalls.length = 0;
  try {
    const five = await listOf('?limit=5');
    assert.equal(five.length, 5);
    assert.ok(fake.listCalls.length >= 3, 'plusieurs pages attendues');
    const updated = five.map((s) => s.updated);
    assert.deepEqual(updated, [...updated].sort().reverse());
    assert.equal(new Set(five.map((s) => s.id)).size, 5);
    assert.equal((await listOf('?limit=0')).length, 1);
    assert.equal((await listOf('?limit=100000')).length <= 200, true);
  } finally {
    fake.pageSize = 100;
  }
});

test('sessions enregistrées : origine et libellé du registre conservés dans la liste', async () => {
  const { id } = await (await create({ label: 'Registre' })).json();
  const entry = (await listOf()).find((s) => s.id === id);
  assert.equal(entry.origin, 'claude');
  assert.equal(entry.label, 'Registre');
  assert.equal(entry.permission, 'ask');
});

/* ── Archivage et suppression ── */

const mcpTool = async (name, args) => (await (await mcpCall(call(name, args))).json()).result;
const refused = (result, pattern) => {
  assert.equal(result.isError, true, 'refus attendu');
  assert.match(result.content[0].text, pattern);
};
const mutations = () => fake.requests.filter((r) => r.method === 'DELETE' || r.method === 'PATCH');

test('MCP : archive_session et delete_session sont annoncés, delete exige confirm et l’ordre exprès d’Armand', async () => {
  const tools = (await (await mcpCall(rpc('tools/list'))).json()).result.tools;
  const archive = tools.find((t) => t.name === 'archive_session');
  const del = tools.find((t) => t.name === 'delete_session');
  assert.ok(archive && del);
  assert.deepEqual(del.inputSchema.required, ['session_id', 'confirm']);
  assert.equal(del.inputSchema.properties.session_id.type, 'string');
  assert.match(del.description, /ordre exprès d.Armand/);
  assert.match(del.description, /définitiv/i);
  assert.match(archive.description, /réversible/);
});

test('archive_session et delete_session refusent une session qui tourne', async () => {
  addExternal('ses_tourne0000001', 'Travail en cours');
  fake.active.add('ses_tourne0000001');
  try {
    refused(await mcpTool('archive_session', { session_id: 'ses_tourne0000001' }), /en cours/);
    refused(await mcpTool('delete_session', { session_id: 'ses_tourne0000001', confirm: true }), /en cours/);
  } finally {
    fake.active.delete('ses_tourne0000001');
  }
  assert.ok(fake.sessions.has('ses_tourne0000001'));
  assert.equal(fake.sessions.get('ses_tourne0000001').archived, false);
});

test('archive_session et delete_session refusent une session qui attend une réponse (permission en attente)', async () => {
  addExternal('ses_attend0000001', 'Attend Armand');
  fake.pending.set('ses_attend0000001', [{ id: 'per_a' }]);
  try {
    refused(await mcpTool('archive_session', { session_id: 'ses_attend0000001' }), /attente/);
    refused(await mcpTool('delete_session', { session_id: 'ses_attend0000001', confirm: true }), /attente/);
  } finally {
    fake.pending.delete('ses_attend0000001');
  }
  assert.ok(fake.sessions.has('ses_attend0000001'));
  assert.equal(fake.sessions.get('ses_attend0000001').archived, false);
});

test('une session dont un sous-agent tourne ne peut être ni archivée ni supprimée (la suppression emporte les filles)', async () => {
  addExternal('ses_mere000000001', 'Mère au repos');
  addExternal('ses_fille00000001', 'Fille active', { parentID: 'ses_mere000000001' });
  fake.active.add('ses_fille00000001');
  try {
    refused(await mcpTool('archive_session', { session_id: 'ses_mere000000001' }), /sous-agent/);
    refused(await mcpTool('delete_session', { session_id: 'ses_mere000000001', confirm: true }), /sous-agent/);
  } finally {
    fake.active.delete('ses_fille00000001');
  }
  assert.ok(fake.sessions.has('ses_mere000000001') && fake.sessions.has('ses_fille00000001'));
});

test('delete_session sans confirm: true (absent, faux, texte) : refusé, rien n’est supprimé', async () => {
  addExternal('ses_garde00000001', 'À garder');
  const before = mutations().length;
  for (const confirm of [undefined, false, 'true', 1, 'oui']) {
    refused(await mcpTool('delete_session', { session_id: 'ses_garde00000001', ...(confirm === undefined ? {} : { confirm }) }), /confirm/);
  }
  assert.ok(fake.sessions.has('ses_garde00000001'));
  assert.equal(mutations().length, before);
});

test('delete_session : une seule session précise par appel, jamais de suppression en masse', async () => {
  addExternal('ses_masse00000001', 'Masse un');
  addExternal('ses_masse00000002', 'Masse deux');
  const before = mutations().length;
  for (const session_id of [['ses_masse00000001', 'ses_masse00000002'], '*', 'ses_masse00000001,ses_masse00000002', 'all', '']) {
    refused(await mcpTool('delete_session', { session_id, confirm: true }), /session_id/);
  }
  refused(await mcpTool('delete_session', { search: 'Masse', confirm: true }), /session_id/);
  refused(await mcpTool('archive_session', { session_id: ['ses_masse00000001'] }), /session_id/);
  assert.ok(fake.sessions.has('ses_masse00000001') && fake.sessions.has('ses_masse00000002'));
  assert.equal(mutations().length, before);
});

test('delete_session sur une session inconnue : erreur, rien d’appelé', async () => {
  const before = mutations().length;
  refused(await mcpTool('delete_session', { session_id: 'ses_inexistant99', confirm: true }), /inconnue/);
  refused(await mcpTool('archive_session', { session_id: 'ses_inexistant99' }), /inconnue/);
  assert.equal(mutations().length, before);
});

test('archive_session archive une session au repos : titre renvoyé, exclue de list_sessions par défaut, visible avec include_archived', async () => {
  addExternal('ses_archive0000001', 'Terminée à ranger');
  const out = toolResult(await (await mcpCall(call('archive_session', { session_id: 'ses_archive0000001' }))).json());
  assert.deepEqual(out, { id: 'ses_archive0000001', title: 'Terminée à ranger', archived: true });
  assert.equal(fake.sessions.get('ses_archive0000001').archived, true);
  assert.deepEqual(fake.requests.findLast((r) => r.method === 'PATCH').payload, { archived: true });

  assert.ok(!(await listOf()).some((s) => s.id === 'ses_archive0000001'));
  const viaMcp = toolResult(await (await mcpCall(call('list_sessions', {}))).json()).sessions;
  assert.ok(!viaMcp.some((s) => s.id === 'ses_archive0000001'));
  assert.ok((await listOf('?include_archived=true')).some((s) => s.id === 'ses_archive0000001' && s.archived));

  const again = toolResult(await (await mcpCall(call('archive_session', { session_id: 'ses_archive0000001' }))).json());
  assert.equal(again.archived, true);
});

test('delete_session avec confirm: true supprime une session jetable au repos, renvoie son titre, nettoie le registre et le journal', async () => {
  const { id } = await (await create({ label: 'Jetable' })).json();
  await untilIdle(id);
  assert.ok(JSON.parse(readFileSync(join(dir, 'claude-sessions.json'), 'utf8'))[id]);

  const out = toolResult(await (await mcpCall(call('delete_session', { session_id: id, confirm: true }))).json());
  assert.deepEqual(out, { id, title: 'Claude · Jetable', deleted: true });
  assert.ok(fake.requests.some((r) => r.method === 'DELETE' && r.url === `/api/session/${id}`));
  assert.equal(fake.sessions.has(id), false);
  assert.ok(!(await listOf('?include_archived=true')).some((s) => s.id === id));
  assert.equal(JSON.parse(readFileSync(join(dir, 'claude-sessions.json'), 'utf8'))[id], undefined);
  assert.equal((await api(`/api/claude/sessions/${id}`)).status, 404);

  const log = readFileSync(join(dir, 'claude-calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const line = log.findLast((l) => l.tool === 'delete_session');
  assert.equal(line.target, id);
  assert.equal(line.title, 'Claude · Jetable');
});

test('la suppression d’une session mère emporte ses filles au repos', async () => {
  addExternal('ses_mere000000002', 'Mère jetable');
  addExternal('ses_fille00000002', 'Fille jetable', { parentID: 'ses_mere000000002' });
  const out = toolResult(await (await mcpCall(call('delete_session', { session_id: 'ses_mere000000002', confirm: true }))).json());
  assert.equal(out.deleted, true);
  assert.equal(fake.sessions.has('ses_fille00000002'), false);
});

test('archive et suppression ne sont pas exposées en REST', async () => {
  addExternal('ses_rest0000000001', 'REST');
  assert.equal((await api('/api/claude/sessions/ses_rest0000000001', { method: 'DELETE' })).status, 405);
  assert.equal((await api('/api/claude/sessions/ses_rest0000000001/archive', { method: 'POST' })).status, 404);
  assert.ok(fake.sessions.has('ses_rest0000000001'));
});
