import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { openDb } from './db.mjs';
import { createApp } from './app.mjs';

let server, base, db;
beforeAll(async () => {
  db = openDb(':memory:');
  server = createApp(db);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => { server.close(); db.close(); });

const call = (path, { method = 'GET', body, token, raw } = {}) =>
  fetch(base + path, {
    method,
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body && !raw ? { 'Content-Type': 'application/json' } : {}), ...(raw ? { 'Content-Type': raw } : {}) },
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  });

const card = (id, over = {}) => ({
  id, noteId: 'n1', deckId: 'd1', ord: 0, type: 'review', due: 1700000000000, interval: 12.5, ease: 2500, step: 0, reps: 3, lapses: 1,
  position: 4, suspended: false, buriedUntil: 0, flag: 2, stability: 20.25, difficulty: 5.5, lastReview: 1699000000000, ...over,
});

describe('autenticação', () => {
  let token;
  it('começa sem senha e exige criar uma', async () => {
    const st = await (await call('/api/status')).json();
    expect(st).toEqual({ server: true, configured: false, authed: false });
    expect((await call('/api/collection')).status).toBe(401);
    expect((await call('/api/setup', { method: 'POST', body: { password: '123' } })).status).toBe(400);
    const r = await call('/api/setup', { method: 'POST', body: { password: 'segredo123' } });
    token = (await r.json()).token;
    expect(token).toHaveLength(64);
    expect((await call('/api/setup', { method: 'POST', body: { password: 'outra123' } })).status).toBe(409);
  });
  it('login, token inválido e logout', async () => {
    expect((await call('/api/login', { method: 'POST', body: { password: 'errada' } })).status).toBe(401);
    const t2 = (await (await call('/api/login', { method: 'POST', body: { password: 'segredo123' } })).json()).token;
    expect((await call('/api/info', { token: t2 })).status).toBe(200);
    expect((await call('/api/info', { token: 'x'.repeat(64) })).status).toBe(401);
    await call('/api/logout', { method: 'POST', token: t2 });
    expect((await call('/api/info', { token: t2 })).status).toBe(401);
  });
  it('bloqueia após várias tentativas erradas', async () => {
    let last;
    for (let i = 0; i < 6; i++) last = await call('/api/login', { method: 'POST', body: { password: 'x' + i } });
    expect(last.status).toBe(429);
  });
});

describe('dados', () => {
  const token = () => db.createSession();
  it('guarda e devolve a coleção sem perder campos', async () => {
    const t = token();
    const col = {
      version: 1, created: 1, nextPosition: 9, settings: { theme: 'dark', dayStartHour: 4 },
      decks: { d1: { id: 'd1', name: 'Inglês::Verbos', presetId: 'default', description: 'oi', collapsed: true } },
      presets: { default: { id: 'default', name: 'Padrão', newPerDay: 20, learningSteps: [1, 10] } },
      noteTypes: { basic: { id: 'basic', name: 'Básico', kind: 'standard', fields: [{ name: 'Frente' }], templates: [{ name: 'C1', front: '{{Frente}}', back: 'x' }], css: '.card{}' } },
      notes: { n1: { id: 'n1', noteTypeId: 'basic', fields: ['olá <b>mundo</b> ✓'], tags: ['a', 'b'], created: 5, modified: 6 } },
      cards: { c1: card('c1') },
      revlog: [{ id: 'r1', cardId: 'c1', deckId: 'd1', time: 10, rating: 3, kind: 'review', interval: 12.5, lastInterval: 5, ease: 2500, durationMs: 4000 }],
      extraLimits: [{ day: 20000, deckId: 'd1', newExtra: 5, reviewExtra: 0 }],
    };
    const put = await (await call('/api/collection', { method: 'PUT', token: t, body: { collection: col } })).json();
    const got = await (await call('/api/collection', { token: t })).json();
    expect(got.rev).toBe(put.rev);
    expect(got.empty).toBe(false);
    expect(got.collection).toEqual(col);
  });

  it('sync incremental: upsert, delete, revlog e detecção de outro aparelho', async () => {
    const t = token();
    const rev0 = (await (await call('/api/rev', { token: t })).json()).rev;
    let r = await (await call('/api/sync', { method: 'POST', token: t, body: {
      baseRev: rev0, cards: { upsert: [card('c1', { reps: 9, suspended: true }), card('c2')] }, notes: { delete: [] },
    } })).json();
    expect(r).toEqual({ rev: rev0 + 1, behind: false });
    let col = (await (await call('/api/collection', { token: t })).json()).collection;
    expect(col.cards.c1.reps).toBe(9);
    expect(col.cards.c1.suspended).toBe(true);
    expect(Object.keys(col.cards).sort()).toEqual(['c1', 'c2']);

    // outro aparelho (baseRev antigo)
    r = await (await call('/api/sync', { method: 'POST', token: t, body: { baseRev: rev0, cards: { delete: ['c2'] }, revlog: { add: [{ id: 'r2', cardId: 'c1', deckId: 'd1', time: 20, rating: 1, kind: 'review', interval: 1, lastInterval: 12, ease: 2300, durationMs: 100 }] } } })).json();
    expect(r.behind).toBe(true);
    col = (await (await call('/api/collection', { token: t })).json()).collection;
    expect(Object.keys(col.cards)).toEqual(['c1']);
    expect(col.revlog.map((x) => x.id)).toEqual(['r1', 'r2']);

    // sem mudanças não incrementa a revisão
    const rev1 = r.rev;
    r = await (await call('/api/sync', { method: 'POST', token: t, body: { baseRev: rev1 } })).json();
    expect(r).toEqual({ rev: rev1, behind: false });
  });

  it('mídia: envia, lê, lista e apaga', async () => {
    const t = token();
    const bytes = Buffer.from([1, 2, 3, 250]);
    expect((await call('/api/media/foto%20um.png', { method: 'PUT', token: t, body: bytes, raw: 'image/png' })).status).toBe(200);
    const got = await call('/api/media/foto%20um.png', { token: t });
    expect(got.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await got.arrayBuffer())).toEqual(bytes);
    expect(await (await call('/api/media', { token: t })).json()).toEqual([{ name: 'foto um.png', size: 4 }]);
    expect((await call('/api/media/..%2Fx', { token: t })).status).toBe(400);
    await call('/api/media/foto%20um.png', { method: 'DELETE', token: t });
    expect((await call('/api/media/foto%20um.png', { token: t })).status).toBe(404);
  });

  it('backup devolve um arquivo SQLite válido', async () => {
    const r = await call('/api/backup', { token: token() });
    const buf = Buffer.from(await r.arrayBuffer());
    expect(buf.subarray(0, 15).toString()).toBe('SQLite format 3');
  });
});
