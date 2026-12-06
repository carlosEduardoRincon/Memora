import { useState } from 'react';
import { authenticate, useStatus } from '../core/store';

export function AuthScreen() {
  const st = useStatus();
  const email = st.authKind === 'email';
  const firstRun = st.appState === 'needs-setup'; // servidor próprio sem senha
  const [signup, setSignup] = useState(false);
  const [mail, setMail] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [info, setInfo] = useState('');
  const creating = email ? signup : firstRun;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setInfo('');
    if (creating && pw !== pw2) { setErr('As senhas não coincidem.'); return; }
    if (creating && pw.length < 6) { setErr('Use ao menos 6 caracteres na senha.'); return; }
    setBusy(true);
    try {
      const r = await authenticate(creating ? 'signup' : 'signin', mail, pw);
      if (r.confirmEmail) {
        setInfo('Conta criada! Enviamos um e-mail de confirmação: abra-o, clique no link e depois volte aqui para entrar.');
        setSignup(false);
        setPw('');
        setPw2('');
      }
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
        {email ? (
          <p className="muted">{creating ? 'Crie sua conta. Seus cartões ficam guardados na nuvem e só você tem acesso a eles.' : 'Entre para acessar seus cartões.'}</p>
        ) : firstRun ? (
          <p className="muted">Primeiro acesso. Crie uma senha para proteger seus cartões. Ela será pedida em cada aparelho novo.</p>
        ) : (
          <p className="muted">Digite sua senha para acessar seus cartões.</p>
        )}
        {st.error && !err && <p className="warn">{st.error}</p>}
        {info && <p className="ok-msg">{info}</p>}
        {email && (
          <label className="field">E-mail
            <input type="email" autoFocus autoComplete="email" required value={mail} onChange={(e) => setMail(e.target.value)} />
          </label>
        )}
        <label className="field">Senha
          <input type="password" autoFocus={!email} autoComplete={creating ? 'new-password' : 'current-password'} value={pw} onChange={(e) => setPw(e.target.value)} />
        </label>
        {creating && (
          <label className="field">Repita a senha
            <input type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
          </label>
        )}
        {err && <p className="warn">{err}</p>}
        <button className="primary big" type="submit" disabled={busy || pw.length === 0 || (email && !mail)}>
          {busy ? 'Aguarde…' : creating ? (email ? 'Criar conta' : 'Criar senha e entrar') : 'Entrar'}
        </button>
        {email && (
          <button type="button" className="link-btn" onClick={() => { setSignup(!signup); setErr(''); setInfo(''); }}>
            {signup ? 'Já tenho conta: entrar' : 'Não tenho conta: criar uma'}
          </button>
        )}
        {!email && firstRun && <p className="muted small">Mínimo de 6 caracteres. Se esquecer, é preciso redefinir direto no servidor (npm run reset-password).</p>}
      </form>
    </div>
  );
}

export function Unreachable() {
  const st = useStatus();
  return (
    <div className="auth">
      <div className="box auth-box">
        <h1>Sem conexão</h1>
        <p className="muted">Não consegui falar com o servidor e este aparelho ainda não tem uma cópia dos seus dados.</p>
        {st.error && <p className="warn">{st.error}</p>}
        <button className="primary" onClick={() => location.reload()}>Tentar de novo</button>
      </div>
    </div>
  );
}
