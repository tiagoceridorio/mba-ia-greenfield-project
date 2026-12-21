/**
 * Network error codes of Node sockets and DNS: the service (Postgres or the
 * storage) is unreachable for now, which says nothing about the video.
 */
const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/**
 * PostgreSQL SQLSTATEs of an unavailable server: class `08` (connection
 * exception) and `57P01` admin shutdown, `57P02` crash shutdown, `57P03`
 * cannot connect now (starting up / shutting down).
 */
const POSTGRES_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  '57P01',
  '57P02',
  '57P03',
]);
const POSTGRES_CONNECTION_EXCEPTION_CLASS = '08';

/**
 * Messages of `pg` without a code: "Connection terminated unexpectedly",
 * "Connection terminated due to connection timeout", "Connection terminated".
 */
const CONNECTION_TERMINATED_MESSAGE = /connection terminated/i;

/** Guards against cyclic `cause` chains. */
const MAX_DEPTH = 5;

function isTransientCode(code: unknown): boolean {
  if (typeof code !== 'string') return false;
  return (
    NETWORK_ERROR_CODES.has(code) ||
    POSTGRES_UNAVAILABLE_CODES.has(code) ||
    (code.length === 5 && code.startsWith(POSTGRES_CONNECTION_EXCEPTION_CLASS))
  );
}

/**
 * `true` when the error means Postgres or the storage could not be reached
 * (connection refused, reset, timed out, name not resolved, server shutting
 * down) — an outage of the infrastructure, not a property of the video. The
 * consumer delays such a job without spending an attempt (TD-08).
 *
 * Looks at the error, its `code`/`errno`, the `driverError` kept by TypeORM's
 * `QueryFailedError`, the `cause` chain and the `errors` of an
 * `AggregateError` (Node reports one per address when every one refuses).
 * Anything else — including the abort of the processing deadline — is not.
 */
export function isTransientInfrastructureError(
  error: unknown,
  depth = 0,
): boolean {
  if (depth > MAX_DEPTH || typeof error !== 'object' || error === null) {
    return false;
  }
  const candidate = error as {
    code?: unknown;
    errno?: unknown;
    message?: unknown;
    driverError?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (isTransientCode(candidate.code) || isTransientCode(candidate.errno)) {
    return true;
  }
  if (
    typeof candidate.message === 'string' &&
    CONNECTION_TERMINATED_MESSAGE.test(candidate.message)
  ) {
    return true;
  }
  const nested = [candidate.driverError, candidate.cause];
  if (Array.isArray(candidate.errors)) {
    nested.push(...(candidate.errors as unknown[]));
  }
  return nested.some((inner) =>
    isTransientInfrastructureError(inner, depth + 1),
  );
}
