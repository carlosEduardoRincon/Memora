// Estado global + persistência.
//  • Modo servidor: os dados ficam num banco SQLite no servidor (sincronização incremental),
//    com cópia local no IndexedDB para funcionar offline.
//  • Modo local (sem servidor, ex.: GitHub Pages): tudo no IndexedDB do navegador.
import { useSyncExternalStore } from 'react';
import { createStore, get, set, entries } from 'idb-keyval';
import type { Collection } from './types';
import { emptyCollection, defaultPreset, builtinNoteTypes } from './defaults';
import { applyUndo, type UndoEntry } from './collection';
import { ApiError, api, getToken, isServerMode, probeServer, rememberServerMode, setServerMode, setToken, wasServerMode } from './api';
import { flushMediaUploads, setKnownServerMedia, uploadLocalMedia } from './media';

const localDb = createStore('memora', 'collection');
const LOCAL_KEY = 'col';
const cacheDb = createStore('memora-server-cache', 'cache');
const CACHE_KEY = 'state';

let col: Collection = emptyCollection();
let version = 0;
const listeners = new Set<() => void>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const undoStack: UndoEntry[] = [];

function emit() {
  version++;
  listeners.forEach((l) => l());
}

export function getCol(): Collection {
  return col;
}

/** Corrige coleções antigas/importadas acrescentando campos que faltam */
export function migrate(c: Collection): Collection {
  const base = emptyCollection();
  c.settings = { ...base.settings, ...(c.settings ?? {}) };
  c.presets = c.presets ?? {};
  for (const id of Object.keys(c.presets)) c.presets[id] = { ...defaultPreset(id, c.presets[id].name), ...c.presets[id] };
  if (!c.presets['default']) c.presets['default'] = defaultPreset();
  c.noteTypes = c.noteTypes ?? {};
  if (!Object.keys(c.noteTypes).length) for (const nt of builtinNoteTypes()) c.noteTypes[nt.id] = nt;
  c.decks = c.decks ?? {};
  if (!Object.keys(c.decks).length) c.decks = base.decks;
  c.notes = c.notes ?? {};
  c.cards = c.cards ?? {};
  c.revlog = c.revlog ?? [];
  c.extraLimits = c.extraLimits ?? [];
  c.version = c.version ?? 1;
  c.created = c.created ?? Date.now();
  c.nextPosition = c.nextPosition ?? Object.keys(c.cards).length + 1;
  for (const card of Object.values(c.cards)) {
    card.buriedUntil = card.buriedUntil ?? 0;
    card.flag = card.flag ?? 0;
    card.stability = card.stability ?? 0;
    card.difficulty = card.difficulty ?? 0;
    card.lastReview = card.lastReview ?? 0;
  }
  return c;
}

// ---------------------------------------------------------------- status

export type AppState = 'loading' | 'needs-setup' | 'needs-login' | 'unreachable' | 'ready';
export type SyncState = 'local' | 'synced' | 'saving' | 'offline' | 'error';

export interface Status {
  appState: AppState;
  mode: 'local' | 'server';
  sync: SyncState;
  error: string;
  /** dados locais (de antes do servidor) que podem ser enviados */
  pendingMigration: { cards: number; notes: number } | null;
}

let status: Status = { appState: 'loading', mode: 'local', sync: 'local', error: '', pendingMigration: null };
const statusListeners = new Set<() => void>();
function setStatus(patch: Partial<Status>) {
  const next = { ...status, ...patch };
  if ((Object.keys(next) as (keyof Status)[]).every((k) => JSON.stringify(next[k]) === JSON.stringify(status[k]))) return;
  status = next;
  statusListeners.forEach((l) => l());
}
export function getStatus(): Status {
  return status;
}
export function useStatus(): Status {
  return useSyncExternalStore(
    (l) => { statusListeners.add(l); return () => statusListeners.delete(l); },
    () => status
  );
}

// ---------------------------------------------------------------- instantâneo para sincronização incremental

type Kind = 'decks' | 'presets' | 'noteTypes' | 'notes' | 'cards';
const KINDS: Kind[] = ['decks', 'presets', 'noteTypes', 'notes', 'cards'];

