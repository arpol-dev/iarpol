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

const fake = { sessions: new Map(), active: new Set(), pending: new Map(), messages: new Map(), requests: [], replies: [], n: 0 };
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
      const m = url.pathname.match(/^\/api\/session\/(ses_[A-Za-z0-9]+)(\/[a-z]+)?$/);
      if (!m) return send(404, { error: 'inconnu' });
      const [, id, sub] = m;
      const s = fake.sessions.get(id);
      if (!s) return send(404, {});
      if (!sub && req.method === 'GET') return send(200, { data: { ...s, time: { ...s.time, archived: s.archived ? 1 : undefined } } });
      if (!sub && req.method === 'DELETE') { fake.sessions.delete(id); return send(204); }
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
