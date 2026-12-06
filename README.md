# Memora

Aplicativo de **repetição espaçada** inspirado no [Anki](https://apps.ankiweb.net/). Ele roda
no navegador (computador ou celular), funciona offline e pode ser instalado como app (PWA).

Para entender os conceitos e os algoritmos, leia a [pesquisa sobre o Anki](docs/PESQUISA-ANKI.md).

## Funcionalidades

- **Baralhos hierárquicos** (`Idiomas::Inglês`), com contadores de novos, aprendendo e revisar.
- **Notas e cartões:** os tipos Básico, Básico invertido, Invertido opcional, Digitar resposta e
  **Cloze**. Você pode criar tipos próprios, com campos, modelos (`{{Campo}}`, `{{#Campo}}`,
  `{{type:}}`, `{{hint:}}`, `{{tts:}}`…) e CSS.
- **Agendamento** com **SM-2** (o clássico do Anki: passos de aprendizado, facilidade, lapsos,
  sanguessugas, fuzz) ou **FSRS-5** (o moderno, com retenção desejada configurável).
- **Estudo:** botões Errei/Difícil/Bom/Fácil com prévia do intervalo, atalhos de teclado,
  desfazer, editar durante o estudo, enterrar, suspender, bandeiras e áudio.
- **Editor rico:** negrito, itálico, listas, imagens e áudio (colar ou arrastar), atalho de
  cloze e campos fixos.
- **Navegador** com a sintaxe de busca do Anki e ações em massa.
- **Opções por predefinição:** limites diários, passos, intervalos e algoritmo.
- **Estatísticas:** previsão, revisões por dia, retenção, intervalos e sequência de dias.
- **Importa `.apkg`/`.colpkg` do Anki** (com mídia) e CSV/TSV. Exporta em TSV e faz backup completo em .zip.
- Tema claro e escuro, layout responsivo para celular.

## Como usar

```bash
npm install
npm run dev        # desenvolvimento em http://localhost:5173
npm test           # testes do núcleo (agendador, modelos, busca, importação)
npm run build      # gera a versão final em dist/
```

## Banco de dados (servidor + SQLite)

O Memora tem um **servidor com banco de dados SQLite** que guarda tudo num único arquivo
(`data/memora.db`): baralhos, notas, cartões, histórico de revisões, configurações e mídia.
Assim seus dados ficam acessíveis do computador e do celular e são fáceis de copiar.

```bash
npm install
npm start            # compila o app e sobe o servidor em http://localhost:8787
```

- **Primeiro acesso:** abra o endereço e crie uma senha. Cada aparelho novo pede a senha uma vez.
- **Offline:** cada aparelho guarda uma cópia local. Sem internet você continua estudando e as
  alterações são enviadas ao servidor quando a conexão volta (o selo no topo mostra o estado).
- **Vários aparelhos:** as alterações são enviadas de forma incremental. Ao voltar para o app, ele
  traz o que mudou em outro aparelho.
- **Migração:** se este navegador já tinha dados do modo local, o app oferece enviá-los ao servidor.
- **Backup:** Configurações → *Baixar banco de dados (.db)* gera uma cópia consistente do SQLite.
  Também dá para copiar o arquivo `data/memora.db` com o servidor parado.
- **Esqueceu a senha?** `npm run reset-password` (no servidor).
- **Variáveis:** `MEMORA_DB` (arquivo do banco), `MEMORA_PORT` (padrão 8787), `MEMORA_HOST`.
- **Docker:** `docker build -t memora .` e `docker run -p 8787:8787 -v memora-data:/data memora`.
- **Desenvolvimento:** `npm run dev:server` e, em outro terminal, `npm run dev`.

Requer Node 22 ou mais novo (usa o SQLite embutido do Node, sem dependências nativas).
Para acesso pela internet, coloque o servidor atrás de HTTPS (por exemplo, Caddy, Nginx ou o
proxy da sua hospedagem): a senha trafega a cada login.

Sem servidor (por exemplo, publicado no GitHub Pages), o app continua funcionando em **modo local**,
guardando os dados no IndexedDB do navegador.

### Publicar (GitHub Pages)

O workflow `.github/workflows/deploy.yml` publica o app a cada push na `main`. Para ativar:
**Settings → Pages → Source: GitHub Actions**. O app fica em
`https://<usuario>.github.io/<repositorio>/`. No celular, abra esse endereço e use
"Adicionar à tela inicial".

> No GitHub Pages não há servidor: os dados ficam salvos **no navegador** (IndexedDB). Faça backups
> periódicos em **Importar → Backup completo**, ou use o servidor com SQLite descrito acima.

## Atalhos (tela de estudo)

| Tecla | Ação |
|---|---|
| Espaço / Enter | Mostrar resposta; depois, "Bom" |
| 1 2 3 4 | Errei, Difícil, Bom, Fácil |
| E | Editar nota |
| Ctrl+Z | Desfazer |
| - / = | Enterrar cartão / nota |
| @ / ! | Suspender cartão / nota |
| Ctrl+1…7 | Bandeira |

## Estrutura

```
src/core/            lógica sem interface (testada com Vitest)
  types.ts           modelo de dados
  scheduler/         SM-2 (index.ts) e FSRS-5 (fsrs.ts)
  collection.ts      baralhos, notas, cartões, filas e limites
  template.ts        motor de modelos {{ }} e cloze
  search.ts          busca no estilo do Anki
  io/                importação (.apkg, texto) e backup
  api.ts, store.ts   cliente do servidor, estado e sincronização incremental
  media.ts           mídia (servidor ou IndexedDB)
src/ui/              telas em React
server/              servidor Node + SQLite (db.mjs, app.mjs, testes)
```
