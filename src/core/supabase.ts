// Backend Supabase: Auth (e-mail e senha) + Postgres com RLS + Storage privado.
// A chave usada aqui é a PUBLISHABLE (pública por desenho). Quem protege os dados é a RLS:
// cada usuário só enxerga as linhas com user_id = o próprio id (veja supabase/schema.sql).
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Card, Collection, Deck, Note, NoteType, Preset, ReviewLog } from './types';
import { ApiError } from './api';
import { KINDS, type Changes, type Kind, type Remote, type RemoteAuthState } from './remote';

const PAGE = 1000;
const UPSERT_CHUNK = 500;
const DELETE_CHUNK = 150;
const BUCKET = 'media';

type Row = Record<string, unknown>;

// ---------- conversão entre o formato do app e o das tabelas ----------
const toDb: Record<Kind | 'revlog', (o: any, uid: string) => Row> = {
  decks: (d: Deck, uid) => ({ user_id: uid, id: d.id, name: d.name, preset_id: d.presetId, description: d.description ?? '', collapsed: !!d.collapsed }),
  presets: (p: Preset, uid) => ({ user_id: uid, id: p.id, name: p.name, data: p }),
  noteTypes: (t: NoteType, uid) => ({ user_id: uid, id: t.id, name: t.name, kind: t.kind, fields: t.fields, templates: t.templates, css: t.css ?? '' }),
  notes: (n: Note, uid) => ({ user_id: uid, id: n.id, note_type_id: n.noteTypeId, fields: n.fields, tags: n.tags, created: n.created, modified: n.modified }),
  cards: (c: Card, uid) => ({
    user_id: uid, id: c.id, note_id: c.noteId, deck_id: c.deckId, ord: c.ord, type: c.type, due: c.due, interval: c.interval, ease: c.ease,
    step: c.step, reps: c.reps, lapses: c.lapses, position: c.position, suspended: !!c.suspended, buried_until: c.buriedUntil ?? 0, flag: c.flag ?? 0,
    stability: c.stability ?? 0, difficulty: c.difficulty ?? 0, last_review: c.lastReview ?? 0,
  }),
  revlog: (r: ReviewLog, uid) => ({
    user_id: uid, id: r.id, card_id: r.cardId, deck_id: r.deckId, time: r.time, rating: r.rating, kind: r.kind, interval: r.interval,
    last_interval: r.lastInterval, ease: r.ease, duration_ms: Math.round(r.durationMs ?? 0),
  }),
};

const TABLE: Record<Kind | 'revlog', string> = { decks: 'decks', presets: 'presets', noteTypes: 'note_types', notes: 'notes', cards: 'cards', revlog: 'revlog' };

const fromDb = {
  deck: (r: Row): Deck => ({ id: r.id as string, name: r.name as string, presetId: r.preset_id as string, description: r.description as string, collapsed: !!r.collapsed }),
  preset: (r: Row): Preset => r.data as Preset,
  noteType: (r: Row): NoteType => ({ id: r.id as string, name: r.name as string, kind: r.kind as NoteType['kind'], fields: r.fields as NoteType['fields'], templates: r.templates as NoteType['templates'], css: r.css as string }),
  note: (r: Row): Note => ({ id: r.id as string, noteTypeId: r.note_type_id as string, fields: r.fields as string[], tags: r.tags as string[], created: Number(r.created), modified: Number(r.modified) }),
  card: (r: Row): Card => ({
    id: r.id as string, noteId: r.note_id as string, deckId: r.deck_id as string, ord: r.ord as number, type: r.type as Card['type'], due: Number(r.due),
    interval: r.interval as number, ease: r.ease as number, step: r.step as number, reps: r.reps as number, lapses: r.lapses as number,
    position: Number(r.position), suspended: !!r.suspended, buriedUntil: Number(r.buried_until), flag: r.flag as number, stability: r.stability as number,
    difficulty: r.difficulty as number, lastReview: Number(r.last_review),
  }),
  log: (r: Row): ReviewLog => ({
    id: r.id as string, cardId: r.card_id as string, deckId: r.deck_id as string, time: Number(r.time), rating: r.rating as ReviewLog['rating'], kind: r.kind as ReviewLog['kind'],
    interval: r.interval as number, lastInterval: r.last_interval as number, ease: r.ease as number, durationMs: r.duration_ms as number,
  }),
};

// ---------- nomes de arquivo seguros para o Storage (base64url do nome original) ----------
const enc = (name: string) => btoa(String.fromCharCode(...new TextEncoder().encode(name))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const dec = (key: string) => {
  const b = atob(key.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((key.length + 3) % 4));
  return new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0)));
};

