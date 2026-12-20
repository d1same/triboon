package app.triboon.tv;

/**
 * Duration resolution and provisional-clamp guards for native ExoPlayer playback (Issue 15).
 *
 * Piped remux/transcode/HLS streams initially report only the first buffered chunk (~8s) as
 * ExoPlayer's duration even when startOffset == 0. Treating that provisional chunk duration as
 * authoritative clamped 45% Trakt/percent resumes down to ~8s instead of 2,700s.
 */
public final class NativeDuration {
    public static final long MIN_RELIABLE_DURATION_MS = 30_000L;

    private NativeDuration() {}

    /**
     * Resolves the effective movie/episode duration in ms.
     * Prefers server/probed {@code knownDurationMs} whenever playing a server-seek stream
     * (remux/transcode/HLS), when started at a non-zero offset, or when the player reports
     * an unset or provisional short (<30s) duration against a full known duration.
     */
    public static long resolveDurationMs(
            long playerDurationMs,
            long knownDurationMs,
            long startOffsetMs,
            boolean serverSeek,
            long timeUnset) {
        if (knownDurationMs > 0L && (serverSeek || startOffsetMs > 0L)) {
            return knownDurationMs;
        }
        if (playerDurationMs > 0L && playerDurationMs != timeUnset) {
            if (knownDurationMs >= MIN_RELIABLE_DURATION_MS && playerDurationMs < MIN_RELIABLE_DURATION_MS) {
                return knownDurationMs;
            }
            return playerDurationMs;
        }
        return knownDurationMs;
    }

    /**
     * Returns true when a direct-play duration looks provisional (<30s) compared to the pending
     * resume target (>=30s), meaning startup seek must wait instead of clamping to the short chunk.
     */
    public static boolean shouldWaitForRealDuration(
            long durationMs,
            long targetMs,
            boolean serverSeek,
            long timeUnset) {
        if (serverSeek) return false;
        if (durationMs <= 0L || durationMs == timeUnset) return false;
        return durationMs < targetMs && durationMs < MIN_RELIABLE_DURATION_MS && targetMs >= MIN_RELIABLE_DURATION_MS;
    }
}
