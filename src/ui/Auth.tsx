import { useState } from 'react';
import { authenticate, useStatus } from '../core/store';

export function AuthScreen() {
  const st = useStatus();
  const setup = st.appState === 'needs-setup';
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    if (setup && pw !== pw2) { setErr('As senhas não coincidem.'); return; }
    setBusy(true);
    try {
      await authenticate(setup ? 'setup' : 'login', pw);
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth">
      <form className="box auth-box" onSubmit={submit}>
        <img src="./icon.svg" alt="" width={56} height={56} />
        <h1>Memora</h1>
        {setup ? (
          <p className="muted">Primeiro acesso. Crie uma senha para proteger seus cartões. Ela será pedida em cada aparelho novo.</p>
        ) : (
          <p className="muted">Digite sua senha para acessar seus cartões.</p>
        )}
        {st.error && !err && <p className="warn">{st.error}</p>}
        <label className="field">Senha
          <input type="password" autoFocus autoComplete={setup ? 'new-password' : 'current-password'} value={pw} onChange={(e) => setPw(e.target.value)} />
        </label>
        {setup && (
          <label className="field">Repita a senha
            <input type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
          </label>
        )}
        {err && <p className="warn">{err}</p>}
        <button className="primary big" type="submit" disabled={busy || pw.length === 0}>{setup ? 'Criar senha e entrar' : 'Entrar'}</button>
        {setup && <p className="muted small">Mínimo de 6 caracteres. Não há recuperação de senha: se esquecer, é preciso redefinir direto no servidor.</p>}
      </form>
    </div>
  );
}

export function Unreachable() {
  const st = useStatus();
  return (
    <div className="auth">
      <div className="box auth-box">
        <h1>Servidor inacessível</h1>
        <p className="muted">Não consegui falar com o servidor do Memora e este aparelho ainda não tem uma cópia dos seus dados.</p>
        {st.error && <p className="warn">{st.error}</p>}
        <button className="primary" onClick={() => location.reload()}>Tentar de novo</button>
      </div>
    </div>
  );
}