/** converte erros do Supabase em ApiError: 0 = sem rede, 401 = precisa entrar de novo */
function fail(err: { message?: string; code?: string; status?: number } | null | undefined, status?: number): never {
  const msg = err?.message ?? 'Erro desconhecido';
  const code = err?.code ?? '';
  const st = status ?? err?.status ?? 0;
  if (/fetch|network|load failed|timeout|offline/i.test(msg) && !st) throw new ApiError(0, 'Sem conexão com o servidor');
  if (st === 401 || code === 'PGRST301' || code === '28000' || /jwt|not authenticated|não autenticado|refresh token/i.test(msg)) throw new ApiError(401, 'Sessão expirada');
  throw new ApiError(st || 500, msg);
}

function translateAuth(message: string): string {
  if (/invalid login credentials/i.test(message)) return 'E-mail ou senha incorretos.';
  if (/email not confirmed/i.test(message)) return 'Confirme seu e-mail antes de entrar (veja a caixa de entrada).';
  if (/already registered|already been registered/i.test(message)) return 'Este e-mail já tem conta. Use "Entrar".';
  if (/password should be at least|weak/i.test(message)) return 'Senha fraca: use ao menos 6 caracteres.';
  if (/rate limit|too many/i.test(message)) return 'Muitas tentativas. Aguarde um pouco e tente de novo.';
  if (/signups? (not allowed|are disabled)|signup is disabled/i.test(message)) return 'O cadastro de novas contas está desativado.';
  if (/fetch|network/i.test(message)) return 'Sem conexão com o servidor.';
  return message;
}