interface Snap {
  decks: Record<string, string>;
  presets: Record<string, string>;
  noteTypes: Record<string, string>;
  notes: Record<string, string>;
  cards: Record<string, string>;
  revlog: string[];
  meta: string;
  extra: string;
}
const emptySnap = (): Snap => ({ decks: {}, presets: {}, noteTypes: {}, notes: {}, cards: {}, revlog: [], meta: '', extra: '' });

/** hash curto (FNV-1a 32 bits + tamanho) do JSON de uma entidade */
function hashOf(o: unknown): string {
  const s = JSON.stringify(o);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + ':' + s.length;
}

const metaOf = (c: Collection) => ({ version: c.version, created: c.created, nextPosition: c.nextPosition, settings: c.settings });

function snapshotOf(c: Collection): Snap {
  const sn = emptySnap();
  for (const k of KINDS) for (const [id, o] of Object.entries(c[k])) sn[k][id] = hashOf(o);
  sn.revlog = c.revlog.map((r) => r.id);
  sn.meta = hashOf(metaOf(c));
  sn.extra = hashOf(c.extraLimits ?? []);
  return sn;
}

interface Changes {
  meta?: ReturnType<typeof metaOf>;
  extraLimits?: Collection['extraLimits'];
  upserts: Partial<Record<Kind | 'revlog', unknown[]>>;
  deletes: Partial<Record<Kind | 'revlog', string[]>>;
}

function diff(c: Collection, prev: Snap): { changes: Changes; next: Snap; empty: boolean } {
  const next = emptySnap();
  const changes: Changes = { upserts: {}, deletes: {} };
  let empty = true;
  for (const k of KINDS) {
    const ups: unknown[] = [];
    for (const [id, o] of Object.entries(c[k])) {
      const h = hashOf(o);
      next[k][id] = h;
      if (prev[k][id] !== h) ups.push(o);
    }
    const dels = Object.keys(prev[k]).filter((id) => !(id in next[k]));
    if (ups.length) { changes.upserts[k] = ups; empty = false; }
    if (dels.length) { changes.deletes[k] = dels; empty = false; }
  }
  const had = new Set(prev.revlog);
  const nowIds = new Set<string>();
  const addLogs = [];
  for (const r of c.revlog) {
    nowIds.add(r.id);
    if (!had.has(r.id)) addLogs.push(r);
  }
  next.revlog = [...nowIds];
  const delLogs = prev.revlog.filter((id) => !nowIds.has(id));
  if (addLogs.length) { changes.upserts.revlog = addLogs; empty = false; }
  if (delLogs.length) { changes.deletes.revlog = delLogs; empty = false; }
  next.meta = hashOf(metaOf(c));
  if (next.meta !== prev.meta) { changes.meta = metaOf(c); empty = false; }
  next.extra = hashOf(c.extraLimits ?? []);
  if (next.extra !== prev.extra) { changes.extraLimits = c.extraLimits ?? []; empty = false; }
  return { changes, next, empty };
}

const CHUNK = 3000;

/** Envia as alterações em lotes; retorna a revisão final e se outro aparelho gravou antes */
async function pushChanges(ch: Changes, baseRev: number): Promise<{ rev: number; behind: boolean }> {
  type Body = Record<string, unknown>;
  const bodies: Body[] = [];
  const first: Body = { baseRev };
  if (ch.meta) first.meta = ch.meta;
  if (ch.extraLimits) first.extraLimits = ch.extraLimits;
  bodies.push(first);
  const kinds = [...KINDS, 'revlog'] as (Kind | 'revlog')[];
  for (const k of kinds) {
    const ups = ch.upserts[k] ?? [];
    for (let i = 0; i < ups.length; i += CHUNK) bodies.push({ [k]: { upsert: ups.slice(i, i + CHUNK) } });
    const dels = ch.deletes[k] ?? [];
    for (let i = 0; i < dels.length; i += CHUNK * 3) bodies.push({ [k]: { delete: dels.slice(i, i + CHUNK * 3) } });
  }
  // junta o primeiro lote com o seguinte para economizar uma requisição
  if (bodies.length > 1 && JSON.stringify(bodies[1]).length < 500_000) Object.assign(bodies[0], bodies.splice(1, 1)[0]);
  let behind = false;
  let rev = baseRev;
  for (let i = 0; i < bodies.length; i++) {
    const r = await api<{ rev: number; behind: boolean }>('sync', { method: 'POST', json: bodies[i] });
    if (i === 0) behind = r.behind;
    rev = r.rev;
  }
  return { rev, behind };
}

