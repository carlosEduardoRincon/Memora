// Backends remotos do Memora. O app fala com a interface `Remote`, e há duas implementações:
//   • Supabase (nuvem, vários usuários, RLS)  → ./supabase.ts
//   • Servidor Node + SQLite (hospedagem própria) → abaixo
// Sem nenhum dos dois, o app funciona em modo local (IndexedDB).
import type { Collection } from './types';
import { ApiError, api, probeServer, rememberServerMode, setToken, wasServerMode } from './api';

export type Kind = 'decks' | 'presets' | 'noteTypes' | 'notes' | 'cards';
export const KINDS: Kind[] = ['decks', 'presets', 'noteTypes', 'notes', 'cards'];

export interface Changes {
  meta?: { version: number; created: number; nextPosition: number; settings: Collection['settings'] };
  extraLimits?: Collection['extraLimits'];
  upserts: Partial<Record<Kind | 'revlog', unknown[]>>;
  deletes: Partial<Record<Kind | 'revlog', string[]>>;
}

export interface RemoteInfo { rev: number; decks: number; notes: number; cards: number; revlog: number; media: number }

export type RemoteAuthState = 'needs-setup' | 'needs-login' | 'ready';

export interface Remote {
  kind: 'supabase' | 'node';
  /** como a tela de entrada deve se comportar */
  auth: 'email' | 'password';
  /** estado da sessão; 'unreachable' se não há rede */
  status(): Promise<RemoteAuthState | 'unreachable'>;
  signIn(email: string, password: string): Promise<void>;
  /** cria a conta (Supabase) ou a senha inicial (servidor Node). `confirmEmail` = falta confirmar o e-mail */
  signUp(email: string, password: string): Promise<{ confirmEmail?: boolean }>;
  signOut(): Promise<void>;
  changePassword(current: string, next: string): Promise<void>;
  /** identifica o dono dos dados locais em cache ('' se único) */
  userId(): string;
  userLabel(): string;
  getRev(): Promise<number>;
  fetchAll(): Promise<{ rev: number; empty: boolean; collection: Collection }>;
  push(changes: Changes, baseRev: number): Promise<{ rev: number; behind: boolean }>;
  info(): Promise<RemoteInfo>;
  media: {
    list(): Promise<{ name: string; size: number }[]>;
    get(name: string): Promise<Blob>;
    put(name: string, blob: Blob): Promise<void>;
    remove(name: string): Promise<void>;
  };
  /** só no servidor Node: baixa o arquivo .db */
  downloadDb?(): Promise<Blob>;
}

let current: Remote | null = null;
export const getRemote = (): Remote | null => current;

/** Escolhe o backend: Supabase (se configurado), servidor Node (se existir) ou nenhum (modo local) */
export async function chooseRemote(): Promise<Remote | null> {
  const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
  const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;
  if (url && key) {
    const { createSupabaseRemote } = await import('./supabase');
    return (current = await createSupabaseRemote(url, key));
  }
  const probe = await probeServer();
  if (probe === null || (probe === 'unreachable' && !wasServerMode())) return (current = null);
  return (current = createNodeRemote());
}

// ---------------------------------------------------------------- servidor Node + SQLite

const CHUNK = 3000;

export function createNodeRemote(): Remote {
  let configured = true;
  return {
    kind: 'node',
    auth: 'password',
    async status() {
      const p = await probeServer();
      if (p === 'unreachable') return 'unreachable';
      if (!p) return 'unreachable';
      configured = p.configured;
      return !p.configured ? 'needs-setup' : p.authed ? 'ready' : 'needs-login';
    },
    async signIn(_email, password) {
      const r = await api<{ token: string }>('login', { method: 'POST', json: { password } });
      setToken(r.token);
      rememberServerMode(true);
    },
    async signUp(_email, password) {
      const r = await api<{ token: string }>('setup', { method: 'POST', json: { password } });
      setToken(r.token);
      rememberServerMode(true);
      configured = true;
      return {};
    },
    async signOut() {
      try { await api('logout', { method: 'POST' }); } catch { /* ignore */ }
      setToken('');
    },
    async changePassword(current, next) {
      const r = await api<{ token: string }>('password', { method: 'POST', json: { current, next } });
      setToken(r.token);
    },
    userId: () => '',
    userLabel: () => (configured ? 'Servidor Memora' : ''),
    getRev: async () => (await api<{ rev: number }>('rev')).rev,
    fetchAll: () => api('collection').then((r) => {
      const x = r as { rev: number; empty: boolean; collection: Collection };
      return x;
    }),
    async push(ch, baseRev) {
      type Body = Record<string, unknown>;
      const first: Body = { baseRev };
      if (ch.meta) first.meta = ch.meta;
      if (ch.extraLimits) first.extraLimits = ch.extraLimits;
      const bodies: Body[] = [first];
      for (const k of [...KINDS, 'revlog'] as (Kind | 'revlog')[]) {
        const ups = ch.upserts[k] ?? [];
        for (let i = 0; i < ups.length; i += CHUNK) bodies.push({ [k]: { upsert: ups.slice(i, i + CHUNK) } });
        const dels = ch.deletes[k] ?? [];
        for (let i = 0; i < dels.length; i += CHUNK * 3) bodies.push({ [k]: { delete: dels.slice(i, i + CHUNK * 3) } });
      }
      if (bodies.length > 1 && JSON.stringify(bodies[1]).length < 500_000) Object.assign(bodies[0], bodies.splice(1, 1)[0]);
      let behind = false;
      let rev = baseRev;
      for (let i = 0; i < bodies.length; i++) {
        const r = await api<{ rev: number; behind: boolean }>('sync', { method: 'POST', json: bodies[i] });
        if (i === 0) behind = r.behind;
        rev = r.rev;
      }
      return { rev, behind };
    },
    info: () => api<RemoteInfo>('info'),
    media: {
      list: () => api<{ name: string; size: number }[]>('media'),
      get: async (name) => new Blob([await api<ArrayBuffer>('media/' + encodeURIComponent(name))]),
      put: async (name, blob) => {
        await api('media/' + encodeURIComponent(name), { method: 'PUT', body: blob, headers: { 'Content-Type': blob.type || 'application/octet-stream' } });
      },
      remove: async (name) => { await api('media/' + encodeURIComponent(name), { method: 'DELETE' }); },
    },
    downloadDb: async () => new Blob([await api<ArrayBuffer>('backup')], { type: 'application/vnd.sqlite3' }),
  };
}

export { ApiError };
