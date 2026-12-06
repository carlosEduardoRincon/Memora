// Redefine a senha do Memora direto no banco (encerra todas as sessões).
//   npm run reset-password            (pergunta a nova senha)
//   MEMORA_DB=/caminho/memora.db npm run reset-password
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbFile = path.resolve(process.env.MEMORA_DB ?? path.join(root, 'data', 'memora.db'));
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const pw = (await rl.question('Nova senha (mínimo 6 caracteres): ')).trim();
rl.close();
if (pw.length < 6) { console.error('Senha curta demais.'); process.exit(1); }
const db = openDb(dbFile);
db.setPassword(pw);
db.close();
console.log(`Senha redefinida em ${dbFile}. Todos os aparelhos precisarão entrar de novo.`);
