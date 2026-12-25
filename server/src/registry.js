import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/*
 * Registre des sessions lancées par un appelant de confiance : l'API Claude (claude.ai) et le
 * webhook (Odoo). Seules ces sessions sont accessibles par l'API Claude : les sessions ouvertes
 * directement dans OpenCode n'y apparaissent pas.
 * Chaque entrée : { origin: 'claude' | 'webhook', label, model, permission, created }.
 */

const STATE_DIR = resolve(process.env.IARPOL_STATE_DIR ?? join(homedir(), '.local/state/iarpol'));
const REGISTRY_FILE = process.env.IARPOL_CLAUDE_REGISTRY ?? join(STATE_DIR, 'claude-sessions.json');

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

export function registerSession(id, entry) {
  const registry = readRegistry();
  registry[id] = entry;
  writeRegistry(registry);
}

export function registeredSessions() {
  return readRegistry();
}

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function requireRegistered(id) {
  const entry = readRegistry()[id];
  if (!entry) throw httpError(404, 'session inconnue');
  return entry;
}