export async function createSupabaseRemote(url: string, key: string): Promise<Remote> {
  const { createClient } = await import('@supabase/supabase-js');
  const sb: SupabaseClient = createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
  let uid = '';
  let email = '';
  sb.auth.onAuthStateChange((_e, s) => { uid = s?.user.id ?? ''; email = s?.user.email ?? ''; });

  const userId = async (): Promise<string> => {
    if (uid) return uid;
    const { data } = await sb.auth.getSession();
    uid = data.session?.user.id ?? '';
    email = data.session?.user.email ?? '';
    if (!uid) throw new ApiError(401, 'Sessão expirada');
    return uid;
  };

  async function fetchTable(table: string): Promise<Row[]> {
    const first = await sb.from(table).select('*', { count: 'exact' }).order('id').range(0, PAGE - 1);
    if (first.error) fail(first.error, first.status);
    const rows: Row[] = [...(first.data as Row[])];
    const total = first.count ?? rows.length;
    const pages: number[] = [];
    for (let from = PAGE; from < total; from += PAGE) pages.push(from);
    const out: Row[][] = new Array(pages.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(6, pages.length) }, async () => {
      while (next < pages.length) {
        const i = next++;
        const r = await sb.from(table).select('*').order('id').range(pages[i], pages[i] + PAGE - 1);
        if (r.error) fail(r.error, r.status);
        out[i] = r.data as Row[];
      }
    }));
    for (const part of out) rows.push(...part);
    return rows;
  }

  async function chunked<T>(items: T[], size: number, fn: (part: T[]) => Promise<void>, parallel = 3) {
    const parts: T[][] = [];
    for (let i = 0; i < items.length; i += size) parts.push(items.slice(i, i + size));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(parallel, parts.length) }, async () => {
      while (next < parts.length) await fn(parts[next++]);
    }));
  }

  const remote: Remote = {
    kind: 'supabase',
    auth: 'email',

    async status(): Promise<RemoteAuthState | 'unreachable'> {
      try {
        const { data, error } = await sb.auth.getSession();
        if (error) return /fetch|network|retry/i.test(error.message + error.name) ? 'unreachable' : 'needs-login';
        if (!data.session) return 'needs-login';
        uid = data.session.user.id;
        email = data.session.user.email ?? '';
        return 'ready';
      } catch {
        return 'unreachable';
      }
    },

    async signIn(mail, password) {
      const { data, error } = await sb.auth.signInWithPassword({ email: mail.trim(), password });
      if (error) throw new ApiError(error.status ?? 400, translateAuth(error.message));
      uid = data.user.id;
      email = data.user.email ?? '';
    },

    async signUp(mail, password) {
      const { data, error } = await sb.auth.signUp({ email: mail.trim(), password });
      if (error) throw new ApiError(error.status ?? 400, translateAuth(error.message));
      // e-mail já cadastrado: o Supabase devolve um usuário "falso" sem identidades
      if (data.user && data.user.identities && data.user.identities.length === 0) throw new ApiError(400, 'Este e-mail já tem conta. Use "Entrar".');
      if (!data.session) return { confirmEmail: true };
      uid = data.user!.id;
      email = data.user!.email ?? '';
      return {};
    },

    async signOut() {
      await sb.auth.signOut();
      uid = '';
      email = '';
    },

    async changePassword(_current, next) {
      const { error } = await sb.auth.updateUser({ password: next });
      if (error) throw new ApiError(400, translateAuth(error.message));
    },

    userId: () => uid,
    userLabel: () => email,

    async getRev() {
      const r = await sb.from('meta').select('rev').maybeSingle();
      if (r.error) fail(r.error, r.status);
      return Number(r.data?.rev ?? 0);
    },

    async fetchAll() {
      const m = await sb.from('meta').select('*').maybeSingle();
      if (m.error) fail(m.error, m.status);
      const [decks, presets, noteTypes, notes, cards, revlog] = await Promise.all(
        (['decks', 'presets', 'note_types', 'notes', 'cards', 'revlog'] as const).map(fetchTable)
      );
      const col = {
        version: Number(m.data?.version ?? 1),
        created: Number(m.data?.created ?? 0) || Date.now(),
        nextPosition: Number(m.data?.next_position ?? 1),
        settings: (m.data?.settings ?? undefined) as Collection['settings'],
        decks: Object.fromEntries(decks.map((r) => [r.id as string, fromDb.deck(r)])),
        presets: Object.fromEntries(presets.map((r) => [r.id as string, fromDb.preset(r)])),
        noteTypes: Object.fromEntries(noteTypes.map((r) => [r.id as string, fromDb.noteType(r)])),
        notes: Object.fromEntries(notes.map((r) => [r.id as string, fromDb.note(r)])),
        cards: Object.fromEntries(cards.map((r) => [r.id as string, fromDb.card(r)])),
        revlog: revlog.map(fromDb.log).sort((a, b) => a.time - b.time),
        extraLimits: (m.data?.extra_limits ?? []) as Collection['extraLimits'],
      } as Collection;
      return { rev: Number(m.data?.rev ?? 0), empty: !m.data?.settings && !cards.length && !notes.length, collection: col };
    },

    async push(ch: Changes, baseRev) {
      const id = await userId();
      // 1) abre a gravação (atômico): sobe a revisão e grava metadados
      const begin = await sb.rpc('memora_sync_begin', { base: baseRev, new_meta: ch.meta ?? null, new_extra: ch.extraLimits ?? null });
      if (begin.error) fail(begin.error, begin.status);
      const { rev, behind } = begin.data as { rev: number; behind: boolean };
      // 2) upserts e deletes, em lotes
      for (const k of [...KINDS, 'revlog'] as (Kind | 'revlog')[]) {
        const table = TABLE[k];
        const ups = (ch.upserts[k] ?? []).map((o) => toDb[k](o, id));
        await chunked(ups, UPSERT_CHUNK, async (part) => {
          const r = await sb.from(table).upsert(part, { onConflict: k === 'revlog' ? 'user_id,id' : 'user_id,id' });
          if (r.error) fail(r.error, r.status);
        });
        await chunked(ch.deletes[k] ?? [], DELETE_CHUNK, async (part) => {
          const r = await sb.from(table).delete().in('id', part);
          if (r.error) fail(r.error, r.status);
        });
      }
      return { rev, behind };
    },

    async info() {
      const count = async (t: string) => {
        const r = await sb.from(t).select('*', { count: 'exact', head: true });
        if (r.error) fail(r.error, r.status);
        return r.count ?? 0;
      };
      const [decks, notes, cards, revlog, rev] = await Promise.all([count('decks'), count('notes'), count('cards'), count('revlog'), remote.getRev()]);
      let media = 0;
      try { media = (await remote.media.list()).length; } catch { /* ignore */ }
      return { rev, decks, notes, cards, revlog, media };
    },

    media: {
      async list() {
        const id = await userId();
        const out: { name: string; size: number }[] = [];
        for (let offset = 0; ; offset += 1000) {
          const r = await sb.storage.from(BUCKET).list(id, { limit: 1000, offset });
          if (r.error) fail(r.error as never);
          for (const f of r.data ?? []) {
            try { out.push({ name: dec(f.name), size: Number((f.metadata as { size?: number } | null)?.size ?? 0) }); } catch { /* nome estranho: ignora */ }
          }
          if ((r.data?.length ?? 0) < 1000) break;
        }
        return out;
      },
      async get(name) {
        const r = await sb.storage.from(BUCKET).download(`${await userId()}/${enc(name)}`);
        if (r.error || !r.data) throw new ApiError(404, 'Mídia não encontrada');
        return r.data;
      },
      async put(name, blob) {
        const r = await sb.storage.from(BUCKET).upload(`${await userId()}/${enc(name)}`, blob, { upsert: true, contentType: blob.type || 'application/octet-stream' });
        if (r.error) fail(r.error as never);
      },
      async remove(name) {
        const r = await sb.storage.from(BUCKET).remove([`${await userId()}/${enc(name)}`]);
        if (r.error) fail(r.error as never);
      },
    },
  };
  return remote;
}

/** exposto só para testes */
export const __test = { toDb, fromDb, enc, dec };
