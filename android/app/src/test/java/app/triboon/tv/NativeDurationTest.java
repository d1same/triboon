package app.triboon.tv;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class NativeDurationTest {
    private static final long TIME_UNSET = Long.MIN_VALUE + 1L;

    @Test
    public void serverSeekPrefersKnownDurationOverProvisional8sEvenAtStartOffsetZero() {
        long resolved = NativeDuration.resolveDurationMs(
                8_000L,          // ExoPlayer initial buffered chunk duration on piped remux/transcode/HLS
                6_000_000L,      // 6,000s probed/server duration
                0L,              // startOffsetMs == 0 before percent-resume remount
                true,            // serverSeek (remux/transcode/HLS)
                TIME_UNSET
        );
        assertEquals(6_000_000L, resolved);
        long resumeTarget = Math.round(resolved * 0.45);
        assertEquals(2_700_000L, resumeTarget);
    }

    @Test
    public void directPlayIgnoresProvisionalShortDurationWhenFullDurationIsKnown() {
        long resolved = NativeDuration.resolveDurationMs(
                8_000L,
                6_000_000L,
                0L,
                false,
                TIME_UNSET
        );
        assertEquals(6_000_000L, resolved);
    }

    @Test
    public void directPlayWaitsWhenOnlyProvisionalShortDurationIsAvailable() {
        assertTrue(NativeDuration.shouldWaitForRealDuration(8_000L, 2_700_000L, false, TIME_UNSET));
        assertFalse(NativeDuration.shouldWaitForRealDuration(6_000_000L, 2_700_000L, false, TIME_UNSET));
        assertFalse(NativeDuration.shouldWaitForRealDuration(8_000L, 2_700_000L, true, TIME_UNSET));
        assertFalse(NativeDuration.shouldWaitForRealDuration(TIME_UNSET, 2_700_000L, false, TIME_UNSET));
    }

    @Test
    public void directPlayUsesRealPlayerDurationWhenNoServerDurationHint() {
        long resolved = NativeDuration.resolveDurationMs(
                5_400_000L,
                0L,
                0L,
                false,
                TIME_UNSET
        );
        assertEquals(5_400_000L, resolved);
    }

    @Test
    public void nonZeroStartOffsetAlwaysKeepsFullKnownDuration() {
        long resolved = NativeDuration.resolveDurationMs(
                3_300_000L,
                6_000_000L,
                2_700_000L,
                false,
                TIME_UNSET
        );
        assertEquals(6_000_000L, resolved);
    }
}
