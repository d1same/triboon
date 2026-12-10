package app.triboon.tv;

import android.annotation.SuppressLint;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.net.Uri;
import android.os.Build;
import android.util.Log;

import androidx.core.content.ContextCompat;
import androidx.tvprovider.media.tv.Channel;
import androidx.tvprovider.media.tv.ChannelLogoUtils;
import androidx.tvprovider.media.tv.PreviewProgram;
import androidx.tvprovider.media.tv.TvContractCompat;
import androidx.tvprovider.media.tv.WatchNextProgram;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Lightweight, event-driven Android TV Home Screen publisher.
 * Publishes Continue Watching to Android TV's native Play Next row (WatchNextPrograms),
 * publishes a pinnable Triboon Recommendations Preview Channel, and writes a tiny
 * token-free JSON cache (<= 48 KB) shared with TriboonSearchProvider & TriboonDreamService.
 * Runs only when Home updates or playback exits — zero background services or polling.
 */
final class TvHomeSync {
    private static final String TAG = "TriboonTV";
    private static final String CACHE_FILE = "tv_home_cache.json";
    private static final String CHANNEL_INTERNAL_ID = "triboon_recommended";
    private static final int MAX_CACHE_BYTES = 64 * 1024;
    private static final ExecutorService EXEC = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "triboon-tv-home");
        t.setDaemon(true);
        t.setPriority(Thread.MIN_PRIORITY);
        return t;
    });

    private TvHomeSync() {}

    static void syncAsync(Context context, String rawJson) {
        if (context == null || rawJson == null || rawJson.length() > MAX_CACHE_BYTES * 2) return;
        final Context appCtx = context.getApplicationContext();
        EXEC.execute(() -> syncNow(appCtx, rawJson));
    }

    static JSONObject readCache(Context context) {
        if (context == null) return null;
        File f = new File(context.getApplicationContext().getFilesDir(), CACHE_FILE);
        if (!f.isFile() || f.length() <= 0 || f.length() > MAX_CACHE_BYTES * 2) return null;
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[(int) f.length()];
            int read = 0;
            while (read < buf.length) {
                int n = in.read(buf, read, buf.length - read);
                if (n < 0) break;
                read += n;
            }
            return new JSONObject(new String(buf, 0, read, StandardCharsets.UTF_8));
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static void writeCache(Context ctx, String json) {
        File dir = ctx.getFilesDir();
        File tmp = new File(dir, CACHE_FILE + ".tmp");
        File target = new File(dir, CACHE_FILE);
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
            if (bytes.length > MAX_CACHE_BYTES) return;
            out.write(bytes);
            out.flush();
            if (!tmp.renameTo(target)) {
                try (FileOutputStream direct = new FileOutputStream(target)) {
                    direct.write(bytes);
                }
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        } catch (Throwable ignored) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
        }
    }

    private static void deleteCache(Context ctx) {
        try {
            File target = new File(ctx.getFilesDir(), CACHE_FILE);
            if (target.exists()) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
            }
        } catch (Throwable ignored) {}
    }

    private static void syncNow(Context ctx, String rawJson) {
        try {
            JSONObject obj = new JSONObject(rawJson);
            if (obj.optBoolean("clear", false)) {
                deleteCache(ctx);
                if (supportsTvHome(ctx)) clearTvLauncherRows(ctx);
                return;
            }
            writeCache(ctx, rawJson);
            if (!supportsTvHome(ctx)) return;
            syncWatchNext(ctx, obj.optJSONArray("watchNext"));
            syncRecommendationsChannel(ctx, obj.optJSONArray("recommendations"));
        } catch (Throwable t) {
            Log.d(TAG, "TvHomeSync skipped: " + t.getMessage());
        }
    }

    private static boolean supportsTvHome(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
        PackageManager pm = ctx.getPackageManager();
        return pm != null && pm.hasSystemFeature(PackageManager.FEATURE_LEANBACK);
    }

    private static void clearTvLauncherRows(Context ctx) {
        ContentResolver cr = ctx.getContentResolver();
        try {
            cr.delete(TvContractCompat.WatchNextPrograms.CONTENT_URI, null, null);
        } catch (Throwable ignored) {}
        try {
            long chId = findChannelId(cr);
            if (chId > 0) {
                cr.delete(TvContractCompat.buildPreviewProgramsUriForChannel(chId), null, null);
            }
        } catch (Throwable ignored) {}
    }

    // Upstream androidx.tvprovider BasePreviewProgram.Builder carries @RestrictTo(LIBRARY_GROUP) (b/134144241).
    @SuppressLint("RestrictedApi")
    private static void syncWatchNext(Context ctx, JSONArray items) {
        ContentResolver cr = ctx.getContentResolver();
        Map<String, Long> existing = new HashMap<>();
        String[] proj = new String[]{
                TvContractCompat.WatchNextPrograms._ID,
                TvContractCompat.WatchNextPrograms.COLUMN_INTERNAL_PROVIDER_ID
        };
        try (Cursor c = cr.query(TvContractCompat.WatchNextPrograms.CONTENT_URI, proj, null, null, null)) {
            if (c != null) {
                while (c.moveToNext()) {
                    long id = c.getLong(0);
                    String pid = c.getString(1);
                    if (pid != null && !pid.isEmpty()) existing.put(pid, id);
                }
            }
        } catch (Throwable ignored) {
            return;
        }

        Set<String> keep = new HashSet<>();
        int count = items == null ? 0 : Math.min(items.length(), 10);
        long now = System.currentTimeMillis();
        for (int i = 0; i < count; i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) continue;
            String key = safeKey(it.optString("key", ""));
            String title = it.optString("title", "").trim();
            if (key.isEmpty() || title.isEmpty()) continue;
            keep.add(key);

            boolean isTv = "tv".equals(it.optString("type", ""));
            boolean nextEp = it.optBoolean("nextEp", false);
            int posMs = Math.max(0, it.optInt("positionSec", 0)) * 1000;
            int durMs = Math.max(0, it.optInt("durationSec", 0)) * 1000;
            String bg = safeHttpsArt(it.optString("backdrop", ""));

            WatchNextProgram.Builder b = new WatchNextProgram.Builder()
                    .setType(isTv ? TvContractCompat.WatchNextPrograms.TYPE_TV_EPISODE
                            : TvContractCompat.WatchNextPrograms.TYPE_MOVIE)
                    .setWatchNextType(nextEp ? TvContractCompat.WatchNextPrograms.WATCH_NEXT_TYPE_NEXT
                            : TvContractCompat.WatchNextPrograms.WATCH_NEXT_TYPE_CONTINUE)
                    .setLastEngagementTimeUtcMillis(now - (i * 1000L))
                    .setTitle(title)
                    .setDescription(it.optString("subtitle", ""))
                    .setInternalProviderId(key)
                    .setIntentUri(Uri.parse("triboon://play?key=" + Uri.encode(key)))
                    .setPosterArtAspectRatio(TvContractCompat.WatchNextPrograms.ASPECT_RATIO_16_9);
            if (durMs > 0) {
                b.setDurationMillis(durMs);
                if (posMs > 0 && posMs < durMs) b.setLastPlaybackPositionMillis(posMs);
            }
            if (!bg.isEmpty()) b.setPosterArtUri(Uri.parse(bg));

            WatchNextProgram program = b.build();
            Long rowId = existing.get(key);
            try {
                if (rowId != null) {
                    cr.update(TvContractCompat.buildWatchNextProgramUri(rowId), program.toContentValues(), null, null);
                } else {
                    cr.insert(TvContractCompat.WatchNextPrograms.CONTENT_URI, program.toContentValues());
                }
            } catch (Throwable ignored) {}
        }

        for (Map.Entry<String, Long> e : existing.entrySet()) {
            if (!keep.contains(e.getKey())) {
                try {
                    cr.delete(TvContractCompat.buildWatchNextProgramUri(e.getValue()), null, null);
                } catch (Throwable ignored) {}
            }
        }
    }

    private static long findChannelId(ContentResolver cr) {
        String[] proj = new String[]{
                TvContractCompat.Channels._ID,
                TvContractCompat.Channels.COLUMN_INTERNAL_PROVIDER_ID
        };
        try (Cursor c = cr.query(TvContractCompat.Channels.CONTENT_URI, proj, null, null, null)) {
            if (c != null) {
                while (c.moveToNext()) {
                    if (CHANNEL_INTERNAL_ID.equals(c.getString(1))) return c.getLong(0);
                }
            }
        } catch (Throwable ignored) {}
        return -1L;
    }

    private static long ensureChannel(Context ctx, ContentResolver cr) {
        long existing = findChannelId(cr);
        if (existing > 0) return existing;
        try {
            Channel channel = new Channel.Builder()
                    .setType(TvContractCompat.Channels.TYPE_PREVIEW)
                    .setDisplayName("Triboon")
                    .setDescription("Trending & Recommended on Triboon")
                    .setAppLinkIntentUri(Uri.parse("triboon://open"))
                    .setInternalProviderId(CHANNEL_INTERNAL_ID)
                    .build();
            Uri chUri = cr.insert(TvContractCompat.Channels.CONTENT_URI, channel.toContentValues());
            if (chUri == null) return -1L;
            long chId = ContentUris.parseId(chUri);
            if (chId > 0) {
                storeChannelLogo(ctx, chId);
                TvContractCompat.requestChannelBrowsable(ctx, chId);
            }
            return chId;
        } catch (Throwable ignored) {
            return -1L;
        }
    }

    private static void storeChannelLogo(Context ctx, long chId) {
        try {
            Drawable d = ContextCompat.getDrawable(ctx, R.drawable.ic_launcher);
            if (d == null) return;
            Bitmap bmp = Bitmap.createBitmap(160, 160, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bmp);
            d.setBounds(0, 0, 160, 160);
            d.draw(canvas);
            ChannelLogoUtils.storeChannelLogo(ctx, chId, bmp);
            bmp.recycle();
        } catch (Throwable ignored) {}
    }

    // Upstream androidx.tvprovider BasePreviewProgram.Builder carries @RestrictTo(LIBRARY_GROUP) (b/134144241).
    @SuppressLint("RestrictedApi")
    private static void syncRecommendationsChannel(Context ctx, JSONArray items) {
        if (items == null || items.length() == 0) return;
        ContentResolver cr = ctx.getContentResolver();
        long chId = ensureChannel(ctx, cr);
        if (chId <= 0) return;

        try {
            cr.delete(TvContractCompat.buildPreviewProgramsUriForChannel(chId), null, null);
        } catch (Throwable ignored) {}

        int count = Math.min(items.length(), 12);
        for (int i = 0; i < count; i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) continue;
            String key = safeKey(it.optString("key", ""));
            String title = it.optString("title", "").trim();
            String bg = safeHttpsArt(it.optString("backdrop", ""));
            if (key.isEmpty() || title.isEmpty() || bg.isEmpty()) continue;

            boolean isTv = "tv".equals(it.optString("type", ""));
            PreviewProgram program = new PreviewProgram.Builder()
                    .setChannelId(chId)
                    .setType(isTv ? TvContractCompat.PreviewPrograms.TYPE_TV_SERIES
                            : TvContractCompat.PreviewPrograms.TYPE_MOVIE)
                    .setTitle(title)
                    .setDescription(it.optString("subtitle", ""))
                    .setPosterArtUri(Uri.parse(bg))
                    .setPosterArtAspectRatio(TvContractCompat.PreviewPrograms.ASPECT_RATIO_16_9)
                    .setIntentUri(Uri.parse("triboon://open?key=" + Uri.encode(key)))
                    .setInternalProviderId(key)
                    .setWeight(count - i)
                    .build();
            try {
                cr.insert(TvContractCompat.PreviewPrograms.CONTENT_URI, program.toContentValues());
            } catch (Throwable ignored) {}
        }
    }

    private static String safeKey(String raw) {
        if (raw == null) return "";
        String k = raw.trim();
        if (k.length() > 120) return "";
        if (k.matches("^(?:tmdb:(?:movie|tv):\\d+(?::s\\d+e\\d+)?|local:[A-Za-z0-9._-]+:\\d+)$")) {
            return k;
        }
        return "";
    }

    private static String safeHttpsArt(String raw) {
        if (raw == null) return "";
        String u = raw.trim();
        if (u.startsWith("https://image.tmdb.org/") && u.length() < 512) return u;
        return "";
    }
}
