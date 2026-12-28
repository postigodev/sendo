import { describe, expect, it } from "bun:test";
import {
  SPOTIFY_POLL_ACTIVE_MS,
  SPOTIFY_POLL_FAILURE_BASE_MS,
  SPOTIFY_POLL_IDLE_MS,
  SPOTIFY_POLL_MAX_BACKOFF_MS,
  SPOTIFY_POLL_MAX_RETRY_AFTER_MS,
  createSpotifyPollBackoffState,
  getNextSpotifyPollDelayMs,
  getSteadySpotifyPollDelayMs,
  parseSpotifyRateLimit,
  recordSpotifyPollFailure,
  recordSpotifyPollSuccess,
} from "../src/spotify-polling";

describe("spotify polling backoff & 429 handling (#34)", () => {
  it("uses 5s when actively playing and 10s when idle or unauthenticated", () => {
    expect(getSteadySpotifyPollDelayMs(null)).toBe(SPOTIFY_POLL_IDLE_MS);
    expect(
      getSteadySpotifyPollDelayMs({
        authenticated: true,
        now_playing: { is_playing: false } as any,
      }),
    ).toBe(SPOTIFY_POLL_IDLE_MS);
    expect(
      getSteadySpotifyPollDelayMs({
        authenticated: true,
        now_playing: { is_playing: true } as any,
      }),
    ).toBe(SPOTIFY_POLL_ACTIVE_MS);
  });

  it("detects HTTP 429 and parses numeric and HTTP-date Retry-After headers", () => {
    const num = parseSpotifyRateLimit("Spotify API returned 429 Too Many Requests (Retry-After: 18)");
    expect(num.isRateLimited).toBe(true);
    expect(num.retryAfterMs).toBe(18_000);

    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    const httpDate = parseSpotifyRateLimit(
      "429 rate limit exceeded; Retry-After: Mon, 28 Dec 2026 12:00:45 GMT",
      now,
    );
    expect(httpDate.isRateLimited).toBe(true);
    expect(httpDate.retryAfterMs).toBe(45_000);

    const obj = parseSpotifyRateLimit({ status: 429, retry_after: 500 });
    expect(obj.isRateLimited).toBe(true);
    expect(obj.retryAfterMs).toBe(SPOTIFY_POLL_MAX_RETRY_AFTER_MS);
  });

  it("applies exponential backoff on repeated failures and respects Retry-After window", () => {
    let state = createSpotifyPollBackoffState();
    const t0 = 1_000_000;

    const f1 = recordSpotifyPollFailure(state, new Error("network timeout"), t0);
    expect(f1.isRateLimited).toBe(false);
    expect(f1.delayMs).toBe(SPOTIFY_POLL_FAILURE_BASE_MS);
    state = f1.nextState;

    const f2 = recordSpotifyPollFailure(state, new Error("network timeout"), t0 + 10_000);
    expect(f2.delayMs).toBe(SPOTIFY_POLL_FAILURE_BASE_MS * 2);
    state = f2.nextState;

    const f3 = recordSpotifyPollFailure(state, "HTTP 429 Retry-After: 35", t0 + 30_000);
    expect(f3.isRateLimited).toBe(true);
    expect(f3.delayMs).toBe(35_000);
    state = f3.nextState;
    expect(getNextSpotifyPollDelayMs(state, null, t0 + 40_000)).toBe(25_000);

    // Caps exponential backoff at SPOTIFY_POLL_MAX_BACKOFF_MS
    for (let i = 0; i < 6; i++) {
      state = recordSpotifyPollFailure(state, new Error("500"), t0 + 100_000 + i * 1_000).nextState;
    }
    expect(getNextSpotifyPollDelayMs(state, null, t0 + 500_000)).toBe(SPOTIFY_POLL_MAX_BACKOFF_MS);

    // Explicit success resets backoff immediately
    state = recordSpotifyPollSuccess(state);
    expect(state.consecutiveFailures).toBe(0);
    expect(state.retryAfterUntilMs).toBeNull();
    expect(
      getNextSpotifyPollDelayMs(
        state,
        { authenticated: true, now_playing: { is_playing: true } as any },
        t0 + 500_000,
      ),
    ).toBe(SPOTIFY_POLL_ACTIVE_MS);
  });

  it("clamps retry-after delay under backward wall-clock skew", () => {
    const t0 = 2_000_000;
    const { nextState } = recordSpotifyPollFailure(
      createSpotifyPollBackoffState(),
      "HTTP 429 Retry-After: 30",
      t0,
    );
    // Simulate clock jumping backward by 1 hour
    expect(getNextSpotifyPollDelayMs(nextState, null, t0 - 3_600_000)).toBe(
      SPOTIFY_POLL_MAX_RETRY_AFTER_MS,
    );
  });
});
