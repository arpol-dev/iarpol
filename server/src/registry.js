import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/*
 * Métadonnées des sessions lancées par un appelant de confiance : l'API Claude (claude.ai) et le
 * webhook (Odoo). Ce n'est pas une liste d'autorisation : l'API Claude voit toutes les sessions
 * d'OpenCode (ouvertes dans la TUI, le bureau, Odoo…) ; le registre sert seulement à retrouver
 * l'origine, le libellé, le modèle et la permission de celles qu'IArPol a créées.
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

/** Retire une session supprimée du registre (sans effet si elle n'y figure pas). */
export function unregisterSession(id) {
  const registry = readRegistry();
  if (!(id in registry)) return;
  delete registry[id];
  writeRegistry(registry);
}

export function registeredSessions() {
  return readRegistry();
}

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

