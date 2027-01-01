package app.triboon.tv;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * What to send to a Chromecast, and how to read its clock back.
 *
 * A Chromecast does not play the film file itself the way this phone does: HEVC in MKV, Dolby and
 * 5.1 AAC all fail there (checked on a real Nest Hub: LOAD_FAILED and player error 102). Triboon's
 * server can send the same film as H.264 with stereo AAC from any minute, and that plays. Those
 * streams start their own clock at 0, so the minute they were started at has to be added back.
 */
final class CastPlan {
    private CastPlan() {}

    // A separate name for the TV's stream. The server keeps one converted stream per viewer and
    // film, and without this the phone and the TV would cut each other off during the handover.
    private static String forTv(String url) {
        return url.matches(".*[?&]ps=[^&]+.*") ? url.replaceFirst("([?&]ps=[^&]+)", "$1-tv") : url + "&ps=tv";
    }

    static boolean startsAnywhere(String url) {
        return url != null && (url.contains("/api/remux/") || url.contains("/api/transcode/"));
    }

    /** Only plain 8-bit H.264 up to 1080p is safe to hand over without converting the picture. */
    static boolean pictureIsSafe(String mime, String codecs, int height) {
        if (!"video/avc".equals(mime) || height > 1088) return false;
        String c = codecs == null ? "" : codecs.toLowerCase(Locale.US);
        // High 10, High 4:2:2 and High 4:4:4: no Chromecast decodes these.
        return !(c.startsWith("avc1.6e") || c.startsWith("avc1.7a") || c.startsWith("avc1.f4"));
    }

    /**
     * Chromecasts sit on weak wifi (two Nest Hubs measured 6 and 11 Mbit/s). A Blu-ray sized file sent
     * as it is would stutter there; the converted stream has a fixed, lower rate.
     */
    static boolean lightEnough(long bytes, long seconds) {
        return bytes <= 0 || seconds <= 0 || bytes * 8.0 / seconds <= 12_000_000;
    }

    /** Streams to try on the TV, best first. audio below 0 leaves the choice to the server. */
    static List<String> streams(String remuxUrl, String transcodeUrl, String playingUrl,
                                boolean pictureSafe, int audio) {
        String track = (audio >= 0 ? "&audio=" + audio : "") + "&audioSafe=1";
        String remux = usable(remuxUrl, "/api/remux/") ? forTv(remuxUrl) + track : "";
        String transcode = usable(transcodeUrl, "/api/transcode/") ? forTv(transcodeUrl) + "&height=1080" + track : "";
        List<String> out = new ArrayList<>();
        add(out, pictureSafe ? remux : transcode);
        add(out, pictureSafe ? transcode : remux);
        if (!out.isEmpty()) return out;
        // Only the link this phone plays is known. If it is a converted stream, its own start minute has
        // to go, or every skip on the TV would land there again.
        if (startsAnywhere(playingUrl)) {
            String bare = playingUrl.replaceAll("&(?:start|audioSafe)=[^&]*", "").replaceAll("[?](?:start|audioSafe)=[^&]*&", "?");
            add(out, forTv(bare) + "&audioSafe=1");
        } else add(out, playingUrl); // a server without ffmpeg can only send the file; some MP4s do play
        return out;
    }

    private static boolean usable(String url, String route) {
        return url != null && url.startsWith("http") && url.contains(route) && url.contains("?");
    }

    private static void add(List<String> out, String url) {
        if (url != null && !url.isEmpty()) out.add(url);
    }

    static String at(String stream, long titleSeconds) {
        return startsAnywhere(stream) && !stream.contains("&start=")
                ? stream + "&start=" + Math.max(0L, titleSeconds) : stream;
    }

    /** The audio= number in a converted stream's link, or -1. */
    static int audioInUrl(String url) {
        if (!startsAnywhere(url)) return -1;
        int at = url.indexOf("&audio=");
        if (at < 0) return -1;
        int from = at + 7, to = from;
        while (to < url.length() && Character.isDigit(url.charAt(to))) to++;
        if (to == from || to - from > 3) return -1;
        return Integer.parseInt(url.substring(from, to));
    }

    /** The stream ran out. Is that the end of the film, or did the connection break? */
    static boolean filmIsOver(double titleSeconds, double durationSeconds) {
        return durationSeconds <= 0 || titleSeconds >= durationSeconds - 20;
    }

    /** Chromecasts ask Google for addresses, so a name only the house knows has to become a number. */
    static boolean houseNameOnly(String host) {
        if (host == null || host.isEmpty() || host.contains(":") || host.matches("[0-9.]+")) return false;
        String h = host.toLowerCase(Locale.US);
        if (!h.contains(".")) return true;
        for (String end : new String[]{".local", ".lan", ".home", ".internal", ".localdomain", ".home.arpa"}) {
            if (h.endsWith(end)) return true;
        }
        return false;
    }
}
