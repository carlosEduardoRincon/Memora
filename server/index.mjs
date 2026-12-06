// Ponto de entrada: node server/index.mjs
//   MEMORA_DB    caminho do arquivo SQLite (padrão: ./data/memora.db)
//   MEMORA_PORT  porta (padrão: 8787)
//   MEMORA_HOST  endereço (padrão: 0.0.0.0)
//   MEMORA_STATIC pasta do app compilado (padrão: ./dist)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.mjs';
import { createApp } from './app.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbFile = path.resolve(process.env.MEMORA_DB ?? path.join(root, 'data', 'memora.db'));
const port = parseInt(process.env.MEMORA_PORT ?? '8787', 10);
const host = process.env.MEMORA_HOST ?? '0.0.0.0';
const staticDir = path.resolve(process.env.MEMORA_STATIC ?? path.join(root, 'dist'));

const db = openDb(dbFile);
const server = createApp(db, { staticDir });
server.listen(port, host, () => {
  console.log(`Memora rodando em http://localhost:${port}`);
  console.log(`Banco de dados: ${dbFile}`);
  if (!db.isConfigured()) console.log('Primeiro acesso: abra o endereço acima e crie sua senha.');
});
const stop = () => { server.close(); db.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
