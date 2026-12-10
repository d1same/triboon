package app.triboon.tv;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.service.dreams.DreamService;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Android TV 4K Ambient Screensaver (DreamService).
 * Uses 0 bytes of RAM while Triboon is running; instantiated by Android only when the TV idles.
 * Strictly bounds memory to at most 2 screen-sized bitmaps and recycles all bitmaps on stop.
 */
public final class TriboonDreamService extends DreamService {
    private static final long ROTATE_MS = 14000L;
    private static final int MAX_IMAGE_BYTES = 8 * 1024 * 1024;

    private static final class Slide {
        final String title;
        final String year;
        final String url;
        Slide(String title, String year, String url) {
            this.title = title;
            this.year = year;
            this.url = url;
        }
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ArrayList<Slide> slides = new ArrayList<>();
    private final SimpleDateFormat clockFmt = new SimpleDateFormat("h:mm a", Locale.US);
    private ExecutorService loader;
    private ImageView layerA;
    private ImageView layerB;
    private boolean showingA = true;
    private Bitmap bitmapA;
    private Bitmap bitmapB;
    private TextView titleView;
    private TextView metaView;
    private TextView clockView;
    private int slideIdx = 0;
    private volatile boolean active = false;

    private final Runnable rotateTask = new Runnable() {
        @Override public void run() {
            if (!active) return;
            updateClock();
            loadNextSlide();
            mainHandler.postDelayed(this, ROTATE_MS);
        }
    };

    private final Runnable clockTask = new Runnable() {
        @Override public void run() {
            if (!active) return;
            updateClock();
            mainHandler.postDelayed(this, 30000L);
        }
    };

    @Override
    public void onAttachedToWindow() {
        super.onAttachedToWindow();
        setInteractive(false);
        setFullscreen(true);
        setScreenBright(true);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF07050B);

        FrameLayout artLayer = new FrameLayout(this);
        root.addView(artLayer, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        layerA = new ImageView(this);
        layerA.setScaleType(ImageView.ScaleType.CENTER_CROP);
        layerA.setAlpha(0f);
        artLayer.addView(layerA, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        layerB = new ImageView(this);
        layerB.setScaleType(ImageView.ScaleType.CENTER_CROP);
        layerB.setAlpha(0f);
        artLayer.addView(layerB, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        View scrim = new View(this);
        scrim.setBackground(new GradientDrawable(
                GradientDrawable.Orientation.BOTTOM_TOP,
                new int[]{0xCC06040A, 0x3306040A, 0x00000000}));
        FrameLayout.LayoutParams scrimLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, dp(260), Gravity.BOTTOM);
        root.addView(scrim, scrimLp);

        LinearLayout info = new LinearLayout(this);
        info.setOrientation(LinearLayout.VERTICAL);
        titleView = new TextView(this);
        titleView.setText("Triboon");
        titleView.setTextColor(Color.WHITE);
        titleView.setTextSize(26);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        info.addView(titleView);

        metaView = new TextView(this);
        metaView.setText("Ambient 4K Gallery");
        metaView.setTextColor(0xCCDDD6E8);
        metaView.setTextSize(15);
        info.addView(metaView);

        FrameLayout.LayoutParams infoLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM | Gravity.START);
        infoLp.setMargins(dp(56), 0, dp(240), dp(48));
        root.addView(info, infoLp);

        clockView = new TextView(this);
        clockView.setTextColor(0xF0FFFFFF);
        clockView.setTextSize(30);
        clockView.setTypeface(Typeface.DEFAULT_BOLD);
        FrameLayout.LayoutParams clockLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM | Gravity.END);
        clockLp.setMargins(0, 0, dp(56), dp(48));
        root.addView(clockView, clockLp);

        setContentView(root);
        loadSlidesFromCache();
    }

