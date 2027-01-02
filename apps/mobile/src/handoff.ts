import {
  AUTH_CODE,
  type BearerSession,
  type BrowserHandoffResponse,
  browserHandoff,
  callbackCode,
} from '@ziegel-app/sync-protocol';

type Pending = { origin: string; verifier: string; expiresAt: string };
export type HandoffOpenResult =
  | { type: 'success'; url: string }
  | { type: 'cancel' | 'dismiss' | 'locked' | 'opened' }
  | undefined;
export type HandoffSession = { origin: string; user: BearerSession['user'] };
export type HandoffStartResult =
  | { status: 'signed-in'; session: HandoffSession }
  | { status: 'canceled' }
  | { status: 'pending' };

export function handoff(
  origin: string,
  io: {
    proof(): Promise<{ challenge: string; verifier: string }>;
    start(challenge: string): Promise<BrowserHandoffResponse>;
    open(url: string): Promise<HandoffOpenResult>;
    dismiss?(): void;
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
    promise: Promise<HandoffSession>;
  } | null = null;
  function mutate(job: () => Promise<void>) {
    const result = mutations.then(job);
    mutations = result.catch(() => {});
    return result;
  }
  function clearPending(id: number) {
    if (id === revision && inFlight?.revision !== id)
      return mutate(() => io.write(null));
    return Promise.resolve();
  }
  function finish(rawCode: string) {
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
        io.dismiss?.();
        return { origin, user: session.user };
      } finally {
        if (inFlight?.attempt === attempt) inFlight = null;
      }
    })();
    inFlight = { attempt, revision: id, code, promise };
    return promise;
  }
  return {
    async start(): Promise<HandoffStartResult> {
      const id = ++revision;
      inFlight = null;
      io.dismiss?.();
      await mutate(() => io.write(null));
      const { verifier, challenge } = await io.proof();
      const result = await io.start(challenge);
      const url = browserHandoff(origin, result);
      if (id !== revision) return { status: 'canceled' };
      await mutate(() =>
        io.write({ origin, verifier, expiresAt: result.expiresAt }),
      );
      if (id !== revision) return { status: 'canceled' };
      let outcome: HandoffOpenResult;
      try {
        outcome = await io.open(url);
      } catch (error) {
        await clearPending(id);
        throw error;
      }
      if (id !== revision) return { status: 'canceled' };
      if (!outcome || outcome.type === 'opened') return { status: 'pending' };
      if (outcome.type === 'success') {
        const code = callbackCode(outcome.url);
        if (!code) {
          await clearPending(id);
          throw new Error('Sign-in did not return a valid callback.');
        }
        const session = await finish(code);
        return { status: 'signed-in', session };
      }
      await clearPending(id);
      return { status: 'canceled' };
    },
    cancel() {
      revision++;
      inFlight = null;
      io.dismiss?.();
      return mutate(() => io.write(null));
    },
    finish,
  };
}
