import { markPaths } from '@ziegel/ui/brand-mark';
import { ChevronRight, Cloud, Folder, Plus } from 'lucide-react';
import { useEffect, useReducer, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Session } from '../src/api';
import { device } from './bridge';
import { accountKey, Project, type ProjectRef } from './project';
import { Dialog, NameDialog, Tool } from './ui';
import { Workspace } from './Workspace';
import './style.css';

// An opaque WebView origin can expose getRandomValues but omit randomUUID.
if (!crypto.randomUUID)
  Object.defineProperty(crypto, 'randomUUID', {
    value: () => {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 15) | 64;
      bytes[8] = (bytes[8] & 63) | 128;
      return [...bytes]
        .map(
          (n, i) =>
            ([4, 6, 8, 10].includes(i) ? '-' : '') +
            n.toString(16).padStart(2, '0'),
        )
        .join('');
    },
  });
function Login({
  done,
  close,
}: {
  done: (session: Session) => void;
  close: () => void;
}) {
  const [sent, setSent] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  return (
    <Dialog title="Ziegel Sync" close={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          const data = new FormData(e.currentTarget),
            origin = String(data.get('server')).trim(),
            email = String(data.get('email')).trim();
          try {
            if (sent)
              done(await device.login(origin, email, String(data.get('code'))));
            else {
              await device.code(origin, email);
              setSent(true);
            }
          } catch (e) {
            setError(String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          Sync server
          <input
            name="server"
            type="url"
            required
            readOnly={sent}
            placeholder="https://…"
          />
        </label>
        <label>
          Email
          <input
            name="email"
            type="email"
            required
            readOnly={sent}
            autoComplete="email"
          />
        </label>
        {sent && (
          <label>
            Sign-in code
            <input
              name="code"
              required
              inputMode="numeric"
              pattern="[0-9]{6}"
              autoComplete="one-time-code"
            />
          </label>
        )}
        {error && <p className="error">{error}</p>}
        <button type="submit" className="primary" disabled={busy}>
          {sent ? 'Sign in' : 'Send code'}
        </button>
      </form>
    </Dialog>
  );
}
function App() {
  const [local, setLocal] = useState<ProjectRef[]>([]),
    [hosted, setHosted] = useState<ProjectRef[]>([]);
  const [session, setSession] = useState<Session | null>(null),
    [project, setProject] = useState<Project>();
  const [dialog, setDialog] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(true);
  const [, refresh] = useReducer((x) => x + 1, 0);
  useEffect(() => {
    const report = (e: ErrorEvent) => setError(e.message);
    const rejected = (e: PromiseRejectionEvent) => setError(String(e.reason));
    window.addEventListener('error', report);
    window.addEventListener('unhandledrejection', rejected);
    void Promise.all([device.read('home', 'local'), device.session()])
      .then(([local, session]) => {
        setLocal(JSON.parse(local ?? '[]'));
        setSession(session);
      })
      .finally(() => setBusy(false));
    return () => {
      window.removeEventListener('error', report);
      window.removeEventListener('unhandledrejection', rejected);
    };
  }, []);
  useEffect(() => {
    if (!session) {
      setHosted([]);
      return;
    }
    let cancelled = false;
    const key = accountKey(session);
    async function load() {
      const cache = await device.read('home', key);
      if (cancelled) return;
      setHosted(JSON.parse(cache ?? '[]'));
      try {
        const list = await device.projects();
        if (cancelled) return;
        setHosted(list);
        await device.write('home', [[key, JSON.stringify(list)]]);
      } catch {
        if (!cancelled)
          setError(
            'Could not refresh projects. Saved projects are available offline.',
          );
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [session]);
  async function open(ref: ProjectRef, remote = false, create = false) {
    setBusy(true);
    setError('');
    try {
      const p = new Project(ref, remote ? session : null, device, refresh);
      await p.open(create);
      if (create) {
        const next = [ref, ...local];
        await device.write('home', [['local', JSON.stringify(next)]]);
        setLocal(next);
      }
      setProject(p);
    } finally {
      setBusy(false);
    }
  }
  function list(refs: ProjectRef[], remote: boolean) {
    return refs.map((ref) => (
      <button
        type="button"
        className="entry"
        key={ref.id}
        disabled={busy}
        onClick={() => open(ref, remote)}
      >
        {remote ? <Cloud size={19} /> : <Folder size={19} />}
        <strong>{ref.name}</strong>
        <ChevronRight size={17} />
      </button>
    ));
  }
  return (
    <>
      {error && (
        <button type="button" className="error" onClick={() => setError('')}>
          {error}
        </button>
      )}
      {project ? (
        <Workspace
          project={project}
          exit={() => {
            project.close();
            setProject(undefined);
          }}
        />
      ) : (
        <main className="home">
          <h1>
            <svg
              viewBox="0 0 64 64"
              width="46"
              height="46"
              fill="currentColor"
              aria-hidden="true"
            >
              {markPaths.map((path) => (
                <path key={path} d={path} fillRule="evenodd" />
              ))}
            </svg>
            Ziegel
          </h1>
          <header>
            <strong>Synced projects</strong>
            {session ? (
              <button
                type="button"
                onClick={async () => {
                  await device.logout();
                  setSession(null);
                }}
              >
                Sign out
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                className="primary"
                onClick={() => setDialog('login')}
              >
                Sign in
              </button>
            )}
          </header>
          {session && <small>{session.user.email}</small>}
          {list(hosted, true)}
          <header>
            <strong>On this device</strong>
            <Tool
              label="New project"
              icon={Plus}
              disabled={busy}
              onClick={() => setDialog('create')}
            />
          </header>
          {list(local, false)}
          {!local.length && (
            <button
              type="button"
              disabled={busy}
              className="entry"
              onClick={() => setDialog('create')}
            >
              <Folder size={19} />
              Create a local project
            </button>
          )}
          {dialog === 'create' && (
            <NameDialog
              title="New project"
              close={() => setDialog('')}
              save={(name) =>
                void open({ id: crypto.randomUUID(), name }, false, true)
              }
            />
          )}
          {dialog === 'login' && (
            <Login
              done={(s) => {
                setSession(s);
                setDialog('');
              }}
              close={() => setDialog('')}
            />
          )}
        </main>
      )}
    </>
  );
}
const scheme = matchMedia('(prefers-color-scheme: dark)');
function theme() {
  document.documentElement.classList.toggle('dark', scheme.matches);
}
scheme.addEventListener('change', theme);
theme();
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
