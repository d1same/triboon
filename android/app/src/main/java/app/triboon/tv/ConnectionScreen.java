package app.triboon.tv;

import android.animation.ValueAnimator;
import android.annotation.SuppressLint;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * Full screen shown when the saved server cannot be opened. It counts down and asks its host to try
 * again. The host decides what "try" means; this class only draws and counts.
 */
@SuppressLint("ViewConstructor")
final class ConnectionScreen extends FrameLayout {
    interface Host {
        void retryConnection();
        void changeServerFromConnection();
        void openNetworkSettings();
    }

    static final int RETRY_SECONDS = 10;
    private static final int INK = 0xFF0B0812;
    private static final int TEXT = 0xFFEDEFF3;
    private static final int MUTED = 0xFF9BA1AD;

    private final Host host;
    private final boolean tv;
    private final Handler clock = new Handler(Looper.getMainLooper());
    private final Runnable tick = this::onTick;
    private ConnectionState.Kind kind = ConnectionState.Kind.NOT_ANSWERING;
    private int secondsLeft = RETRY_SECONDS;
    private boolean trying;
    private boolean paused;
    private boolean wide;
    private int builtWidth = -1;
    private PathView path;
    private TextView title;
    private TextView message;
    private TextView status;
    private Button retry;
    private Button second;

    ConnectionScreen(Context context, boolean tv, Host host) {
        super(context);
        this.host = host;
        this.tv = tv;
        setBackgroundColor(INK);
        setClickable(true); // touches never reach the page underneath
        setVisibility(GONE);
    }

    boolean isShowing() { return getVisibility() == VISIBLE; }

    void show(ConnectionState.Kind next, boolean takeFocus) {
        kind = next;
        boolean wasShowing = isShowing();
        setVisibility(VISIBLE);
        if (title == null) build(Math.max(getWidth(), getResources().getDisplayMetrics().widthPixels));
        startCountdown();
        render();
        if (!wasShowing && takeFocus) focusRetry();
    }

    void hide() {
        clock.removeCallbacks(tick);
        trying = false;
        setVisibility(GONE);
        if (path != null) path.stop();
    }

    void showTrying() {
        clock.removeCallbacks(tick);
        trying = true;
        renderStatus();
    }

    /** Nothing counts down or animates while the app is in the background. */
    void pause() {
        paused = true;
        clock.removeCallbacks(tick);
        if (path != null) path.stop();
    }

    void resume() {
        paused = false;
        if (!isShowing()) return;
        render();
        retryNow();
    }

    /** Never two questions at once: a running one ends in show() or hide(). */
    private void retryNow() {
        if (!trying) host.retryConnection();
    }

    private void startCountdown() {
        clock.removeCallbacks(tick);
        trying = false;
        secondsLeft = RETRY_SECONDS;
        if (!paused) clock.postDelayed(tick, 1000);
    }

    private void onTick() {
        if (!isShowing() || paused || trying) return;
        secondsLeft--;
        if (secondsLeft <= 0) {
            host.retryConnection();
            return;
        }
        renderStatus();
        clock.postDelayed(tick, 1000);
    }

    /** Window focus came back: leave a focused button alone, otherwise land on Try again. */
    void keepFocus() {
        if (retry == null || retry.hasFocus() || second.hasFocus()) return;
        focusRetry();
    }

    private void focusRetry() {
        if (retry == null) return;
        if (tv) retry.requestFocus(); else requestFocus();
    }

    private void render() {
        if (title == null) return;
        int titleRes = R.string.connection_no_answer_title;
        int bodyRes = tv ? R.string.connection_no_answer_body_tv : R.string.connection_no_answer_body;
        if (kind == ConnectionState.Kind.NO_NETWORK) {
            titleRes = R.string.connection_none_title;
            bodyRes = tv ? R.string.connection_none_body_tv : R.string.connection_none_body;
        } else if (kind == ConnectionState.Kind.STARTING) {
            titleRes = R.string.connection_starting_title;
            bodyRes = R.string.connection_starting_body;
        }
        title.setText(titleRes);
        message.setText(bodyRes);
        second.setText(kind == ConnectionState.Kind.NO_NETWORK
                ? R.string.connection_network_settings : R.string.setup_change_server);
        path.setKind(kind, !paused && isShowing());
        renderStatus();
    }

