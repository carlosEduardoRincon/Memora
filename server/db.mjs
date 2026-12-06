// Camada de banco de dados do Memora: SQLite (node:sqlite, sem dependências nativas).
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// require em vez de import: o Vite/Vitest ainda não reconhece o módulo experimental node:sqlite
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = OFF;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS decks (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, preset_id TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', collapsed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS presets (id TEXT PRIMARY KEY, name TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS note_types (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
  fields TEXT NOT NULL, templates TEXT NOT NULL, css TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY, note_type_id TEXT NOT NULL, fields TEXT NOT NULL, tags TEXT NOT NULL,
  created INTEGER NOT NULL, modified INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_type ON notes(note_type_id);

CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY, note_id TEXT NOT NULL, deck_id TEXT NOT NULL, ord INTEGER NOT NULL,
  type TEXT NOT NULL, due INTEGER NOT NULL, interval REAL NOT NULL, ease REAL NOT NULL,
  step INTEGER NOT NULL, reps INTEGER NOT NULL, lapses INTEGER NOT NULL, position INTEGER NOT NULL,
  suspended INTEGER NOT NULL, buried_until INTEGER NOT NULL, flag INTEGER NOT NULL,
  stability REAL NOT NULL, difficulty REAL NOT NULL, last_review INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cards_note ON cards(note_id);
CREATE INDEX IF NOT EXISTS idx_cards_deck ON cards(deck_id);
CREATE INDEX IF NOT EXISTS idx_cards_queue ON cards(type, due);

CREATE TABLE IF NOT EXISTS revlog (
  id TEXT PRIMARY KEY, card_id TEXT NOT NULL, deck_id TEXT NOT NULL, time INTEGER NOT NULL,
  rating INTEGER NOT NULL, kind TEXT NOT NULL, interval REAL NOT NULL, last_interval REAL NOT NULL,
  ease REAL NOT NULL, duration_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revlog_card ON revlog(card_id);
CREATE INDEX IF NOT EXISTS idx_revlog_time ON revlog(time);

CREATE TABLE IF NOT EXISTS extra_limits (
  day INTEGER NOT NULL, deck_id TEXT NOT NULL, new_extra INTEGER NOT NULL, review_extra INTEGER NOT NULL,
  PRIMARY KEY (day, deck_id)
);
CREATE TABLE IF NOT EXISTS media (
  name TEXT PRIMARY KEY, mime TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, created INTEGER NOT NULL, last_used INTEGER NOT NULL
);
`;

const SESSION_TTL_MS = 180 * 24 * 3600 * 1000;
const n = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const s = (v, d = '') => (typeof v === 'string' ? v : d);
const b = (v) => (v ? 1 : 0);
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  const q = (sql) => db.prepare(sql);

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  const getMeta = (key, def = null) => {
    const r = q('SELECT value FROM meta WHERE key = ?').get(key);
    return r ? r.value : def;
  };
  const setMeta = (key, value) =>
    q('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  const getRev = () => parseInt(getMeta('rev', '0'), 10);
  const bumpRev = () => { const r = getRev() + 1; setMeta('rev', r); return r; };

  // ---------- upserts ----------
  const stmts = {
    deck: q(`INSERT INTO decks(id,name,preset_id,description,collapsed) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, preset_id=excluded.preset_id, description=excluded.description, collapsed=excluded.collapsed`),
    preset: q(`INSERT INTO presets(id,name,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, data=excluded.data`),
    noteType: q(`INSERT INTO note_types(id,name,kind,fields,templates,css) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, fields=excluded.fields, templates=excluded.templates, css=excluded.css`),
    note: q(`INSERT INTO notes(id,note_type_id,fields,tags,created,modified) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET note_type_id=excluded.note_type_id, fields=excluded.fields, tags=excluded.tags, created=excluded.created, modified=excluded.modified`),
    card: q(`INSERT INTO cards(id,note_id,deck_id,ord,type,due,interval,ease,step,reps,lapses,position,suspended,buried_until,flag,stability,difficulty,last_review)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET note_id=excluded.note_id, deck_id=excluded.deck_id, ord=excluded.ord, type=excluded.type, due=excluded.due,
        interval=excluded.interval, ease=excluded.ease, step=excluded.step, reps=excluded.reps, lapses=excluded.lapses, position=excluded.position,
        suspended=excluded.suspended, buried_until=excluded.buried_until, flag=excluded.flag, stability=excluded.stability,
        difficulty=excluded.difficulty, last_review=excluded.last_review`),
    revlog: q(`INSERT OR IGNORE INTO revlog(id,card_id,deck_id,time,rating,kind,interval,last_interval,ease,duration_ms) VALUES(?,?,?,?,?,?,?,?,?,?)`),
  };

  const put = {
    decks: (d) => stmts.deck.run(s(d.id), s(d.name), s(d.presetId, 'default'), s(d.description), b(d.collapsed)),
    presets: (p) => stmts.preset.run(s(p.id), s(p.name), JSON.stringify(p)),
    noteTypes: (t) => stmts.noteType.run(s(t.id), s(t.name), s(t.kind, 'standard'), JSON.stringify(t.fields ?? []), JSON.stringify(t.templates ?? []), s(t.css)),
    notes: (x) => stmts.note.run(s(x.id), s(x.noteTypeId), JSON.stringify(x.fields ?? []), JSON.stringify(x.tags ?? []), n(x.created), n(x.modified)),
    cards: (c) =>
      stmts.card.run(s(c.id), s(c.noteId), s(c.deckId), n(c.ord), s(c.type, 'new'), n(c.due), n(c.interval), n(c.ease), n(c.step), n(c.reps), n(c.lapses),
        n(c.position), b(c.suspended), n(c.buriedUntil), n(c.flag), n(c.stability), n(c.difficulty), n(c.lastReview)),
    revlog: (r) =>
      stmts.revlog.run(s(r.id), s(r.cardId), s(r.deckId), n(r.time), n(r.rating), s(r.kind, 'review'), n(r.interval), n(r.lastInterval), n(r.ease), n(r.durationMs)),
  };
  const TABLE = { decks: 'decks', presets: 'presets', noteTypes: 'note_types', notes: 'notes', cards: 'cards', revlog: 'revlog' };
  const del = (kind, ids) => {
    const st = q(`DELETE FROM ${TABLE[kind]} WHERE id = ?`);
    for (const id of ids) st.run(String(id));
  };

  const writeMeta = (m) => {
    if (!m) return;
    if (m.settings) setMeta('settings', JSON.stringify(m.settings));
    if (m.nextPosition !== undefined) setMeta('next_position', n(m.nextPosition, 1));
    if (m.created !== undefined) setMeta('created', n(m.created, Date.now()));
    if (m.version !== undefined) setMeta('version', n(m.version, 1));
  };
  const writeExtraLimits = (list) => {
    q('DELETE FROM extra_limits').run();
    const st = q('INSERT OR REPLACE INTO extra_limits(day,deck_id,new_extra,review_extra) VALUES(?,?,?,?)');
    for (const e of list) st.run(n(e.day), s(e.deckId), n(e.newExtra), n(e.reviewExtra));
  };

  return {
    raw: db,
    close: () => db.close(),
    getRev,

    /** Coleção inteira (mesmo formato usado pelo app) */
    getCollection() {
      const col = {
        version: parseInt(getMeta('version', '1'), 10),
        created: parseInt(getMeta('created', String(Date.now())), 10),
        nextPosition: parseInt(getMeta('next_position', '1'), 10),
        settings: JSON.parse(getMeta('settings', 'null') ?? 'null'),
        decks: {}, presets: {}, noteTypes: {}, notes: {}, cards: {}, revlog: [], extraLimits: [],
      };
      for (const r of q('SELECT * FROM decks').all())
        col.decks[r.id] = { id: r.id, name: r.name, presetId: r.preset_id, description: r.description, collapsed: !!r.collapsed };
      for (const r of q('SELECT * FROM presets').all()) col.presets[r.id] = JSON.parse(r.data);
      for (const r of q('SELECT * FROM note_types').all())
        col.noteTypes[r.id] = { id: r.id, name: r.name, kind: r.kind, fields: JSON.parse(r.fields), templates: JSON.parse(r.templates), css: r.css };
      for (const r of q('SELECT * FROM notes').all())
        col.notes[r.id] = { id: r.id, noteTypeId: r.note_type_id, fields: JSON.parse(r.fields), tags: JSON.parse(r.tags), created: r.created, modified: r.modified };
      for (const r of q('SELECT * FROM cards').all())
        col.cards[r.id] = {
          id: r.id, noteId: r.note_id, deckId: r.deck_id, ord: r.ord, type: r.type, due: r.due, interval: r.interval, ease: r.ease, step: r.step,
          reps: r.reps, lapses: r.lapses, position: r.position, suspended: !!r.suspended, buriedUntil: r.buried_until, flag: r.flag,
          stability: r.stability, difficulty: r.difficulty, lastReview: r.last_review,
        };
      col.revlog = q('SELECT * FROM revlog ORDER BY time, rowid').all().map((r) => ({
        id: r.id, cardId: r.card_id, deckId: r.deck_id, time: r.time, rating: r.rating, kind: r.kind,
        interval: r.interval, lastInterval: r.last_interval, ease: r.ease, durationMs: r.duration_ms,
      }));
      col.extraLimits = q('SELECT * FROM extra_limits').all().map((r) => ({ day: r.day, deckId: r.deck_id, newExtra: r.new_extra, reviewExtra: r.review_extra }));
      return col;
    },

    /** true se ainda não há nenhuma informação gravada */
    isEmpty() {
      return !getMeta('settings') && q('SELECT COUNT(*) c FROM cards').get().c === 0 && q('SELECT COUNT(*) c FROM notes').get().c === 0;
    },

    /** Substitui todo o conteúdo (importação, restauração, migração) */
    replaceCollection(col) {
      return tx(() => {
        for (const t of Object.values(TABLE)) q(`DELETE FROM ${t}`).run();
        for (const kind of ['decks', 'presets', 'noteTypes', 'notes', 'cards']) for (const o of Object.values(col[kind] ?? {})) put[kind](o);
        for (const r of col.revlog ?? []) put.revlog(r);
        writeMeta({ version: col.version, created: col.created, nextPosition: col.nextPosition, settings: col.settings });
        writeExtraLimits(col.extraLimits ?? []);
        return bumpRev();
      });
    },

    /**
     * Aplica alterações incrementais:
     * { baseRev, meta, extraLimits, decks:{upsert:[],delete:[]}, presets, noteTypes, notes, cards, revlog:{upsert|add,delete} }
     * Retorna { rev, behind } — behind = outro aparelho gravou desde baseRev.
     */
    applySync(ch) {
      return tx(() => {
        const before = getRev();
        let changed = false;
        for (const kind of Object.keys(TABLE)) {
          const part = ch[kind];
          if (!part) continue;
          const up = part.upsert ?? part.add ?? [];
          for (const o of up) put[kind](o);
          if (part.delete?.length) del(kind, part.delete);
          if (up.length || part.delete?.length) changed = true;
        }
        if (ch.meta) { writeMeta(ch.meta); changed = true; }
        if (ch.extraLimits) { writeExtraLimits(ch.extraLimits); changed = true; }
        const rev = changed ? bumpRev() : before;
        return { rev, behind: ch.baseRev !== undefined && ch.baseRev !== before };
      });
    },

    stats() {
      const c = (t) => q(`SELECT COUNT(*) c FROM ${t}`).get().c;
      return { rev: getRev(), decks: c('decks'), notes: c('notes'), cards: c('cards'), revlog: c('revlog'), media: c('media') };
    },

    // ---------- mídia ----------
    putMedia(name, data, mime) {
      q('INSERT INTO media(name,mime,size,data) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET mime=excluded.mime, size=excluded.size, data=excluded.data')
        .run(name, mime || 'application/octet-stream', data.length, data);
    },
    getMedia: (name) => q('SELECT mime, data FROM media WHERE name = ?').get(name) ?? null,
    listMedia: () => q('SELECT name, size FROM media ORDER BY name').all(),
    deleteMedia: (name) => q('DELETE FROM media WHERE name = ?').run(name),

    // ---------- autenticação ----------
    isConfigured: () => getMeta('pw_hash') !== null,
    setPassword(pw) {
      const salt = crypto.randomBytes(16);
      const hash = crypto.scryptSync(pw, salt, 64);
      setMeta('pw_hash', `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`);
      q('DELETE FROM sessions').run();
    },
    verifyPassword(pw) {
      const stored = getMeta('pw_hash');
      if (!stored) return false;
      const [, saltHex, hashHex] = stored.split('$');
      const expected = Buffer.from(hashHex, 'hex');
      const actual = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), expected.length);
      return crypto.timingSafeEqual(expected, actual);
    },
    createSession() {
      const token = crypto.randomBytes(32).toString('hex');
      const now = Date.now();
      q('DELETE FROM sessions WHERE last_used < ?').run(now - SESSION_TTL_MS);
      q('INSERT INTO sessions(token_hash, created, last_used) VALUES(?,?,?)').run(sha(token), now, now);
      return token;
    },
    checkSession(token) {
      if (!token) return false;
      const h = sha(token);
      const r = q('SELECT last_used FROM sessions WHERE token_hash = ?').get(h);
      if (!r) return false;
      const now = Date.now();
      if (now - r.last_used > SESSION_TTL_MS) { q('DELETE FROM sessions WHERE token_hash = ?').run(h); return false; }
      if (now - r.last_used > 3600_000) q('UPDATE sessions SET last_used = ? WHERE token_hash = ?').run(now, h);
      return true;
    },
    deleteSession: (token) => q('DELETE FROM sessions WHERE token_hash = ?').run(sha(token)),

    /** Cópia consistente do arquivo do banco (VACUUM INTO) — retorna o caminho temporário */
    snapshotTo() {
      const tmp = path.join(os.tmpdir(), `memora-${crypto.randomBytes(6).toString('hex')}.db`);
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      return tmp;
    },
  };
}
