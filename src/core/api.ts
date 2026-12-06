// Cliente da API do servidor Memora (SQLite). Se o servidor não existir (ex.: GitHub Pages),
// o app continua funcionando em "modo local" com IndexedDB.

const TOKEN_KEY = 'memora-token';

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function getToken(): string {
  try { return localStorage.getItem(TOKEN_KEY) ?? ''; } catch { return ''; }
}
export function setToken(t: string): void {
  try { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

export function apiUrl(path: string): string {
  return new URL('api/' + path, document.baseURI).toString();
}

export async function api<T = unknown>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const t = getToken();
  if (t) headers.set('Authorization', 'Bearer ' + t);
  let body = init.body;
  if (init.json !== undefined) { headers.set('Content-Type', 'application/json'); body = JSON.stringify(init.json); }
  let res: Response;
  try {
    res = await fetch(apiUrl(path), { ...init, headers, body, cache: 'no-store' });
  } catch {
    throw new ApiError(0, 'Sem conexão com o servidor');
  }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* ignore */ }
    throw new ApiError(res.status, msg);
  }
  const ct = res.headers.get('content-type') ?? '';
  return (ct.includes('application/json') ? await res.json() : await res.arrayBuffer()) as T;
}

export interface ServerStatus { server: true; configured: boolean; authed: boolean }

const MODE_KEY = 'memora-mode';
export function wasServerMode(): boolean {
  try { return localStorage.getItem(MODE_KEY) === 'server'; } catch { return false; }
}
export function rememberServerMode(v: boolean): void {
  try { if (v) localStorage.setItem(MODE_KEY, 'server'); else localStorage.removeItem(MODE_KEY); } catch { /* ignore */ }
}

/** Sinaliza ao módulo de mídia (e outros) que os dados estão no servidor */
let serverMode = false;
export const isServerMode = () => serverMode;
export const setServerMode = (v: boolean) => { serverMode = v; };

/**
 * Detecta se há um servidor Memora.
 * null = não há servidor (modo local); 'unreachable' = sem rede/servidor fora do ar.
 */
export async function probeServer(): Promise<ServerStatus | null | 'unreachable'> {
  let res: Response;
  try {
    res = await fetch(apiUrl('status'), { headers: getToken() ? { Authorization: 'Bearer ' + getToken() } : {}, cache: 'no-store' });
  } catch {
    return 'unreachable';
  }
  if (!res.ok || !(res.headers.get('content-type') ?? '').includes('application/json')) return null;
  try {
    const j = (await res.json()) as ServerStatus;
    return j && j.server === true ? j : null;
  } catch {
    return null;
  }
}