    private void renderStatus() {
        if (status == null) return;
        status.setText(trying ? getResources().getString(R.string.connection_trying)
                : getResources().getString(R.string.connection_retry_in, secondsLeft));
    }

    @Override
    protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        super.onSizeChanged(w, h, oldw, oldh);
        if (w <= 0 || w == builtWidth || title == null) return;
        post(() -> {
            if (getWidth() == builtWidth) return;
            boolean secondFocused = second != null && second.hasFocus();
            build(getWidth());
            render();
            if (isShowing()) { if (secondFocused) second.requestFocus(); else focusRetry(); }
        });
    }

    private void build(int width) {
        builtWidth = width;
        wide = width >= dp(600);
        removeAllViews();
        Context c = getContext();

        ScrollView scroll = new ScrollView(c);
        scroll.setFillViewport(true);
        scroll.setFocusable(false);
        LinearLayout col = new LinearLayout(c);
        col.setOrientation(LinearLayout.VERTICAL);
        int side = tv ? dp(64) : dp(24);
        col.setPadding(side, tv ? dp(54) : dp(28), side, tv ? dp(50) : dp(24));

        WordmarkView mark = new WordmarkView(c);
        mark.setContentDescription(getResources().getString(R.string.app_name));
        col.addView(mark, new LinearLayout.LayoutParams(tv ? dp(150) : dp(118), tv ? dp(28) : dp(22)));

        path = new PathView(c, tv);
        LinearLayout.LayoutParams pathLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, tv ? dp(44) : dp(30));
        pathLp.topMargin = tv ? dp(46) : dp(40);
        col.addView(path, pathLp);

        LinearLayout labels = new LinearLayout(c);
        TextView left = text(tv ? 15 : 13, MUTED, false);
        left.setText(tv ? R.string.connection_this_tv : R.string.connection_this_device);
        TextView right = text(tv ? 15 : 13, MUTED, false);
        right.setText(R.string.connection_your_server);
        right.setGravity(Gravity.END);
        labels.addView(left, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        labels.addView(right, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        LinearLayout.LayoutParams labelsLp = matchWrap();
        labelsLp.topMargin = dp(8);
        col.addView(labels, labelsLp);

        title = text(tv ? 38 : 27, TEXT, true);
        LinearLayout.LayoutParams titleLp = matchWrap();
        titleLp.topMargin = tv ? dp(30) : dp(28);
        col.addView(title, titleLp);

        message = text(tv ? 19 : 16, MUTED, false);
        message.setLineSpacing(0, 1.2f);
        LinearLayout.LayoutParams msgLp = new LinearLayout.LayoutParams(
                wide ? Math.min(width - side * 2, dp(620)) : ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        msgLp.topMargin = dp(10);
        col.addView(message, msgLp);

        View gap = new View(c);
        col.addView(gap, new LinearLayout.LayoutParams(1, dp(24), 1));

        retry = button(true);
        retry.setText(R.string.connection_try_again);
        retry.setOnClickListener(v -> retryNow());
        second = button(false);
        second.setOnClickListener(v -> {
            if (kind == ConnectionState.Kind.NO_NETWORK) host.openNetworkSettings();
            else host.changeServerFromConnection();
        });
        status = text(tv ? 16 : 14, MUTED, false);

        LinearLayout actions = new LinearLayout(c);
        // The TV focus ring is drawn outside each button's own fill, so rows must not clip it.
        actions.setClipChildren(false);
        if (wide) {
            actions.setGravity(Gravity.CENTER_VERTICAL);
            actions.addView(retry, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(52)));
            LinearLayout.LayoutParams secondLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(52));
            secondLp.leftMargin = dp(12);
            actions.addView(second, secondLp);
            status.setGravity(Gravity.END);
            actions.addView(status, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        } else {
            actions.setOrientation(LinearLayout.VERTICAL);
            status.setGravity(Gravity.CENTER_HORIZONTAL);
            LinearLayout.LayoutParams statusLp = matchWrap();
            statusLp.bottomMargin = dp(12);
            actions.addView(status, statusLp);
            actions.addView(retry, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(50)));
            LinearLayout.LayoutParams secondLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(50));
            secondLp.topMargin = dp(8);
            actions.addView(second, secondLp);
        }
        col.addView(actions, matchWrap());

        scroll.addView(col, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        addView(scroll, new LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private LinearLayout.LayoutParams matchWrap() {
        return new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    private TextView text(int sp, int color, boolean bold) {
        TextView v = new TextView(getContext());
        v.setTextSize(sp);
        v.setTextColor(color);
        if (bold) v.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return v;
    }

    private Button button(boolean primary) {
        Button b = new Button(getContext());
        b.setAllCaps(false);
        b.setTextSize(16);
        b.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        b.setStateListAnimator(null);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setPadding(dp(26), 0, dp(26), 0);
        b.setTextColor(primary ? 0xFF111215 : TEXT);
        b.setBackground(buttonBg(primary, false));
        b.setOnFocusChangeListener((v, focused) -> v.setBackground(buttonBg(primary, focused)));
        return b;
    }

    /** Focus is a white ring with an ink gap around the fill, the same as the web player's ring. */
    private android.graphics.drawable.Drawable buttonBg(boolean primary, boolean focused) {
        GradientDrawable ring = new GradientDrawable();
        ring.setCornerRadius(dp(10));
        ring.setColor(INK);
        if (focused && tv) ring.setStroke(dp(2), TEXT);
        GradientDrawable fill = new GradientDrawable();
        fill.setCornerRadius(dp(7));
        fill.setColor(primary ? TEXT : 0xFF1C1C22);
        android.graphics.drawable.LayerDrawable layers =
                new android.graphics.drawable.LayerDrawable(new android.graphics.drawable.Drawable[] {ring, fill});
        int inset = tv ? dp(4) : 0; // room for the ring; a touch screen has no ring to make room for
        layers.setLayerInset(1, inset, inset, inset, inset);
        return layers;
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    /** The wordmark image has wide empty margins; this draws only the letters. */
    private static final class WordmarkView extends View {
        private final android.graphics.Bitmap mark;
        // Letter bounds inside native_loading_wordmark.png (1237 x 780).
        private final Rect src = new Rect(112, 262, 1076, 438);
        private final RectF dst = new RectF();
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);

        WordmarkView(Context c) {
            super(c);
            android.graphics.BitmapFactory.Options o = new android.graphics.BitmapFactory.Options();
            o.inScaled = false;
            mark = android.graphics.BitmapFactory.decodeResource(c.getResources(), R.drawable.native_loading_wordmark, o);
        }

        @Override protected void onDraw(Canvas canvas) {
            if (mark == null) return;
            float h = getWidth() * src.height() / (float) src.width();
            dst.set(0, (getHeight() - h) / 2f, getWidth(), (getHeight() + h) / 2f);
            canvas.drawBitmap(mark, src, dst, paint);
        }
    }

    /** Device, line, server. The logo's magenta square marks how far the connection gets. */
    private static final class PathView extends View {
        private final Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint dash = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mark = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path dashPath = new Path();
        private final RectF r = new RectF();
        private final boolean tv;
        private final float d;
        private ConnectionState.Kind kind = ConnectionState.Kind.NOT_ANSWERING;
        private ValueAnimator travel;
        private float at = 0.84f;

        PathView(Context c, boolean tv) {
            super(c);
            this.tv = tv;
            d = c.getResources().getDisplayMetrics().density;
            line.setStyle(Paint.Style.STROKE);
            line.setStrokeWidth(2 * d);
            line.setStrokeCap(Paint.Cap.ROUND);
            line.setStrokeJoin(Paint.Join.ROUND);
            dash.setStyle(Paint.Style.STROKE);
            dash.setStrokeWidth(2 * d);
            dash.setColor(0xFF4A4B54);
            dash.setPathEffect(new DashPathEffect(new float[] {6 * d, 8 * d}, 0));
            mark.setColor(0xFFC13BD6);
            setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        }

        void setKind(ConnectionState.Kind next, boolean animate) {
            boolean same = next == kind && (travel != null) == (next == ConnectionState.Kind.STARTING && animate);
            if (same) return;
            stop();
            kind = next;
            if (next == ConnectionState.Kind.STARTING) {
                at = 0.5f; // stands still when the system has animations turned off
                boolean on = Build26.animatorsEnabled();
                if (animate && on) {
                    travel = ValueAnimator.ofFloat(0f, 1f);
                    travel.setDuration(1900);
                    travel.setRepeatCount(ValueAnimator.INFINITE);
                    travel.addUpdateListener(a -> { at = (float) a.getAnimatedValue(); invalidate(); });
                    travel.start();
                }
            } else {
                at = next == ConnectionState.Kind.NO_NETWORK ? 0.08f : 0.84f;
            }
            invalidate();
        }

        void stop() {
            if (travel != null) { travel.cancel(); travel = null; }
        }

        @Override protected void onDetachedFromWindow() {
            stop();
            super.onDetachedFromWindow();
        }

        @Override protected void onDraw(Canvas canvas) {
            float h = getHeight();
            float cy = h / 2f;
            float icon = Math.min(h, (tv ? 36 : 26) * d);
            drawDevice(canvas, 0, cy, icon);
            drawServer(canvas, getWidth() - icon, cy, icon);

            float x0 = icon + 14 * d;
            float x1 = getWidth() - icon - 14 * d;
            boolean whole = kind == ConnectionState.Kind.STARTING;
            float stop = x0 + (x1 - x0) * at;
            line.setColor(TEXT);
            canvas.drawLine(x0, cy, whole ? x1 : stop, cy, line);
            if (!whole) {
                dashPath.reset();
                dashPath.moveTo(stop + 14 * d, cy);
                dashPath.lineTo(x1, cy);
                canvas.drawPath(dashPath, dash);
            }
            float half = (tv ? 7 : 5) * d;
            // Fades at both ends of the trip so the loop has no jump.
            float edge = travel == null ? 1f : Math.min(1f, Math.min(at, 1f - at) / 0.12f);
            mark.setAlpha(Math.round(255 * edge));
            r.set(stop - half, cy - half, stop + half, cy + half);
            canvas.drawRoundRect(r, half * 0.44f, half * 0.44f, mark);
        }

        private void drawDevice(Canvas canvas, float x, float cy, float s) {
            line.setColor(TEXT);
            float top = cy - s / 2f;
            if (tv) {
                r.set(x + s * .08f, top + s * .16f, x + s * .92f, top + s * .72f);
                canvas.drawRoundRect(r, s * .07f, s * .07f, line);
                canvas.drawLine(x + s * .33f, top + s * .88f, x + s * .67f, top + s * .88f, line);
            } else {
                r.set(x + s * .25f, top + s * .06f, x + s * .75f, top + s * .94f);
                canvas.drawRoundRect(r, s * .1f, s * .1f, line);
                canvas.drawLine(x + s * .44f, top + s * .78f, x + s * .56f, top + s * .78f, line);
            }
        }

        private void drawServer(Canvas canvas, float x, float cy, float s) {
            line.setColor(kind == ConnectionState.Kind.STARTING ? TEXT : 0xFF6B6E79);
            float top = cy - s / 2f;
            for (int i = 0; i < 2; i++) {
                float y = top + s * (i == 0 ? .14f : .54f);
                r.set(x + s * .08f, y, x + s * .92f, y + s * .32f);
                canvas.drawRoundRect(r, s * .07f, s * .07f, line);
                canvas.drawPoint(x + s * .26f, y + s * .16f, line);
            }
        }
    }

    private static final class Build26 {
        static boolean animatorsEnabled() {
            return android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.O
                    || ValueAnimator.areAnimatorsEnabled();
        }
    }
}
