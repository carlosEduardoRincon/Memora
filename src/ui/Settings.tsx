import { useEffect, useState } from 'react';
import { useCollection, mutate, replaceCollection, useStatus, serverInfo, logout, syncNow, localMediaCount } from '../core/store';
import { api, setToken } from '../core/api';
import { downloadBlob } from '../core/io/backup';
import { emptyCollection } from '../core/defaults';
import { addNote, ensureDeck } from '../core/collection';
import { askText, confirmBox, go, toast } from './common';
import type { Settings as S } from '../core/types';

export function createSampleDeck(): void {
  mutate((c) => {
    const d = ensureDeck(c, 'Exemplo::Como estudar');
    const basics: [string, string][] = [
      ['O que é repetição espaçada?', 'Revisar o conteúdo em intervalos crescentes, pouco antes de esquecê-lo.'],
      ['O que é a "curva do esquecimento"?', 'O declínio exponencial da memória ao longo do tempo, descrito por Hermann Ebbinghaus (1885).'],
      ['Por que <b>recordar ativamente</b> é melhor que reler?', 'Tentar lembrar fortalece a memória muito mais do que a exposição passiva (efeito de teste).'],
      ['O que significa o botão <i>Errei</i>?', 'Você não lembrou: o cartão volta para os passos de (re)aprendizado.'],
      ['Regra do "princípio mínimo" para criar cartões', 'Cada cartão deve perguntar UMA coisa, de forma curta e sem ambiguidade.'],
    ];
    for (const [f, b] of basics) addNote(c, 'basic', d.id, [f, b], ['exemplo']);
    const v = ensureDeck(c, 'Exemplo::Inglês');
    for (const [f, b] of [['dog', 'cachorro'], ['book', 'livro'], ['to learn', 'aprender'], ['to forget', 'esquecer']]) addNote(c, 'basic-reversed', v.id, [f, b], ['vocabulário']);
    addNote(c, 'cloze', d.id, ['O algoritmo {{c1::SM-2}} foi criado por {{c2::Piotr Woźniak}} para o SuperMemo; o {{c3::FSRS}} é sua alternativa moderna.', ''], ['exemplo']);
    addNote(c, 'basic-type', v.id, ['Como se diz "memória" em inglês?', 'memory'], ['vocabulário']);
  });
  toast('Baralho de exemplo criado', 'success');
}

function StorageBox() {
  const st = useStatus();
  const col = useCollection();
  const [info, setInfo] = useState<Awaited<ReturnType<typeof serverInfo>> | null>(null);
  const [localMedia, setLocalMedia] = useState(0);
  useEffect(() => {
    if (st.mode !== 'server') return;
    serverInfo().then(setInfo).catch(() => setInfo(null));
  }, [st.mode, st.sync, col.revlog.length]);
  useEffect(() => { void localMediaCount().then(setLocalMedia); }, []);

  if (st.mode !== 'server') {
    return (
      <section className="box">
        <h2>Armazenamento</h2>
        <p><b>Modo local:</b> os dados ficam no IndexedDB <i>deste navegador</i>. Para guardá-los num banco de dados SQLite no servidor
          (acessível do computador e do celular), rode o Memora com o servidor: <code>npm start</code>.</p>
        <p className="muted small">Ao abrir pelo servidor pela primeira vez, o app oferece enviar os dados que já estão neste navegador.</p>
      </section>
    );
  }

  const downloadDb = async () => {
    try {
      const buf = await api<ArrayBuffer>('backup');
      downloadBlob(new Blob([buf], { type: 'application/vnd.sqlite3' }), `memora-${new Date().toISOString().slice(0, 10)}.db`);
    } catch (e) { toast((e as Error).message, 'error'); }
  };
  const changePassword = async () => {
    const current = await askText('Senha atual');
    if (!current) return;
    const next = await askText('Nova senha', '', 'Mínimo de 6 caracteres. Os outros aparelhos precisarão entrar de novo.');
    if (!next) return;
    try {
      const r = await api<{ token: string }>('password', { method: 'POST', json: { current, next } });
      setToken(r.token);
      toast('Senha alterada', 'success');
    } catch (e) { toast((e as Error).message, 'error'); }
  };
  const stateText = { synced: 'Sincronizado', saving: 'Salvando…', offline: 'Sem conexão (alterações pendentes)', error: 'Erro: ' + st.error, local: '' }[st.sync];

  return (
    <section className="box">
      <h2>Armazenamento</h2>
      <p><b>Banco de dados no servidor (SQLite).</b> Estado: {stateText}</p>
      {info && (
        <table className="small-table">
          <tbody>
            <tr><td>Notas</td><td>{info.notes}</td></tr>
            <tr><td>Cartões</td><td>{info.cards}</td></tr>
            <tr><td>Revisões registradas</td><td>{info.revlog}</td></tr>
            <tr><td>Arquivos de mídia</td><td>{info.media}</td></tr>
            <tr><td>Versão do banco</td><td>{info.rev}</td></tr>
          </tbody>
        </table>
      )}
      {localMedia > 0 && <p className="muted small">Há {localMedia} arquivo(s) de mídia antigos guardados só neste navegador.</p>}
      <div className="row-gap" style={{ marginTop: 10 }}>
        <button onClick={() => void syncNow()}>Sincronizar agora</button>
        <button onClick={downloadDb}>Baixar banco de dados (.db)</button>
        <button onClick={changePassword}>Alterar senha</button>
        <button onClick={async () => { if (await confirmBox('Sair', 'Sair deste aparelho? Seus dados continuam no servidor.')) await logout(); }}>Sair</button>
      </div>
    </section>
  );
}

