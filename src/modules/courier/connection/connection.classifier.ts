// src/modules/courier/connection/connection.classifier.ts
//
// ONE shared classifier for every connection failure, used by the manual
// connection test and by the per-run history row the sync engine writes.
// Typed adapter errors (ProviderAuthError / ProviderRateLimitError /
// ProviderTemporaryError / ProviderProtocolError) win; the message heuristics
// below only cover the legacy RedX/Steadfast wrappers, which still throw
// plain Errors after logging the axios details.
//
// Messages are fixed templates: a provider response body, header or token is
// never echoed into history.

import {
  ProviderAuthError,
  ProviderProtocolError,
  ProviderRateLimitError,
  ProviderTemporaryError,
} from "../providers/adapter.types.ts";
import type { ConnectionCategory, ConnectionStep } from "./connection.types.ts";

/** Matches `axios.create({ timeout: 30000 })` in courier.service.ts. */
export const CONNECTION_REQUEST_TIMEOUT_MS = 30_000;

export interface ClassificationContext {
  providerLabel: string;
  /** null for a whole sync run. */
  step: ConnectionStep | null;
  timeoutMs?: number;
}

export interface ClassifiedFailure {
  category: ConnectionCategory;
  httpStatus: number | null;
  retryAfterMs: number | null;
  message: string;
}

function statusFromMessage(message: string): number | null {
  const named = message.match(/\b(?:status(?:\s*code)?|HTTP)\s*(\d{3})\b/i);
  if (named) return Number(named[1]);
  const bare = message.match(/\b(4\d\d|5\d\d)\b/);
  return bare ? Number(bare[1]) : null;
}

function httpStatusOf(error: any): number | null {
  const direct = Number(error?.response?.status);
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) return direct;
  return statusFromMessage(String(error?.message ?? ""));
}

