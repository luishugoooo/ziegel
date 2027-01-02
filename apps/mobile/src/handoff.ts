import {
  AUTH_CODE,
  type BearerSession,
  type BrowserHandoffResponse,
  browserHandoff,
} from '@ziegel-app/sync-protocol';

type Pending = { origin: string; verifier: string; expiresAt: string };
export function handoff(
  origin: string,
  io: {
    proof(): Promise<{ challenge: string; verifier: string }>;
    start(challenge: string): Promise<BrowserHandoffResponse>;
    open(url: string): Promise<void>;
    read(): Promise<Pending | null>;
    write(pending: Pending | null): Promise<void>;
    exchange(code: string, verifier: string): Promise<BearerSession>;
    save(session: BearerSession): Promise<void>;
  },
) {
  let revision = 0;
  let mutations = Promise.resolve();
  let inFlight: {
    attempt: symbol;
    revision: number;
    code: string;
    promise: Promise<{ origin: string; user: BearerSession['user'] }>;
  } | null = null;
  function mutate(job: () => Promise<void>) {
    const result = mutations.then(job);
    mutations = result.catch(() => {});
    return result;
  }
  return {
    async start() {
      const id = ++revision;
      inFlight = null;
      await mutate(() => io.write(null));
      const { verifier, challenge } = await io.proof();
      const result = await io.start(challenge);
      const url = browserHandoff(origin, result);
      if (id !== revision) return;
      await mutate(() =>
        io.write({ origin, verifier, expiresAt: result.expiresAt }),
      );
      if (id !== revision) return;
      try {
        await io.open(url);
      } catch (error) {
        if (id === revision) await mutate(() => io.write(null));
        throw error;
      }
    },
    cancel() {
      revision++;
      inFlight = null;
      return mutate(() => io.write(null));
    },
    finish(rawCode: string) {
      const code = rawCode.trim();
      const id = revision;
      if (inFlight && inFlight.revision === id && inFlight.code === code)
        return inFlight.promise;
      const attempt = Symbol();
      const promise = (async () => {
        try {
          await mutations;
          const pending = await io.read();
          if (
            !pending ||
            pending.origin !== origin ||
            !(Date.parse(pending.expiresAt) > Date.now()) ||
            !AUTH_CODE.test(code) ||
            id !== revision
          )
            throw new Error('Start a new browser sign-in.');
          const session = await io.exchange(code, pending.verifier);
          await mutate(async () => {
            if (id !== revision) throw new Error('Sign-in was canceled.');
            revision++;
            await io.write(null);
            await io.save(session);
          });
          return { origin, user: session.user };
        } finally {
          if (inFlight?.attempt === attempt) inFlight = null;
        }
      })();
      inFlight = { attempt, revision: id, code, promise };
      return promise;
    },
  };
}
