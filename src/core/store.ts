// Estado global + persistência.
//  • Modo servidor: os dados ficam num banco SQLite no servidor (sincronização incremental),
//    com cópia local no IndexedDB para funcionar offline.
//  • Modo local (sem servidor, ex.: GitHub Pages): tudo no IndexedDB do navegador.
import { useSyncExternalStore } from 'react';
import { createStore, get, set, entries } from 'idb-keyval';
import type { Collection } from './types';
import { emptyCollection, defaultPreset, builtinNoteTypes } from './defaults';
import { applyUndo, type UndoEntry } from './collection';
import { ApiError, isServerMode, rememberServerMode, setServerMode } from './api';
import { KINDS, chooseRemote, getRemote, type Changes, type Kind, type RemoteInfo } from './remote';
import { clearMediaCache, flushMediaUploads, setKnownServerMedia, uploadLocalMedia } from './media';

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
  /** 'local' = IndexedDB do navegador; 'server' = banco na nuvem/servidor */
  mode: 'local' | 'server';
  backend: 'local' | 'supabase' | 'node';
  /** como entrar: e-mail + senha (Supabase) ou só a senha (servidor próprio) */
  authKind: 'email' | 'password';
  user: string;
  sync: SyncState;
  error: string;
  /** dados locais (de antes do servidor) que podem ser enviados */
  pendingMigration: { cards: number; notes: number } | null;
}

let status: Status = { appState: 'loading', mode: 'local', backend: 'local', authKind: 'password', user: '', sync: 'local', error: '', pendingMigration: null };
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

// ---------------------------------------------------------------- backend remoto

let serverRev = 0;
let snapshot: Snap = emptySnap();
let loadedFromServer = false;
let syncing = false;
let syncAgain = false;
let needsReload = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

interface CacheRecord { col: Collection; snap: Snap; rev: number; owner: string }

async function writeCache() {
  try {
    const owner = getRemote()?.userId() ?? '';
    await set(CACHE_KEY, { col, snap: snapshot, rev: serverRev, owner } satisfies CacheRecord, cacheDb);
  } catch (e) {
    console.error('Falha ao gravar cópia local', e);
  }
}

async function readCache(): Promise<CacheRecord | null> {
  try { return (await get<CacheRecord>(CACHE_KEY, cacheDb)) ?? null; } catch { return null; }
}

function adoptRemoteState(collection: Collection, rev: number) {
  snapshot = snapshotOf(collection); // reflete exatamente o que o banco tem
  serverRev = rev;
  col = migrate(collection);
  loadedFromServer = true;
  needsReload = false;
  undoStack.length = 0;
}

async function loadFromRemote(): Promise<void> {
  const remote = getRemote()!;
  const rev = await remote.getRev();
  const cache = await readCache();
  const owner = remote.userId();
  const sameOwner = !!cache && cache.owner === owner;
  let pending: Status['pendingMigration'] = null;
  let reused = false;

  if (sameOwner && cache) {
    const dirty = !diff(cache.col, cache.snap).empty;
    if (cache.rev === rev && rev > 0) {
      // nada mudou no banco desde a última vez: usa a cópia local (abre na hora)
      col = migrate(cache.col);
      snapshot = cache.snap;
      serverRev = rev;
      loadedFromServer = true;
      needsReload = false;
      undoStack.length = 0;
      reused = true;
    } else if (dirty) {
      // há alterações não enviadas e o banco também mudou: envia primeiro e depois traz o resultado mesclado
      col = migrate(cache.col);
      snapshot = cache.snap;
      serverRev = cache.rev;
      loadedFromServer = true;
      needsReload = true;
      undoStack.length = 0;
      reused = true;
    }
  } else if (cache) {
    // cópia de outro usuário: descarta (dados e mídia)
    await clearMediaCache();
    try { await set(CACHE_KEY, null, cacheDb); } catch { /* ignore */ }
  }

  if (!reused) {
    const r = await remote.fetchAll();
    adoptRemoteState(r.collection, r.rev);
    if (r.empty) {
      try {
        const local = await get<Collection>(LOCAL_KEY, localDb);
        const cards = local ? Object.keys(local.cards ?? {}).length : 0;
        if (local && cards > 0) pending = { cards, notes: Object.keys(local.notes ?? {}).length };
      } catch { /* ignore */ }
    }
  }
  try { setKnownServerMedia(await remote.media.list()); } catch { /* ignore */ }
  rememberServerMode(remote.kind === 'node');
  setServerMode(true);
  setStatus({ appState: 'ready', mode: 'server', backend: remote.kind, user: remote.userLabel(), sync: 'synced', error: '', pendingMigration: pending });
  emit();
  void writeCache();
  scheduleSave(); // grava no banco eventuais padrões completados por migrate()
}

