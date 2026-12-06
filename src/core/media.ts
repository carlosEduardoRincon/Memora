// Armazenamento de mídia (imagens/áudio), referenciada por nome nos campos,
// como na pasta collection.media do Anki: <img src="arquivo.jpg">  [sound:audio.mp3]
//  • Modo local: IndexedDB do navegador.
//  • Modo servidor: arquivos no banco SQLite do servidor, com cache no IndexedDB (offline).
import { createStore, get, set, keys, del, entries } from 'idb-keyval';
import { isServerMode } from './api';
import { getRemote } from './remote';

const localDb = createStore('memora-media', 'files');
const cacheDb = createStore('memora-media-srv', 'files');
const store = () => (isServerMode() ? cacheDb : localDb);
const urlCache = new Map<string, string>();

/** nomes (e tamanhos) conhecidos no servidor, para evitar sobrescrever arquivos diferentes */
const known = new Map<string, number>();
export function setKnownServerMedia(list: { name: string; size: number }[]): void {
  known.clear();
  for (const m of list) known.set(m.name, m.size);
}

// envios ao servidor que ainda não foram concluídos (ex.: arquivo adicionado offline)
const PENDING_KEY = '__pending_uploads__';
async function getPending(): Promise<string[]> {
  return (await get<string[]>(PENDING_KEY, cacheDb)) ?? [];
}
async function setPending(list: string[]): Promise<void> {
  await set(PENDING_KEY, [...new Set(list)], cacheDb);
}

const remoteMedia = () => {
  const r = getRemote();
  if (!r) throw new Error('Sem servidor');
  return r.media;
};

async function upload(name: string, blob: Blob): Promise<void> {
  const typed = blob.type ? blob : new Blob([blob], { type: mimeFor(name) });
  await remoteMedia().put(name, typed);
  known.set(name, blob.size);
}

/** Apaga a cópia local da mídia do servidor (ao sair da conta) */
export async function clearMediaCache(): Promise<void> {
  for (const u of urlCache.values()) URL.revokeObjectURL(u);
  urlCache.clear();
  for (const k of await keys(cacheDb)) await del(k, cacheDb);
}

/** Reenvia ao servidor os arquivos pendentes */
export async function flushMediaUploads(): Promise<void> {
  const pending = await getPending();
  if (!pending.length) return;
  const left: string[] = [];
  for (const name of pending) {
    const blob = await get<Blob>(name, cacheDb);
    if (!blob) continue;
    try { await upload(name, blob); } catch { left.push(name); }
  }
  await setPending(left);
  if (left.length) throw new Error('Alguns arquivos de mídia ainda não foram enviados');
}

/** Envia ao servidor a mídia que estava só no navegador (migração) */
export async function uploadLocalMedia(): Promise<number> {
  let n = 0;
  for (const [name, blob] of (await entries(localDb)) as [string, Blob][]) {
    await set(String(name), blob, cacheDb);
    try { await upload(String(name), blob); n++; } catch { await setPending([...(await getPending()), String(name)]); }
  }
  return n;
}

export async function saveMedia(name: string, blob: Blob, overwrite = false): Promise<string> {
  let final = name.replace(/[\\/:*?"<>|]/g, '_');
  // evita sobrescrever arquivo diferente com mesmo nome
  let clash = false;
  if (!overwrite) {
    const existing = await get<Blob>(final, store());
    const size = existing?.size ?? (isServerMode() ? known.get(final) : undefined);
    clash = size !== undefined && size !== blob.size;
  }
  if (clash) {
    const dot = final.lastIndexOf('.');
    const stem = dot > 0 ? final.slice(0, dot) : final;
    const ext = dot > 0 ? final.slice(dot) : '';
    final = `${stem}-${Date.now().toString(36)}${ext}`;
  }
  await set(final, blob, store());
  urlCache.delete(final);
  if (isServerMode()) {
    try { await upload(final, blob); } catch { await setPending([...(await getPending()), final]); }
  }
  return final;
}

export async function mediaUrl(name: string): Promise<string | null> {
  if (urlCache.has(name)) return urlCache.get(name)!;
  let blob = await get<Blob>(name, store());
  if (!blob && isServerMode()) {
    try {
      const got = await remoteMedia().get(name);
      blob = got.type ? got : new Blob([got], { type: mimeFor(name) });
      await set(name, blob, cacheDb);
    } catch { return null; }
  }
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  urlCache.set(name, url);
  return url;
}

export async function listMedia(): Promise<string[]> {
  if (isServerMode()) {
    try { return (await remoteMedia().list()).map((m) => m.name); } catch { /* usa o cache */ }
  }
  return (await keys(store())).map(String).filter((k) => k !== PENDING_KEY);
}

export async function allMedia(): Promise<[string, Blob][]> {
  if (!isServerMode()) return (await entries(localDb)) as [string, Blob][];
  const out: [string, Blob][] = [];
  for (const name of await listMedia()) {
    let blob = await get<Blob>(name, cacheDb);
    if (!blob) {
      try {
        const got = await remoteMedia().get(name);
        blob = got.type ? got : new Blob([got], { type: mimeFor(name) });
        await set(name, blob, cacheDb);
      } catch { continue; }
    }
    out.push([name, blob]);
  }
  return out;
}

export async function deleteMedia(name: string): Promise<void> {
  await del(name, store());
  if (isServerMode()) { try { await remoteMedia().remove(name); known.delete(name); } catch { /* ignore */ } }
  const u = urlCache.get(name);
  if (u) URL.revokeObjectURL(u);
  urlCache.delete(name);
}

const isExternal = (s: string) => /^(https?:|data:|blob:)/i.test(s);

/** Substitui referências locais por URLs de objeto e [sound:x] por players de áudio */
export async function resolveMedia(html: string): Promise<string> {
  const names = new Set<string>();
  for (const m of html.matchAll(/<(?:img|audio|video|source)[^>]*?\ssrc=["']([^"']+)["']/gi)) if (!isExternal(m[1])) names.add(m[1]);
  for (const m of html.matchAll(/\[sound:([^\]]+)\]/g)) names.add(m[1]);
  const map = new Map<string, string>();
  await Promise.all(
    [...names].map(async (n) => {
      const u = await mediaUrl(decodeURIComponent(n)) ?? await mediaUrl(n);
      if (u) map.set(n, u);
    })
  );
  let out = html.replace(/(<(?:img|audio|video|source)[^>]*?\ssrc=["'])([^"']+)(["'])/gi, (all, a, src, b) =>
    map.has(src) ? a + map.get(src) + b : all
  );
  out = out.replace(/\[sound:([^\]]+)\]/g, (_a, n) =>
    map.has(n)
      ? `<audio class="sound" controls preload="auto" src="${map.get(n)}"></audio>`
      : `<span class="missing-media">🔇 ${n}</span>`
  );
  return out;
}

export function mimeFor(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return (
    ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
      mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', mp4: 'video/mp4', webm: 'video/webm' } as Record<string, string>)[ext] ?? 'application/octet-stream'
  );
}