// ---------------------------------------------------------------- servidor

let serverRev = 0;
let snapshot: Snap = emptySnap();
let loadedFromServer = false;
let syncing = false;
let syncAgain = false;
let needsReload = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

async function writeCache() {
  try {
    await set(CACHE_KEY, { col, snap: snapshot, rev: serverRev }, cacheDb);
  } catch (e) {
    console.error('Falha ao gravar cópia local', e);
  }
}

async function loadFromServer(): Promise<void> {
  const r = await api<{ rev: number; empty: boolean; collection: Collection }>('collection');
  snapshot = snapshotOf(r.collection); // reflete exatamente o que o servidor tem
  serverRev = r.rev;
  col = migrate(r.collection);
  loadedFromServer = true;
  needsReload = false;
  undoStack.length = 0;
  try { setKnownServerMedia(await api<{ name: string; size: number }[]>('media')); } catch { /* ignore */ }
  let pending: Status['pendingMigration'] = null;
  if (r.empty) {
    try {
      const local = await get<Collection>(LOCAL_KEY, localDb);
      const cards = local ? Object.keys(local.cards ?? {}).length : 0;
      if (local && cards > 0) pending = { cards, notes: Object.keys(local.notes ?? {}).length };
    } catch { /* ignore */ }
  }
  rememberServerMode(true);
  setServerMode(true);
  setStatus({ appState: 'ready', mode: 'server', sync: 'synced', error: '', pendingMigration: pending });
  emit();
  void writeCache();
  scheduleSave(); // grava no servidor eventuais padrões completados por migrate()
}

async function loadFromCache(): Promise<boolean> {
  try {
    const c = await get<{ col: Collection; snap: Snap; rev: number }>(CACHE_KEY, cacheDb);
    if (!c) return false;
    col = migrate(c.col);
    snapshot = c.snap;
    serverRev = c.rev;
    loadedFromServer = true;
    setServerMode(true);
    setStatus({ appState: 'ready', mode: 'server', sync: 'offline', error: '' });
    emit();
    scheduleRetry();
    return true;
  } catch {
    return false;
  }
}

function scheduleRetry(ms = 20_000) {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void syncNow();
  }, ms);
}

/** Envia as alterações pendentes ao servidor (e puxa mudanças de outros aparelhos) */
export async function syncNow(): Promise<void> {
  if (!isServerMode() || !loadedFromServer || status.appState !== 'ready') return;
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try {
    do {
      syncAgain = false;
      const { changes, next, empty } = diff(col, snapshot);
      if (empty) {
        if (needsReload || (await api<{ rev: number }>('rev')).rev !== serverRev) {
          await loadFromServer();
        }
        continue;
      }
      setStatus({ sync: 'saving' });
      const res = await pushChanges(changes, serverRev);
      snapshot = next;
      serverRev = res.rev;
      if (res.behind) needsReload = true; // outro aparelho gravou: traz o resultado já mesclado
      await flushMediaUploads();
      void writeCache();
      if (needsReload) syncAgain = true;
    } while (syncAgain); // syncAgain também é ligado se houve nova alteração durante o envio
    setStatus({ sync: 'synced', error: '' });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      setToken('');
      setStatus({ appState: 'needs-login', error: 'Sessão expirada. Entre novamente.' });
    } else if (e instanceof ApiError && e.status === 0) {
      setStatus({ sync: 'offline' });
      scheduleRetry();
    } else {
      console.error(e);
      setStatus({ sync: 'error', error: (e as Error).message });
      scheduleRetry(30_000);
    }
  } finally {
    syncing = false;
  }
}

/** Entra com a senha (ou cria a senha no primeiro acesso) */
export async function authenticate(kind: 'setup' | 'login', password: string): Promise<void> {
  const r = await api<{ token: string }>(kind, { method: 'POST', json: { password } });
  setToken(r.token);
  if (loadedFromServer) {
    // sessão expirada com alterações ainda não enviadas: envia antes de qualquer recarga
    setStatus({ appState: 'ready', error: '' });
    await syncNow();
  } else {
    await loadFromServer();
  }
}