function retryAfterFrom(error: any): number | null {
  if (error instanceof ProviderRateLimitError) {
    const ms = Number(error.retryAfterMs);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  const header = error?.response?.headers?.["retry-after"];
  if (header === undefined || header === null) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(String(header));
  if (Number.isFinite(date)) {
    const delta = date - Date.now();
    return delta > 0 ? delta : null;
  }
  return null;
}

const TIMEOUT_RE = /timeout|timed out|ETIMEDOUT|ECONNABORTED/i;
const NETWORK_RE =
  /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|socket hang up|network error|getaddrinfo/i;
const RATE_RE = /rate limit|too many requests|status(?:\s*code)?\s*429|HTTP\s*429/i;
const NOT_CONFIGURED_RE =
  /not configured|credentials not found|no active .*credentials|has no sandbox endpoint|base url is missing/i;
const SHAPE_RE =
  /not a list|not the expected shape|unexpected (?:response|shape)|missing list|had no list|missing the access_token/i;
/** A message that describes the login/token exchange itself. */
const LOGIN_RE =
  /rejected the (?:login|token issue|token refresh)|login (?:returned no access token|response was missing)|invalid_client|invalid_grant|\btoken (?:issue|refresh)\b/i;

function isAuthStatus(status: number | null): boolean {
  return status === 401 || status === 403;
}

/** OAuth token endpoints report a wrong client/password as 400 or 422. Only at
 *  the TOKEN step do those statuses mean "bad credential"; on a data endpoint
 *  a 400/422 is still a request-shape problem. */
const TOKEN_AUTH_STATUSES = new Set([400, 401, 403, 422]);

function isTokenAuthStatus(status: number | null, step: ConnectionStep | null): boolean {
  return step === "TOKEN" && status !== null && TOKEN_AUTH_STATUSES.has(status);
}

export function describeFailure(
  category: ConnectionCategory,
  ctx: ClassificationContext,
  details: { httpStatus?: number | null; retryAfterMs?: number | null } = {},
): string {
  const p = ctx.providerLabel;
  const httpStatus = details.httpStatus ?? null;
  const retryAfterMs = details.retryAfterMs ?? null;
  switch (category) {
    case "AUTH_FAILED":
      return ctx.step === "TOKEN"
        ? `${p} rejected the login. Check client ID, client secret, username and password.`
        : `${p} rejected the saved credential. Check the token or API key on the Credentials page.`;
    case "RATE_LIMITED": {
      const seconds = retryAfterMs ? Math.ceil(retryAfterMs / 1000) : null;
      return seconds
        ? `${p} is rate limiting requests. Retry after ${seconds}s.`
        : `${p} is rate limiting requests. Retry in a moment.`;
    }
    case "TIMEOUT": {
      const seconds = Math.round((ctx.timeoutMs ?? CONNECTION_REQUEST_TIMEOUT_MS) / 1000);
      return `${p} did not answer within ${seconds}s. Check the provider's status page and the server's network.`;
    }
    case "NETWORK":
      return `Could not reach ${p}. Check DNS, firewall and the server's internet connection.`;
    case "BAD_URL":
      return httpStatus === 404
        ? `The ${p} endpoint was not found (404). Check the base URL on the Providers page.`
        : `The ${p} base URL is not usable. Check it on the Providers page.`;
    case "SERVER_ERROR":
      return `${p} returned a server error${httpStatus ? ` (HTTP ${httpStatus})` : ""}. Try again later.`;
    case "SHAPE_MISMATCH":
      return `${p} answered, but the response was not the expected shape. Check the provider API version.`;
    case "NOT_CONFIGURED":
      return `No active ${p} credentials are saved for this environment.`;
    case "OK":
      return `${p} connection is working.`;
    default:
      return `${p} connection check failed.`;
  }
}

export function classifyProviderFailure(
  error: unknown,
  ctx: ClassificationContext,
): ClassifiedFailure {
  const status = httpStatusOf(error);
  const retryAfterMs = retryAfterFrom(error);

  let category: ConnectionCategory;
  if (error instanceof ProviderAuthError) {
    category = "AUTH_FAILED";
  } else if (error instanceof ProviderRateLimitError) {
    category = "RATE_LIMITED";
  } else if (error instanceof ProviderTemporaryError) {
    const message = String(error.message ?? "");
    if (status && status >= 500) category = "SERVER_ERROR";
    else if (TIMEOUT_RE.test(message)) category = "TIMEOUT";
    else category = "NETWORK";
  } else if (error instanceof ProviderProtocolError) {
    if (status === 404) category = "BAD_URL";
    else if (isTokenAuthStatus(status, ctx.step)) category = "AUTH_FAILED";
    else if (isAuthStatus(status)) category = "AUTH_FAILED";
    else if (status === 429) category = "RATE_LIMITED";
    else if (status && status >= 500) category = "SERVER_ERROR";
    else if (SHAPE_RE.test(String(error.message ?? ""))) category = "SHAPE_MISMATCH";
    else category = "SHAPE_MISMATCH";
  } else {
    const message = String((error as any)?.message ?? "");
    if (NOT_CONFIGURED_RE.test(message)) category = "NOT_CONFIGURED";
    else if (status === 404) category = "BAD_URL";
    else if (isTokenAuthStatus(status, ctx.step)) category = "AUTH_FAILED";
    else if (isAuthStatus(status)) category = "AUTH_FAILED";
    else if (status === 429 || RATE_RE.test(message)) category = "RATE_LIMITED";
    else if (status && status >= 500) category = "SERVER_ERROR";
    else if (TIMEOUT_RE.test(message)) category = "TIMEOUT";
    else if (NETWORK_RE.test(message)) category = "NETWORK";
    else if (SHAPE_RE.test(message)) category = "SHAPE_MISMATCH";
    else category = "SERVER_ERROR";
  }

  return {
    category,
    httpStatus: status,
    retryAfterMs,
    message: describeFailure(category, ctx, { httpStatus: status, retryAfterMs }),
  };
}

/**
 * Classify a value already stored on a sync run (`lastError`), where the typed
 * error object is gone. Same categories, same fixed messages.
 */
export function classifyStoredFailure(
  storedMessage: string | null | undefined,
  providerLabel: string,
): Pick<ClassifiedFailure, "category" | "httpStatus" | "message"> {
  const message = String(storedMessage ?? "");
  const status = statusFromMessage(message);
  const isShape = SHAPE_RE.test(message);
  // "token refresh response was missing the access_token" is a shape problem,
  // not a credential one, so a shape hit wins over the login wording.
  const isLogin = LOGIN_RE.test(message) && !isShape;
  let category: ConnectionCategory;

  if (!message) category = "SERVER_ERROR";
  else if (NOT_CONFIGURED_RE.test(message)) category = "NOT_CONFIGURED";
  else if (TIMEOUT_RE.test(message)) category = "TIMEOUT";
  else if (NETWORK_RE.test(message)) category = "NETWORK";
  else if (isAuthStatus(status)) category = "AUTH_FAILED";
  else if (status === 404) category = "BAD_URL";
  else if (status === 429 || RATE_RE.test(message)) category = "RATE_LIMITED";
  else if (status && status >= 500) category = "SERVER_ERROR";
  // Same rule as the live classifier: a login exchange answered with 400/422
  // (or no status at all) is bad credentials, not a response-shape problem.
  else if (isLogin && (status === null || TOKEN_AUTH_STATUSES.has(status))) category = "AUTH_FAILED";
  else if (SHAPE_RE.test(message)) category = "SHAPE_MISMATCH";
  else if (/401|403|unauthor|forbidden|rejected the login|invalid token|token.*expired/i.test(message)) {
    category = "AUTH_FAILED";
  } else category = "SERVER_ERROR";

  return {
    category,
    httpStatus: status,
    message: describeFailure(
      category,
      { providerLabel, step: category === "AUTH_FAILED" && isLogin ? "TOKEN" : null },
      { httpStatus: status },
    ),
  };
}
