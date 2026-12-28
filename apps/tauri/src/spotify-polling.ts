import type { SpotifyStatus } from "./types";

export const SPOTIFY_POLL_ACTIVE_MS = 5_000;
export const SPOTIFY_POLL_IDLE_MS = 10_000;
export const SPOTIFY_POLL_FAILURE_BASE_MS = 10_000;
export const SPOTIFY_POLL_MAX_BACKOFF_MS = 60_000;
export const SPOTIFY_POLL_MIN_RETRY_AFTER_MS = 1_000;
export const SPOTIFY_POLL_MAX_RETRY_AFTER_MS = 120_000;

export interface SpotifyPollBackoffState {
  consecutiveFailures: number;
  retryAfterUntilMs: number | null;
  lastRateLimitedAtMs: number | null;
}

export interface SpotifyRateLimitInfo {
  isRateLimited: boolean;
  retryAfterMs: number | null;
}

export interface SpotifyPollFailureResult {
  nextState: SpotifyPollBackoffState;
  delayMs: number;
  isRateLimited: boolean;
}

export function createSpotifyPollBackoffState(): SpotifyPollBackoffState {
  return {
    consecutiveFailures: 0,
    retryAfterUntilMs: null,
    lastRateLimitedAtMs: null,
  };
}

function clampRetryAfterMs(ms: number): number {
  return Math.min(SPOTIFY_POLL_MAX_RETRY_AFTER_MS, Math.max(SPOTIFY_POLL_MIN_RETRY_AFTER_MS, Math.round(ms)));
}

function extractErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    if (typeof rec.message === "string") return rec.message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error ?? "");
}

/**
 * Detect HTTP 429 / Spotify rate-limit responses and extract any Retry-After delay.
 */
export function parseSpotifyRateLimit(error: unknown, nowMs = Date.now()): SpotifyRateLimitInfo {
  let retryAfterMs: number | null = null;
  let isRateLimited = false;

  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    if (rec.status === 429 || rec.statusCode === 429) {
      isRateLimited = true;
    }
    const rawRetry = rec.retryAfter ?? rec.retry_after;
    if (typeof rawRetry === "number" && Number.isFinite(rawRetry) && rawRetry > 0) {
      retryAfterMs = clampRetryAfterMs(rawRetry * 1_000);
      isRateLimited = true;
    }
  }

  const text = extractErrorText(error);
  if (/(?:^|\D)429(?:\D|$)|too many requests|rate[- ]?limit/i.test(text)) {
    isRateLimited = true;
  }

  if (retryAfterMs === null) {
    const secMatch = text.match(/retry[- ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)?/i);
    if (secMatch) {
      const secs = Number(secMatch[1]);
      if (Number.isFinite(secs) && secs > 0) {
        retryAfterMs = clampRetryAfterMs(secs * 1_000);
        isRateLimited = true;
      }
    } else {
      const dateMatch = text.match(/retry[- ]?after\s*[:=]\s*([A-Z][a-z]{2},\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT)/i);
      if (dateMatch) {
        const parsed = Date.parse(dateMatch[1]);
        if (Number.isFinite(parsed) && parsed > nowMs) {
          retryAfterMs = clampRetryAfterMs(parsed - nowMs);
          isRateLimited = true;
        }
      }
    }
  }

  return { isRateLimited, retryAfterMs };
}

export function getSteadySpotifyPollDelayMs(
  status: Pick<SpotifyStatus, "authenticated" | "now_playing"> | null,
): number {
  if (status?.authenticated && status.now_playing?.is_playing) {
    return SPOTIFY_POLL_ACTIVE_MS;
  }
  return SPOTIFY_POLL_IDLE_MS;
}

export function recordSpotifyPollSuccess(state: SpotifyPollBackoffState): SpotifyPollBackoffState {
  return {
    consecutiveFailures: 0,
    retryAfterUntilMs: null,
    lastRateLimitedAtMs: state.lastRateLimitedAtMs,
  };
}

export function recordSpotifyPollFailure(
  state: SpotifyPollBackoffState,
  error: unknown,
  nowMs = Date.now(),
): SpotifyPollFailureResult {
  const consecutiveFailures = state.consecutiveFailures + 1;
  const exponentialMs = Math.min(
    SPOTIFY_POLL_MAX_BACKOFF_MS,
    SPOTIFY_POLL_FAILURE_BASE_MS * 2 ** (consecutiveFailures - 1),
  );
  const { isRateLimited, retryAfterMs } = parseSpotifyRateLimit(error, nowMs);
  const delayMs = retryAfterMs !== null ? Math.max(retryAfterMs, SPOTIFY_POLL_MIN_RETRY_AFTER_MS) : exponentialMs;
  const retryAfterUntilMs = nowMs + delayMs;

  return {
    nextState: {
      consecutiveFailures,
      retryAfterUntilMs,
      lastRateLimitedAtMs: isRateLimited ? nowMs : state.lastRateLimitedAtMs,
    },
    delayMs,
    isRateLimited,
  };
}

export function getNextSpotifyPollDelayMs(
  state: SpotifyPollBackoffState,
  status: Pick<SpotifyStatus, "authenticated" | "now_playing"> | null,
  nowMs = Date.now(),
): number {
  if (state.retryAfterUntilMs !== null && state.retryAfterUntilMs > nowMs) {
    return Math.min(SPOTIFY_POLL_MAX_RETRY_AFTER_MS, state.retryAfterUntilMs - nowMs);
  }
  if (state.consecutiveFailures > 0) {
    return Math.min(
      SPOTIFY_POLL_MAX_BACKOFF_MS,
      SPOTIFY_POLL_FAILURE_BASE_MS * 2 ** (state.consecutiveFailures - 1),
    );
  }
  return getSteadySpotifyPollDelayMs(status);
}