    @Override
    public void onDreamingStarted() {
        super.onDreamingStarted();
        active = true;
        loader = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "triboon-dream");
            t.setDaemon(true);
            t.setPriority(Thread.MIN_PRIORITY);
            return t;
        });
        updateClock();
        mainHandler.removeCallbacks(rotateTask);
        mainHandler.removeCallbacks(clockTask);
        mainHandler.post(rotateTask);
        mainHandler.postDelayed(clockTask, 30000L);
    }

    @Override
    public void onDreamingStopped() {
        active = false;
        mainHandler.removeCallbacksAndMessages(null);
        if (loader != null) {
            loader.shutdownNow();
            loader = null;
        }
        releaseBitmaps();
        super.onDreamingStopped();
    }

    @Override
    public void onDetachedFromWindow() {
        active = false;
        mainHandler.removeCallbacksAndMessages(null);
        if (loader != null) {
            loader.shutdownNow();
            loader = null;
        }
        releaseBitmaps();
        super.onDetachedFromWindow();
    }

    private void loadSlidesFromCache() {
        slides.clear();
        JSONObject cache = TvHomeSync.readCache(this);
        if (cache == null) return;
        JSONArray arr = cache.optJSONArray("wallpapers");
        if (arr == null) return;
        int n = Math.min(arr.length(), 12);
        for (int i = 0; i < n; i++) {
            JSONObject s = arr.optJSONObject(i);
            if (s == null) continue;
            String url = s.optString("url", "").trim();
            if (!url.startsWith("https://image.tmdb.org/") || url.length() > 512) continue;
            slides.add(new Slide(s.optString("title", "Triboon"), s.optString("year", ""), url));
        }
    }

    private void loadNextSlide() {
        if (slides.isEmpty() || loader == null || !active) return;
        final Slide slide = slides.get(slideIdx % slides.size());
        slideIdx = (slideIdx + 1) % slides.size();
        DisplayMetrics dm = getResources().getDisplayMetrics();
        final int targetW = Math.max(1280, Math.min(3840, dm.widthPixels));
        final int targetH = Math.max(720, Math.min(2160, dm.heightPixels));
        loader.execute(() -> {
            if (!active) return;
            Bitmap decoded = downloadScaledBitmap(slide.url, targetW, targetH);
            if (decoded == null || !active) {
                if (decoded != null) decoded.recycle();
                return;
            }
            mainHandler.post(() -> {
                if (!active) {
                    decoded.recycle();
                    return;
                }
                crossfadeTo(decoded, slide);
            });
        });
    }

    private void crossfadeTo(Bitmap bmp, Slide slide) {
        ImageView incoming = showingA ? layerB : layerA;
        ImageView outgoing = showingA ? layerA : layerB;
        Bitmap oldIncoming = showingA ? bitmapB : bitmapA;
        if (showingA) bitmapB = bmp;
        else bitmapA = bmp;
        showingA = !showingA;

        incoming.setImageBitmap(bmp);
        incoming.bringToFront();
        if (oldIncoming != null && !oldIncoming.isRecycled()) {
            oldIncoming.recycle();
        }
        incoming.animate().cancel();
        outgoing.animate().cancel();
        incoming.setAlpha(0f);
        incoming.animate().alpha(1f).setDuration(900L).start();
        outgoing.animate().alpha(0f).setDuration(900L).start();

        if (titleView != null) titleView.setText(slide.title);
        if (metaView != null) metaView.setText(slide.year.isEmpty() ? "Triboon" : ("Triboon · " + slide.year));
    }

    private static Bitmap downloadScaledBitmap(String urlStr, int reqW, int reqH) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(8000);
            conn.setInstanceFollowRedirects(false);
            if (conn.getResponseCode() != 200) return null;
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            try (InputStream in = conn.getInputStream()) {
                byte[] buf = new byte[16384];
                int n;
                int total = 0;
                while ((n = in.read(buf)) >= 0) {
                    total += n;
                    if (total > MAX_IMAGE_BYTES) return null;
                    baos.write(buf, 0, n);
                }
            }
            byte[] data = baos.toByteArray();
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(data, 0, data.length, opts);
            if (opts.outWidth <= 0 || opts.outHeight <= 0) return null;
            int sample = 1;
            while ((opts.outWidth / (sample * 2)) >= reqW && (opts.outHeight / (sample * 2)) >= reqH) {
                sample *= 2;
            }
            opts.inJustDecodeBounds = false;
            opts.inSampleSize = sample;
            opts.inPreferredConfig = Bitmap.Config.RGB_565;
            return BitmapFactory.decodeByteArray(data, 0, data.length, opts);
        } catch (Throwable ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void updateClock() {
        if (clockView != null) clockView.setText(clockFmt.format(new Date()));
    }

    private void releaseBitmaps() {
        if (layerA != null) layerA.setImageDrawable(null);
        if (layerB != null) layerB.setImageDrawable(null);
        if (bitmapA != null && !bitmapA.isRecycled()) bitmapA.recycle();
        if (bitmapB != null && !bitmapB.isRecycled()) bitmapB.recycle();
        bitmapA = null;
        bitmapB = null;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
