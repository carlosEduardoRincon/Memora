// Servidor HTTP do Memora: API REST (JSON) + arquivos estáticos do app.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};
const LIMIT_JSON = 256 * 1024 * 1024; // restauração de coleções grandes
const LIMIT_MEDIA = 64 * 1024 * 1024;
const MIN_PASSWORD = 6;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Conteúdo grande demais')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit = LIMIT_JSON) {
  const buf = await readBody(req, limit);
  try { return buf.length ? JSON.parse(buf.toString('utf8')) : {}; } catch { throw new HttpError(400, 'JSON inválido'); }
}

function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const data = isBuf || typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': isBuf ? 'application/octet-stream' : typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(data);
}

export function createApp(db, { staticDir = null } = {}) {
  // limitação de tentativas de login por IP
  const fails = new Map();
  const throttled = (ip) => { const f = fails.get(ip); return f && f.count >= 5 && Date.now() < f.until; };
  const fail = (ip) => {
    const f = fails.get(ip) ?? { count: 0, until: 0 };
    f.count++; f.until = Date.now() + 15 * 60_000;
    fails.set(ip, f);
  };

  const bearer = (req) => {
    const h = req.headers.authorization ?? '';
    return h.startsWith('Bearer ') ? h.slice(7) : '';
  };

  async function api(req, res, url) {
    const route = url.pathname.replace(/^\/api\//, '');
    const m = req.method;
    const ip = req.socket.remoteAddress ?? '?';

    if (route === 'status' && m === 'GET') {
      return send(res, 200, { server: true, configured: db.isConfigured(), authed: db.checkSession(bearer(req)) });
    }
    if (route === 'setup' && m === 'POST') {
      if (db.isConfigured()) throw new HttpError(409, 'O Memora já tem uma senha definida');
      const { password } = await readJson(req, 10_000);
      if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw new HttpError(400, `A senha precisa ter ao menos ${MIN_PASSWORD} caracteres`);
      db.setPassword(password);
      return send(res, 200, { token: db.createSession() });
    }
    if (route === 'login' && m === 'POST') {
      if (throttled(ip)) throw new HttpError(429, 'Muitas tentativas. Tente de novo em alguns minutos.');
      const { password } = await readJson(req, 10_000);
      if (typeof password !== 'string' || !db.verifyPassword(password)) {
        fail(ip);
        throw new HttpError(401, 'Senha incorreta');
      }
      fails.delete(ip);
      return send(res, 200, { token: db.createSession() });
    }

    // ---- daqui em diante exige sessão ----
    const token = bearer(req);
    if (!db.checkSession(token)) throw new HttpError(401, 'Não autenticado');

    if (route === 'logout' && m === 'POST') { db.deleteSession(token); return send(res, 200, { ok: true }); }
    if (route === 'password' && m === 'POST') {
      const { current, next } = await readJson(req, 10_000);
      if (!db.verifyPassword(String(current ?? ''))) throw new HttpError(401, 'Senha atual incorreta');
      if (typeof next !== 'string' || next.length < MIN_PASSWORD) throw new HttpError(400, `A nova senha precisa ter ao menos ${MIN_PASSWORD} caracteres`);
      db.setPassword(next);
      return send(res, 200, { token: db.createSession() });
    }
    if (route === 'info' && m === 'GET') return send(res, 200, db.stats());
    if (route === 'collection' && m === 'GET') {
      return send(res, 200, { rev: db.getRev(), empty: db.isEmpty(), collection: db.getCollection() });
    }
    if (route === 'collection' && m === 'PUT') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || !body.collection) throw new HttpError(400, 'Coleção ausente');
      return send(res, 200, { rev: db.replaceCollection(body.collection) });
    }
    if (route === 'sync' && m === 'POST') {
      const changes = await readJson(req);
      return send(res, 200, db.applySync(changes));
    }
    if (route === 'rev' && m === 'GET') return send(res, 200, { rev: db.getRev() });
    if (route === 'backup' && m === 'GET') {
      const file = db.snapshotTo();
      const stat = fs.statSync(file);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.sqlite3', 'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="memora-${new Date().toISOString().slice(0, 10)}.db"`, 'Cache-Control': 'no-store',
      });
      const stream = fs.createReadStream(file);
      stream.pipe(res);
      const cleanup = () => fs.rm(file, { force: true }, () => {});
      stream.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    if (route === 'media' && m === 'GET') return send(res, 200, db.listMedia());
    const mm = /^media\/(.+)$/.exec(route);
    if (mm) {
      const name = decodeURIComponent(mm[1]);
      if (!name || name.includes('/') || name.includes('\\') || name.length > 255) throw new HttpError(400, 'Nome de arquivo inválido');
      if (m === 'GET') {
        const f = db.getMedia(name);
        if (!f) throw new HttpError(404, 'Mídia não encontrada');
        return send(res, 200, Buffer.from(f.data), { 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=3600' });
      }
      if (m === 'PUT') {
        const data = await readBody(req, LIMIT_MEDIA);
        db.putMedia(name, data, req.headers['content-type']);
        return send(res, 200, { ok: true, size: data.length });
      }
      if (m === 'DELETE') { db.deleteMedia(name); return send(res, 200, { ok: true }); }
    }
    throw new HttpError(404, 'Rota não encontrada');
  }

  function serveStatic(req, res, url) {
    if (!staticDir) return send(res, 404, 'Not found');
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    let file = path.join(staticDir, rel);
    if (!file.startsWith(staticDir + path.sep) && file !== staticDir) return send(res, 403, 'Forbidden');
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(staticDir, 'index.html');
    if (!fs.existsSync(file)) return send(res, 404, 'App não compilado. Rode "npm run build".');
    const ext = path.extname(file).toLowerCase();
    const immutable = file.includes(`${path.sep}assets${path.sep}`);
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(file).pipe(res);
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Método não permitido');
      return serveStatic(req, res, url);
    } catch (e) {
      if (res.headersSent) { res.end(); return; }
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      send(res, status, { error: status === 500 ? 'Erro interno' : e.message });
    }
  });
}