export async function logout(): Promise<void> {
  try { await api('logout', { method: 'POST' }); } catch { /* ignore */ }
  await saveNow().catch(() => {});
  setToken('');
  loadedFromServer = false;
  col = emptyCollection();
  snapshot = emptySnap();
  try { await set(CACHE_KEY, null, cacheDb); } catch { /* ignore */ }
  setStatus({ appState: 'needs-login', error: '' });
  emit();
}

export async function acceptMigration(): Promise<void> {
  const local = await get<Collection>(LOCAL_KEY, localDb);
  if (!local) return;
  col = migrate(local);
  undoStack.length = 0;
  setStatus({ pendingMigration: null });
  emit();
  await uploadLocalMedia();
  await saveNow();
}

export function declineMigration(): void {
  setStatus({ pendingMigration: null });
}

// ---------------------------------------------------------------- carga e gravação

export async function loadCollection(): Promise<void> {
  const probe = await probeServer();
  if (probe === 'unreachable' && wasServerMode()) {
    if (!(await loadFromCache())) setStatus({ appState: 'unreachable' });
    return finishBoot();
  }
  if (probe && probe !== 'unreachable') {
    setStatus({ mode: 'server' });
    setServerMode(true);
    if (!probe.configured) setStatus({ appState: 'needs-setup' });
    else if (!probe.authed || !getToken()) setStatus({ appState: 'needs-login' });
    else {
      try {
        await loadFromServer();
      } catch (e) {
        if (!(await loadFromCache())) setStatus({ appState: 'unreachable', error: (e as Error).message });
      }
    }
    return finishBoot();
  }
  // modo local
  setServerMode(false);
  rememberServerMode(false);
  try {
    const saved = await get<Collection>(LOCAL_KEY, localDb);
    if (saved) col = migrate(saved);
  } catch (e) {
    console.error('Falha ao carregar coleção', e);
  }
  try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
  setStatus({ appState: 'ready', mode: 'local', sync: 'local' });
  emit();
  finishBoot();
}

function finishBoot() {
  try { void navigator.storage?.persist?.(); } catch { /* ignore */ }
  emit();
}

export async function saveNow(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  if (isServerMode()) {
    if (!loadedFromServer) return;
    await writeCache();
    await syncNow();
    return;
  }
  await set(LOCAL_KEY, col, localDb);
}

function scheduleSave() {
  if (isServerMode() && loadedFromServer && status.sync !== 'offline') setStatus({ sync: 'saving' });
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveNow().catch((e) => console.error('Falha ao salvar', e));
  }, 400);
}

if (typeof window !== 'undefined') {
  const flush = () => { if (saveTimer) void saveNow(); };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
    else if (isServerMode() && loadedFromServer && !saveTimer) void syncNow(); // traz o que mudou em outros aparelhos
  });
  window.addEventListener('online', () => { if (isServerMode()) void syncNow(); });
}

/** Aplica uma alteração à coleção, notifica a interface e agenda o salvamento */
export function mutate<T>(fn: (c: Collection) => T): T {
  const r = fn(col);
  emit();
  scheduleSave();
  return r;
}

export function replaceCollection(c: Collection): void {
  col = migrate(c);
  undoStack.length = 0;
  emit();
  scheduleSave();
}

export function pushUndo(u: UndoEntry): void {
  undoStack.push(u);
  if (undoStack.length > 50) undoStack.shift();
}

export function canUndo(): string | null {
  return undoStack.length ? undoStack[undoStack.length - 1].label : null;
}

export function undo(): UndoEntry | null {
  const u = undoStack.pop();
  if (!u) return null;
  mutate((c) => applyUndo(c, u));
  return u;
}

export function useCollection(): Collection {
  useSyncExternalStore(
    (l) => { listeners.add(l); return () => listeners.delete(l); },
    () => version
  );
  return col;
}

/** Resumo do banco no servidor (para a tela de configurações) */
export async function serverInfo() {
  return api<{ rev: number; decks: number; notes: number; cards: number; revlog: number; media: number }>('info');
}

/** quantidade de arquivos de mídia salvos só no navegador (antes do servidor) */
export async function localMediaCount(): Promise<number> {
  try { return (await entries(createStore('memora-media', 'files'))).length; } catch { return 0; }
}