export function SettingsPage() {
  const col = useCollection();
  const s = col.settings;
  const set = <K extends keyof S>(k: K, v: S[K]) => mutate((c) => { c.settings[k] = v; });
  return (
    <div className="page narrow">
      <h1>Configurações</h1>
      <StorageBox />
      <section className="box">
        <h2>Aparência</h2>
        <label className="field">Tema
          <select value={s.theme} onChange={(e) => set('theme', e.target.value as S['theme'])}>
            <option value="auto">Automático (sistema)</option>
            <option value="light">Claro</option>
            <option value="dark">Escuro</option>
          </select>
        </label>
      </section>
      <section className="box">
        <h2>Estudo</h2>
        <label className="field">O próximo dia começa às (hora)
          <input type="number" min={0} max={23} value={s.dayStartHour} onChange={(e) => set('dayStartHour', Math.min(23, Math.max(0, +e.target.value)))} />
        </label>
        <label className="field">Aprender adiantado (minutos)
          <input type="number" min={0} max={120} value={s.learnAheadMinutes} onChange={(e) => set('learnAheadMinutes', Math.max(0, +e.target.value))} />
        </label>
        <label className="field">Ordem de novos × revisões
          <select value={s.newReviewMix} onChange={(e) => set('newReviewMix', e.target.value as S['newReviewMix'])}>
            <option value="mix">Intercalar</option>
            <option value="newFirst">Novos primeiro</option>
            <option value="reviewFirst">Revisões primeiro</option>
          </select>
        </label>
      </section>
      <section className="box">
        <h2>Coleção</h2>
        <div className="row-gap">
          <button onClick={() => go('notetypes')}>Gerenciar tipos de nota</button>
          <button onClick={createSampleDeck}>Criar baralho de exemplo</button>
          <button className="danger" onClick={async () => {
            if (!(await confirmBox('Apagar tudo', 'Apagar TODA a coleção (baralhos, notas, cartões e histórico)? Faça um backup antes.'))) return;
            if (!(await confirmBox('Tem certeza?', 'Esta ação não pode ser desfeita.'))) return;
            replaceCollection(emptyCollection());
            toast('Coleção apagada');
          }}>Apagar coleção</button>
        </div>
      </section>
      <section className="box">
        <h2>Atalhos de teclado (estudo)</h2>
        <table className="small-table">
          <tbody>
            {[
              ['Espaço / Enter', 'Mostrar resposta; depois, responder "Bom"'],
              ['1 2 3 4', 'Errei, Difícil, Bom, Fácil'],
              ['E', 'Editar nota'],
              ['Ctrl+Z ou Z', 'Desfazer'],
              ['-  /  =', 'Enterrar cartão / nota'],
              ['@  /  !', 'Suspender cartão / nota'],
              ['Ctrl+1…7', 'Bandeira'],
              ['R', 'Repetir áudio'],
              ['Ctrl+Enter (editor)', 'Adicionar / salvar'],
              ['Ctrl+Shift+C (editor)', 'Criar omissão (cloze)'],
            ].map(([k, d]) => <tr key={k}><td><kbd>{k}</kbd></td><td>{d}</td></tr>)}
          </tbody>
        </table>
      </section>
    </div>
  );
}
