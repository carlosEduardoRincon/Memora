import { useEffect } from 'react';
import { useCollection, useStatus, acceptMigration, declineMigration, syncNow } from './core/store';
import { useHashRoute, Toasts, Dialogs, Modal } from './ui/common';
import { DeckList } from './ui/DeckList';
import { Overview, Study } from './ui/Study';
import { AddNote } from './ui/Editor';
import { Browser } from './ui/Browser';
import { Stats } from './ui/Stats';
import { DeckOptions } from './ui/DeckOptions';
import { NoteTypes } from './ui/NoteTypes';
import { ImportExport } from './ui/ImportExport';
import { SettingsPage } from './ui/Settings';
import { AuthScreen, Unreachable } from './ui/Auth';

const NAV: [string, string, string][] = [
  ['', 'Baralhos', '🗂'],
  ['add', 'Adicionar', '＋'],
  ['browse', 'Navegar', '🔍'],
  ['stats', 'Estatísticas', '📊'],
  ['import', 'Importar', '⇅'],
  ['settings', 'Config.', '⚙'],
];

function SyncBadge() {
  const st = useStatus();
  if (st.mode !== 'server') return null;
  const map = {
    synced: ['✓', 'Salvo no servidor', 'ok'],
    saving: ['⟳', 'Salvando…', 'busy'],
    offline: ['⚠', 'Sem conexão: as alterações serão enviadas quando voltar', 'warn'],
    error: ['⚠', 'Erro ao salvar: ' + st.error, 'warn'],
    local: ['', '', ''],
  } as const;
  const [icon, text, cls] = map[st.sync];
  return (
    <button className={'sync-badge ' + cls} title={text} onClick={() => void syncNow()} aria-label={text}>
      <span aria-hidden>{icon}</span><span className="sync-text">{st.sync === 'synced' ? 'Salvo' : st.sync === 'saving' ? 'Salvando' : 'Offline'}</span>
    </button>
  );
}

export function App() {
  const st = useStatus();
  if (st.appState === 'loading') return <div className="loading">Carregando…</div>;
  if (st.appState === 'needs-setup' || st.appState === 'needs-login') return <><AuthScreen /></>;
  if (st.appState === 'unreachable') return <Unreachable />;
  return <MainApp />;
}

function MigrationPrompt() {
  const st = useStatus();
  if (!st.pendingMigration) return null;
  const { cards, notes } = st.pendingMigration;
  return (
    <Modal title="Dados deste navegador encontrados" onClose={declineMigration} footer={
      <>
        <button onClick={declineMigration}>Agora não</button>
        <button className="primary" onClick={() => void acceptMigration()}>Enviar para o servidor</button>
      </>
    }>
      <p>O servidor está vazio, mas este navegador tem <b>{notes}</b> notas e <b>{cards}</b> cartões guardados localmente.</p>
      <p className="muted">Quer enviá-los para o banco de dados do servidor? Os dados locais não são apagados.</p>
    </Modal>
  );
}

function MainApp() {
  const col = useCollection();
  const route = useHashRoute();
  const [page, a, b] = route;

  useEffect(() => {
    const apply = () => {
      const dark = col.settings.theme === 'dark' || (col.settings.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.classList.toggle('dark', dark);
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    };
    apply();
    const mq = matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [col.settings.theme]);

  let content;
  switch (page) {
    case 'overview': content = <Overview deckId={a} />; break;
    case 'study': content = <Study key={a} deckId={a} />; break;
    case 'add': content = <AddNote deckId={a} />; break;
    case 'browse': content = <Browser key={a ?? ''} initialQuery={a} />; break;
    case 'stats': content = <Stats key={a ?? ''} deckId={a} />; break;
    case 'options': content = <DeckOptions key={a} deckId={a} />; break;
    case 'notetypes': content = <NoteTypes />; break;
    case 'import': content = <ImportExport exportDeck={a === 'export' ? b : undefined} />; break;
    case 'settings': content = <SettingsPage />; break;
    default: content = <DeckList />;
  }

  const studying = page === 'study';
  return (
    <div className={'app' + (studying ? ' studying' : '')}>
      {!studying && (
        <header className="topbar">
          <a className="brand" href="#/"><img src="./icon.svg" alt="" /> Memora</a>
          <nav>
            {NAV.map(([p, label, icon]) => (
              <a key={p} href={'#/' + p} className={(page ?? '') === p || (p === '' && (page === 'overview' || page === 'options')) ? 'active' : ''}>
                <span className="nav-icon" aria-hidden>{icon}</span><span className="nav-label">{label}</span>
              </a>
            ))}
          </nav>
          <SyncBadge />
        </header>
      )}
      <main>{content}</main>
      <MigrationPrompt />
      <Toasts />
      <Dialogs />
    </div>
  );
}
