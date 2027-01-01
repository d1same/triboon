package app.triboon.tv;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;

public class CastPlanTest {
    private static final String R = "http://10.0.0.5:7777/api/remux/m1?t=x";
    private static final String T = "http://10.0.0.5:7777/api/transcode/m1?t=x";
    private static final String S = "http://10.0.0.5:7777/api/stream/m1?t=x";

    @Test public void aFilmFileIsNeverSentWhenTheServerCanConvert() {
        assertEquals(Arrays.asList(R + "&ps=tv&audio=2&audioSafe=1", T + "&ps=tv&height=1080&audio=2&audioSafe=1"),
                CastPlan.streams(R, T, S, true, 2));
        assertEquals("HEVC, 4K and 10-bit start with the converted picture",
                Arrays.asList(T + "&ps=tv&height=1080&audioSafe=1", R + "&ps=tv&audioSafe=1"),
                CastPlan.streams(R, T, S, false, -1));
    }

    @Test public void thePhoneAndTheTvDoNotShareOneStream() {
        assertEquals(R + "&ps=abc12-tv&audioSafe=1", CastPlan.streams(R + "&ps=abc12", "", S, true, -1).get(0));
    }

    @Test public void oneKindOrNoneStillGivesSomethingToTry() {
        assertEquals(Collections.singletonList(R + "&ps=tv&audio=0&audioSafe=1"), CastPlan.streams(R, "", S, false, 0));
        assertEquals(Collections.singletonList(S), CastPlan.streams("", null, S, true, 0));
        assertTrue(CastPlan.streams("", "", "", true, 0).isEmpty());
    }

    @Test public void onlyPlainH264UpTo1080IsSafe() {
        assertTrue(CastPlan.pictureIsSafe("video/avc", "avc1.640028", 1080));
        assertTrue(CastPlan.pictureIsSafe("video/avc", null, 720));
        assertFalse(CastPlan.pictureIsSafe("video/avc", "avc1.6E0028", 1080));
        assertFalse(CastPlan.pictureIsSafe("video/avc", "avc1.640033", 2160));
        assertFalse(CastPlan.pictureIsSafe("video/hevc", "hvc1.2.4.L150", 1080));
        assertFalse(CastPlan.pictureIsSafe(null, null, 0));
    }

    @Test public void aBlurayIsConvertedButAWebCopyIsNot() {
        assertTrue(CastPlan.lightEnough(6_000_000_000L, 7200));
        assertFalse(CastPlan.lightEnough(30_000_000_000L, 7200));
        assertTrue("unknown size", CastPlan.lightEnough(0, 7200));
        assertTrue("unknown length", CastPlan.lightEnough(30_000_000_000L, 0));
    }

    @Test public void onlyConvertedStreamsStartAtAMinute() {
        assertEquals(R + "&start=754", CastPlan.at(R, 754));
        assertEquals(R + "&start=0", CastPlan.at(R, -3));
        assertEquals(S, CastPlan.at(S, 754));
    }

    @Test public void theSoundTrackIsReadFromAConvertedLinkOnly() {
        assertEquals(3, CastPlan.audioInUrl(R + "&start=5&audio=3&audioAac=1"));
        assertEquals(-1, CastPlan.audioInUrl(R + "&audioSafe=1"));
        assertEquals(-1, CastPlan.audioInUrl(R + "&audio="));
        assertEquals(-1, CastPlan.audioInUrl(S + "&audio=3"));
        assertEquals(-1, CastPlan.audioInUrl(null));
    }

    @Test public void aStreamThatEndsEarlyIsABreakNotTheEnd() {
        assertFalse(CastPlan.filmIsOver(1800, 7200));
        assertTrue(CastPlan.filmIsOver(7185, 7200));
        assertTrue(CastPlan.filmIsOver(1800, 0));
    }

    @Test public void onlyHouseNamesBecomeNumbers() {
        assertTrue(CastPlan.houseNameOnly("tower"));
        assertTrue(CastPlan.houseNameOnly("Tower.local"));
        assertTrue(CastPlan.houseNameOnly("nas.home.arpa"));
        assertFalse(CastPlan.houseNameOnly("10.0.0.5"));
        assertFalse(CastPlan.houseNameOnly("media.example.com"));
        assertFalse(CastPlan.houseNameOnly("[fd00::1]"));
        assertFalse(CastPlan.houseNameOnly(""));
    }

    @Test public void aLoneConvertedLinkLosesItsOwnStartMinute() {
        List<String> one = CastPlan.streams("", "", "http://10.0.0.5:7777/api/remux/m1?t=x&ps=ab&audio=1&start=300&audioSafe=1", false, 1);
        assertEquals(1, one.size());
        assertEquals("http://10.0.0.5:7777/api/remux/m1?t=x&ps=ab-tv&audio=1&audioSafe=1&start=450", CastPlan.at(one.get(0), 450));
    }
}
