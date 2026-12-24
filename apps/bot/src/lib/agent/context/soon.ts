// What the AI is told about a turn is a help, never worth a long wait: every read for it has a few seconds.
const SOON_MS = 5_000;

/** the same promise, failed when it takes too long; its caller goes on without what it would have brought */
export function soon<T>(read: PromiseLike<T>, ms = SOON_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}
