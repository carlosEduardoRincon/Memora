import { describe, it, expect } from 'vitest';
import { __test } from './supabase';
import { defaultPreset, builtinNoteTypes } from './defaults';
import type { Card, Note, ReviewLog } from './types';

const { toDb, fromDb, enc, dec } = __test;
const uid = '11111111-1111-1111-1111-111111111111';

describe('conversão para as tabelas do Supabase', () => {
  it('cartão: ida e volta sem perder campos', () => {
    const c: Card = {
      id: 'c1', noteId: 'n1', deckId: 'd1', ord: 1, type: 'review', due: 1700000000000, interval: 12, ease: 2500, step: 0, reps: 4, lapses: 1,
      position: 7, suspended: true, buriedUntil: 5, flag: 3, stability: 20.5, difficulty: 6.25, lastReview: 1699999999999,
    };
    const row = toDb.cards(c, uid);
    expect(row.user_id).toBe(uid);
    expect(fromDb.card(row)).toEqual(c);
  });
  it('nota, baralho, preset, tipo de nota e revisão', () => {
    const n: Note = { id: 'n1', noteTypeId: 'basic', fields: ['a <b>b</b>', 'ç'], tags: ['x'], created: 1, modified: 2 };
    expect(fromDb.note(toDb.notes(n, uid))).toEqual(n);
    const d = { id: 'd1', name: 'A::B', presetId: 'default', description: '', collapsed: true };
    expect(fromDb.deck(toDb.decks(d, uid))).toEqual(d);
    const p = defaultPreset();
    expect(fromDb.preset(toDb.presets(p, uid))).toEqual(p);
    const t = builtinNoteTypes()[4];
    expect(fromDb.noteType(toDb.noteTypes(t, uid))).toEqual(t);
    const r: ReviewLog = { id: 'r1', cardId: 'c1', deckId: 'd1', time: 5, rating: 3, kind: 'review', interval: 2, lastInterval: 1, ease: 2500, durationMs: 1234 };
    expect(fromDb.log(toDb.revlog(r, uid))).toEqual(r);
  });
  it('nomes de arquivo viram chaves seguras e voltam iguais', () => {
    for (const name of ['foto.png', 'Áudio com espaço (1).mp3', '日本語/é?.jpg'.replace('/', '_'), 'a+b=c.png']) {
      const k = enc(name);
      expect(k).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(dec(k)).toBe(name);
    }
  });
});
