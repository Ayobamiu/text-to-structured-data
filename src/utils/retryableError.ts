/**
 * Is a failure worth retrying?
 *
 * The OpenAI and Anthropic SDKs put the HTTP status on `error.status`. A
 * 400/401/403/404/422 is the request itself being wrong — a bad schema, a dead
 * API key — and the same request will fail the same way on every retry.
 * Retrying those only burns minutes while the user watches a spinner
 * (2026-11-23: a dead CLAUDE_API_KEY plus an invalid schema ran 21 attempts
 * over 19 minutes on demo session 558dc746).
 *
 * 408, 409, 429 and 5xx are transient; anything without a status (network
 * errors, our own thrown Errors) stays retryable as before.
 */

const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 422]);

export interface FailureInfo {
  status?: number;
  retryable?: boolean;
}

export function failureInfo(err: unknown): FailureInfo {
  if (!err || typeof err !== 'object') return {};
  const e = err as { status?: unknown; retryable?: unknown };
  const info: FailureInfo = {};
  if (typeof e.status === 'number') info.status = e.status;
  if (typeof e.retryable === 'boolean') info.retryable = e.retryable;
  return info;
}

export function isRetryable(info: FailureInfo | null | undefined): boolean {
  if (!info) return true;
  if (info.retryable === false) return false;
  if (typeof info.status === 'number' && PERMANENT_HTTP_STATUSES.has(info.status)) return false;
  return true;
}

/** An Error that carries the status/retryability of the failure it wraps. */
export function wrapFailure(message: string, info: FailureInfo | null | undefined): Error {
  const err = new Error(message) as Error & FailureInfo;
  if (info?.status !== undefined) err.status = info.status;
  err.retryable = isRetryable(info);
  return err;
}