async function loadFromCache(): Promise<boolean> {
  const c = await readCache();
  if (!c) return false;
  col = migrate(c.col);
  snapshot = c.snap;
  serverRev = c.rev;
  loadedFromServer = true;
  setServerMode(true);
  const remote = getRemote();
  setStatus({ appState: 'ready', mode: 'server', backend: remote?.kind ?? 'node', user: remote?.userLabel() ?? '', sync: 'offline', error: '' });
  emit();
  scheduleRetry();
  return true;
}

function scheduleRetry(ms = 20_000) {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void syncNow();
  }, ms);
}

/** Envia as alterações pendentes ao banco (e puxa mudanças de outros aparelhos) */
export async function syncNow(): Promise<void> {
  const remote = getRemote();
  if (!remote || !isServerMode() || !loadedFromServer || status.appState !== 'ready') return;
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try {
    // cópia local aberta offline: confirma a sessão antes de enviar
    if (status.sync === 'offline') {
      const st = await remote.status();
      if (st === 'unreachable') throw new ApiError(0, 'Sem conexão');
      if (st !== 'ready') throw new ApiError(401, 'Sessão expirada');
      setStatus({ user: remote.userLabel() });
    }
    do {
      syncAgain = false;
      const { changes, next, empty } = diff(col, snapshot);
      if (empty) {
        if (needsReload || (await remote.getRev()) !== serverRev) await loadFromRemote();
        continue;
      }
      setStatus({ sync: 'saving' });
      const res = await remote.push(changes, serverRev);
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

/** Entra (ou cria a conta). Retorna confirmEmail=true se falta confirmar o e-mail. */
export async function authenticate(kind: 'signin' | 'signup', email: string, password: string): Promise<{ confirmEmail?: boolean }> {
  const remote = getRemote();
  if (!remote) throw new Error('Nenhum servidor configurado');
  if (kind === 'signup') {
    const r = await remote.signUp(email, password);
    if (r.confirmEmail) return r;
  } else {
    await remote.signIn(email, password);
  }
  if (loadedFromServer && status.error) {
    // sessão expirada com alterações ainda não enviadas: envia antes de qualquer recarga
    setStatus({ appState: 'ready', error: '', user: remote.userLabel() });
    await syncNow();
  } else {
    loadedFromServer = false;
    await loadFromRemote();
  }
  return {};
}

export async function logout(): Promise<void> {
  const remote = getRemote();
  await saveNow().catch(() => {});
  await remote?.signOut();
  loadedFromServer = false;
  col = emptyCollection();
  snapshot = emptySnap();
  try { await set(CACHE_KEY, null, cacheDb); } catch { /* ignore */ }
  await clearMediaCache();
  setStatus({ appState: 'needs-login', error: '', user: '' });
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
  const remote = await chooseRemote();
  if (remote) {
    setServerMode(true);
    setStatus({ mode: 'server', backend: remote.kind, authKind: remote.auth });
    const st = await remote.status();
    if (st === 'unreachable') {
      if (!(await loadFromCache())) setStatus({ appState: 'unreachable' });
    } else if (st === 'needs-setup' || st === 'needs-login') {
      setStatus({ appState: st });
    } else {
      try {
        await loadFromRemote();
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) setStatus({ appState: 'needs-login' });
        else if (!(await loadFromCache())) setStatus({ appState: 'unreachable', error: (e as Error).message });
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
  setStatus({ appState: 'ready', mode: 'local', backend: 'local', sync: 'local' });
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
export async function serverInfo(): Promise<RemoteInfo> {
  const r = getRemote();
  if (!r) throw new Error('Sem servidor');
  return r.info();
}

/** quantidade de arquivos de mídia salvos só no navegador (antes do servidor) */
export async function localMediaCount(): Promise<number> {
  try { return (await entries(createStore('memora-media', 'files'))).length; } catch { return 0; }
}
