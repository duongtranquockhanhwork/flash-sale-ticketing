/** Talks to the API. Every browser tab is one anonymous buyer. */

export class ApiError extends Error {
  constructor(status, { error = 'UNAVAILABLE', message = error, retryAfterMs } = {}) {
    super(message);
    this.status = status;
    this.code = error;
    this.retryAfterMs = retryAfterMs;
  }
}

let clockOffset = 0;

/** The server decides when a sale opens and when a hold ends, so its clock counts. */
export const now = () => Date.now() + clockOffset;

/** Waits until that moment on the server's clock, or a few weeks at most. */
export function until(time, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(resolve, Math.min(time - now(), 2 ** 31 - 1));
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

/**
 * Repeats a request while the answer is "not now": no connection, a restart, too
 * many requests. That is safe because the server treats a repeated hold or order
 * as the same one. Pass `attempts: 1` for anything else.
 */
export async function api(method, path, { attempts = 5, ...options } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      sessionStorage.token ??= (await send('POST', '/api/session', options)).token;
      const data = await send(method, path, options);
      if (data?.serverTime) clockOffset = data.serverTime - Date.now();
      return data;
    } catch (err) {
      if (!(err instanceof ApiError) || attempt >= attempts) throw err;
      if (err.status === 401) {
        delete sessionStorage.token; // from another server, get a new one
      } else if (err.status === 0 || err.status === 429 || err.status >= 500) {
        const pause = err.retryAfterMs ?? Math.min(200 * 2 ** attempt, 4000);
        await until(now() + pause * (1 + Math.random() / 4), options.signal);
      } else {
        throw err;
      }
    }
  }
}

async function send(method, path, { body, headers, signal }) {
  const { token } = sessionStorage;
  let res;
  try {
    res = await fetch(path, {
      method,
      signal,
      headers: {
        ...(token && { authorization: `Bearer ${token}` }),
        ...(body && { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
  } catch (err) {
    signal?.throwIfAborted();
    throw new ApiError(0, { message: err.message });
  }
  const data = res.status === 204 ? null : await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}
