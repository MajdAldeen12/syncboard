/** Work given up on because it took too long. */
export class TimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} took longer than ${ms} ms.`);
    this.name = "TimeoutError";
  }
}

/**
 * The outcome of `work`, or a `TimeoutError` once `ms` have passed. The work
 * itself is not stopped; whoever started it must drop what it holds.
 */
export function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(what, ms)), ms);
  });
  return Promise.race([work, expired]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * `text` without the connection string `url` or its password, as written
 * and decoded. For anything printed about a database error.
 */
export function redact(text: string, url: string | undefined): string {
  if (!url) return text;
  const secrets = [url];
  const password = /^[a-z]+:\/\/[^:@/]*:(.*)@[^@]*$/i.exec(url)?.[1];
  if (password) {
    secrets.push(password);
    try {
      secrets.push(decodeURIComponent(password));
    } catch {
      // Not percent-encoded; the raw form is enough.
    }
  }
  let result = text;
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join("[redacted]");
  }
  return result;
}
