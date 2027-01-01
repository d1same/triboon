package app.triboon.tv;

import android.app.Activity;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.ContextThemeWrapper;

import androidx.mediarouter.app.MediaRouteChooserDialog;
import androidx.mediarouter.media.MediaRouteSelector;
import androidx.mediarouter.media.MediaRouter;

import com.google.android.gms.cast.CastMediaControlIntent;
import com.google.android.gms.cast.MediaInfo;
import com.google.android.gms.cast.MediaLoadRequestData;
import com.google.android.gms.cast.MediaMetadata;
import com.google.android.gms.cast.MediaSeekOptions;
import com.google.android.gms.cast.MediaStatus;
import com.google.android.gms.cast.framework.CastContext;
import com.google.android.gms.cast.framework.CastSession;
import com.google.android.gms.cast.framework.CastState;
import com.google.android.gms.cast.framework.CastStateListener;
import com.google.android.gms.cast.framework.SessionManagerListener;
import com.google.android.gms.cast.framework.media.RemoteMediaClient;
import com.google.android.gms.common.ConnectionResult;
import com.google.android.gms.common.GoogleApiAvailability;
import com.google.android.gms.common.images.WebImage;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.util.ArrayList;
import java.util.List;

// Google Cast sender used by debug, direct release, and Google Play builds.
// Excluded from amazonRelease (which compiles the zero-dependency stub in src/amazonRelease) so
// Fire TV APKs ship with zero com.google.android.gms or com.google.android.datatransport bytecode.
final class CastSender {
    private static final String TAG = "TriboonTV";

    private final Activity activity;
    private final CastSenderHost host;

    private CastContext castContext;
    private SessionManagerListener<CastSession> castSessionListener;
    private CastStateListener castStateListener;
    private RemoteMediaClient.ProgressListener castProgress;
    private RemoteMediaClient.Callback castCallback;
    private boolean castUnavailable;
    private volatile boolean castHasDevices;
    private boolean castPending;     // the person is choosing a TV
    private String castPendingJson;  // what the page wants there; null: whatever this phone plays by then
    private MediaRouter mediaRouter;
    private MediaRouter.Callback castRouteCallback;
    private boolean castDiscovering;

    // ---- the film that is on the TV (all on the UI thread) ----
    private static final long LOAD_LIMIT_MS = 45_000L;  // a busy server needs a while to start converting
    private static final long SEEK_SETTLE_MS = 400L;    // +10 +10 +10 must load once, not three times
    private final Handler ui = new Handler(Looper.getMainLooper());
    private Film film;

    private static final class Film {
        String title = "Triboon", poster = "", contentType = "video/mp4";
        final List<String> streams = new ArrayList<>();
        int stream;            // which of the streams is in use
        double duration;       // whole film, seconds
        double base;           // the minute the stream was started at; the TV's own clock begins at 0 there
        double at;             // last known place in the film
        double reloadedAt = -1; // where a broken stream was last picked up again
        String url = "";       // what the TV was asked to play
        int load;              // counts requests, so a late answer to an old one is ignored
        boolean loading, playing; // playing: the TV has really shown this film
        boolean accepted;      // the TV took the newest request; before that, its news is about the last one
    }

    CastSender(Activity activity, CastSenderHost host) {
        this.activity = activity;
        this.host = host;
    }

    boolean hasDevices() {
        return castHasDevices;
    }

    boolean isAvailable() {
        return castCtx() != null;
    }

    boolean isActive() {
        CastSession s = currentCastSession();
        return film != null && s != null && s.isConnected();
    }

    // Lazy CastContext init on the UI thread, guarded on Google Play Services so degoogled / Fire /
    // sideloaded boxes never crash — they simply never show a Cast button.
    private CastContext castCtx() {
        if (BuildConfig.AMAZON_DISTRIBUTION) { castUnavailable = true; return null; }
        if (castUnavailable) return null;
        if (castContext != null) return castContext;
        try {
            int gp = GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(activity);
            if (gp != ConnectionResult.SUCCESS) { castUnavailable = true; return null; }
            castContext = CastContext.getSharedInstance(activity);
            installCastListeners();
            return castContext;
        } catch (Throwable t) {
            castUnavailable = true;
            Log.w(TAG, "Cast unavailable: " + errMsg(t));
            return null;
        }
    }

    private void installCastListeners() {
        if (castContext == null) return;
        if (castStateListener == null) castStateListener = newState -> {
            castHasDevices = newState != CastState.NO_DEVICES_AVAILABLE;
            host.onCastStateChanged();
        };
        if (castSessionListener == null) castSessionListener = new CastSessionWatcher();
        try {
            castContext.addCastStateListener(castStateListener);
            castHasDevices = castContext.getCastState() != CastState.NO_DEVICES_AVAILABLE;
            castContext.getSessionManager().addSessionManagerListener(castSessionListener, CastSession.class);
        } catch (Throwable ignored) {}
        host.onCastStateChanged();
    }

    void removeListeners() {
        // The screen goes away. What the TV plays stays on, but nothing here may touch it any more.
        ui.removeCallbacksAndMessages(null);
        detachMediaListeners();
        film = null;
        if (castContext == null) return;
        try { if (castStateListener != null) castContext.removeCastStateListener(castStateListener); } catch (Throwable ignored) {}
        try { if (castSessionListener != null) castContext.getSessionManager().removeSessionManagerListener(castSessionListener, CastSession.class); } catch (Throwable ignored) {}
    }

    private MediaRouteSelector castRouteSelector() {
        try {
            if (castContext != null) {
                MediaRouteSelector s = castContext.getMergedSelector();
                if (s != null) return s;
            }
        } catch (Throwable ignored) {}
        return new MediaRouteSelector.Builder()
                .addControlCategory(CastMediaControlIntent.categoryForCast(
                        CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID))
                .build();
    }

    void startDiscovery() {
        if (castCtx() == null || castDiscovering) return;
        try {
            if (mediaRouter == null) mediaRouter = MediaRouter.getInstance(activity);
            if (castRouteCallback == null) castRouteCallback = new MediaRouter.Callback() {};
            mediaRouter.addCallback(castRouteSelector(), castRouteCallback,
                    MediaRouter.CALLBACK_FLAG_REQUEST_DISCOVERY);
            castDiscovering = true;
        } catch (Throwable t) {
            Log.w(TAG, "Cast discovery start failed: " + errMsg(t));
        }
    }

    void stopDiscovery() {
        if (!castDiscovering || mediaRouter == null || castRouteCallback == null) return;
        try { mediaRouter.removeCallback(castRouteCallback); } catch (Throwable ignored) {}
        castDiscovering = false;
    }

    private CastSession currentCastSession() {
        try { return castContext == null ? null : castContext.getSessionManager().getCurrentCastSession(); }
        catch (Throwable t) { return null; }
    }

    void handleRequest(String json) {
        CastContext ctx = castCtx();
        if (ctx == null) { host.onCastError("Casting is not available on this device"); return; }
        castPending = true;
        castPendingJson = json;
        CastSession cur = currentCastSession();
        if (cur != null && cur.isConnected()) startPending(cur);
        else showCastRoutePicker();
    }

    // Asked only now: while a TV was being picked, the film may have been closed or changed.
    private void startPending(CastSession s) {
        String j = castPendingJson != null ? castPendingJson : host.onCastWanted();
        castPending = false;
        castPendingJson = null;
        if (j == null) endSession(true);
        else loadCastMedia(s, j);
    }

    /** The phone closed the film before the TV showed it: the TV must not start it on its own. */
    void cancelUnstarted() {
        if (film == null || film.playing) return;
        film = null;
        endSession(true);
    }

    private void forgetPick() {
        castPending = false;
        castPendingJson = null;
    }

    private void showCastRoutePicker() {
        try {
            ContextThemeWrapper ctw = new ContextThemeWrapper(
                    activity, androidx.appcompat.R.style.Theme_AppCompat_DayNight_Dialog);
            MediaRouteChooserDialog dialog = new MediaRouteChooserDialog(ctw);
            dialog.setRouteSelector(castRouteSelector());
            // Left with Back or a tap outside. Picking a TV only dismisses it.
            dialog.setOnCancelListener(d -> forgetPick());
            dialog.show();
        } catch (Throwable t) {
            Log.w(TAG, "Cast picker failed: " + errMsg(t));
            forgetPick();
            host.onCastError("Could not open the Cast menu");
        }
    }

    private void loadCastMedia(CastSession session, String json) {
        if (session == null) return;
        if (session.getRemoteMediaClient() == null) { host.onCastError("Cast device is not ready"); return; }
        Film f = new Film();
        try {
            JSONObject j = new JSONObject(json == null ? "{}" : json);
            f.title = j.optString("title", "Triboon");
            f.poster = j.optString("poster", "");
            f.contentType = j.optString("contentType", "video/mp4");
            f.at = Math.max(0, j.optDouble("position", 0));
            f.duration = Math.max(0, j.optDouble("duration", 0));
            JSONArray streams = j.optJSONArray("streams");
            for (int i = 0; streams != null && i < streams.length(); i++) f.streams.add(streams.optString(i, ""));
            if (f.streams.isEmpty() && !j.optString("url", "").isEmpty()) f.streams.add(j.optString("url", ""));
        } catch (Throwable t) { host.onCastError("Bad cast request"); return; }
        if (f.streams.isEmpty()) { host.onCastError("No stream URL to cast"); return; }
        film = f;
        double here = host.onCastStarting(deviceName(session)); // the film ran on while a TV was picked
        if (here >= 0) f.at = here;
        // Chromecasts look names up at Google. A name only this house knows becomes its number.
        final String houseName = Uri.parse(f.streams.get(0)).getHost();
        if ("http".equals(Uri.parse(f.streams.get(0)).getScheme()) && CastPlan.houseNameOnly(houseName)) {
            f.loading = true;
            new Thread(() -> {
                String number = null;
                try {
                    for (InetAddress a : InetAddress.getAllByName(houseName)) {
                        if (a instanceof Inet4Address && a.isSiteLocalAddress()) { number = a.getHostAddress(); break; }
                    }
                } catch (Throwable ignored) {}
                final String ip = number;
                ui.post(() -> {
                    if (film != f) return;
                    for (int i = 0; ip != null && i < f.streams.size(); i++) {
                        f.streams.set(i, f.streams.get(i).replaceFirst("^http://[^/:?#]+", "http://" + ip));
                    }
                    loadOnTv(f);
                });
            }, "cast-address").start();
        } else loadOnTv(f);
    }

    private static String deviceName(CastSession s) {
        try { String n = s.getCastDevice().getFriendlyName(); return n == null ? "" : n; }
        catch (Throwable t) { return ""; }
    }

    // Start the chosen stream at the film's current place.
    private void loadOnTv(Film f) {
        CastSession session = currentCastSession();
        RemoteMediaClient rmc = session == null ? null : session.getRemoteMediaClient();
        if (film != f) return;
        if (rmc == null) { giveUp(f, "Cast device is not ready"); return; }
        final int load = ++f.load;
        String stream = f.streams.get(f.stream);
        boolean fromHere = CastPlan.startsAnywhere(stream);
        long start = (long) f.at;
        // Each request gets its own link, so news about the previous one is never taken for this one.
        String url = CastPlan.at(stream, start) + (fromHere ? "&load=" + load : "");
        f.base = fromHere ? start : 0;
        f.url = url;
        f.loading = true;
        f.accepted = false;
        MediaMetadata md = new MediaMetadata(MediaMetadata.MEDIA_TYPE_MOVIE);
        md.putString(MediaMetadata.KEY_TITLE, f.title);
        if (!f.poster.isEmpty()) {
            try { md.addImage(new WebImage(Uri.parse(f.poster))); } catch (Throwable ignored) {}
        }
        MediaInfo info = new MediaInfo.Builder(url)
                .setStreamType(MediaInfo.STREAM_TYPE_BUFFERED)
                .setContentType(f.contentType)
                .setMetadata(md)
                .build();
        MediaLoadRequestData req = new MediaLoadRequestData.Builder()
                .setMediaInfo(info).setAutoplay(true).setCurrentTime(fromHere ? 0L : start * 1000L).build();
        attachCastMediaListeners(rmc);
        Log.i(TAG, "Cast load " + (f.stream + 1) + "/" + f.streams.size() + " at " + start + "s");
        try {
            rmc.load(req).setResultCallback(result -> {
                if (film != f || f.load != load) return;
                if (!result.getStatus().isSuccess()) streamFailed(f, load, "answer " + result.getStatus().getStatusCode());
                else { f.accepted = true; onTvStatus(); }
            });
        } catch (Throwable t) { streamFailed(f, load, errMsg(t)); return; }
        ui.postDelayed(() -> { if (f.loading) streamFailed(f, load, "no picture in time"); }, LOAD_LIMIT_MS);
        if (f.playing) pushCast("buffering", session);
    }

    // The TV could not play this stream: try the next kind, or say so and carry on here.
    private void streamFailed(Film f, int load, String why) {
        if (film != f || f.load != load) return;
        Log.w(TAG, "Cast stream " + (f.stream + 1) + "/" + f.streams.size() + " failed: " + why);
        f.load++;
        if (f.stream + 1 < f.streams.size()) { f.stream++; loadOnTv(f); return; }
        giveUp(f, "the TV could not play this title");
    }

    private void giveUp(Film f, String msg) {
        if (film != f) return;
        host.onCastError(msg);
        if (f.playing) { finish(f); return; }
        film = null; // the page never heard of the TV, so it must not hear "ended"
        host.onCastGaveUp();
        endSession(true);
    }

    // The film on the TV is over. Told here, not when the session ends: that may have happened already.
    private void finish(Film f) {
        if (film != f) return;
        film = null;
        host.onCastPayload("{\"connected\":false}");
        endSession(true);
    }

    // Every status from the TV comes through here.
    private void onTvStatus() {
        Film f = film;
        CastSession s = currentCastSession();
        RemoteMediaClient rmc = s == null ? null : s.getRemoteMediaClient();
        MediaStatus st = rmc == null ? null : rmc.getMediaStatus();
        if (f == null || st == null || f.url.isEmpty()) return;
        MediaInfo on = st.getMediaInfo();
        if (on != null && !f.url.equals(on.getContentId())) {
            // Still the old stream after a skip, or somebody else took this TV over.
            if (!f.loading && f.playing) { film = null; host.onCastPayload("{\"connected\":false}"); endSession(false); }
            return;
        }
        // With no film named, this can still be the last word about the stream that just failed.
        if (on == null && f.loading && !f.accepted) return;
        int state = st.getPlayerState();
        if (state == MediaStatus.PLAYER_STATE_IDLE) {
            int why = st.getIdleReason();
            if (why == MediaStatus.IDLE_REASON_ERROR) {
                if (f.loading) streamFailed(f, f.load, "player error");
                else pickUpAgain(f);
            } else if (f.loading || !f.playing) {
                return; // the line between two streams
            } else if (why == MediaStatus.IDLE_REASON_FINISHED) {
                if (!CastPlan.filmIsOver(f.at, f.duration)) { pickUpAgain(f); return; }
                if (f.duration > 0) f.at = f.duration;
                pushCast("idle", s);
                finish(f);
            } else if (why == MediaStatus.IDLE_REASON_CANCELED) {
                finish(f); // stopped with the TV's own remote or by voice
            }
            return;
        }
        boolean running = state == MediaStatus.PLAYER_STATE_PLAYING || state == MediaStatus.PLAYER_STATE_PAUSED;
        if (f.loading) {
            if (!running) return;
            f.loading = false;
            if (!f.playing) { f.playing = true; host.onCastMediaLoaded(); host.onCastStateChanged(); }
        }
        if (running) f.at = f.base + rmc.getApproximateStreamPosition() / 1000.0;
        pushCast(castStateName(state), s);
    }

    // The stream broke in the middle of the film: load it again there, but never in a tight circle.
    private void pickUpAgain(Film f) {
        if (f.reloadedAt >= 0 && f.at < f.reloadedAt + 15) { giveUp(f, "the connection to the TV keeps breaking"); return; }
        f.reloadedAt = f.at;
        loadOnTv(f);
    }

    private void attachCastMediaListeners(RemoteMediaClient rmc) {
        if (rmc == null) return;
        if (castProgress == null) castProgress = (pos, dur) -> onTvStatus();
        if (castCallback == null) castCallback = new RemoteMediaClient.Callback() {
            @Override public void onStatusUpdated() { onTvStatus(); }
        };
        try { rmc.removeProgressListener(castProgress); } catch (Throwable ignored) {}
        try { rmc.unregisterCallback(castCallback); } catch (Throwable ignored) {}
        try { rmc.addProgressListener(castProgress, 1000); rmc.registerCallback(castCallback); } catch (Throwable ignored) {}
    }

    void detachMediaListeners() {
        CastSession s = currentCastSession();
        RemoteMediaClient rmc = (s == null) ? null : s.getRemoteMediaClient();
        if (rmc == null) return;
        try { if (castProgress != null) rmc.removeProgressListener(castProgress); } catch (Throwable ignored) {}
        try { if (castCallback != null) rmc.unregisterCallback(castCallback); } catch (Throwable ignored) {}
    }

    void handleControl(String action) {
        CastSession s = currentCastSession();
        RemoteMediaClient rmc = (s == null) ? null : s.getRemoteMediaClient();
        if (rmc == null || action == null) return;
        try {
            if ("play".equals(action)) rmc.play();
            else if ("pause".equals(action)) rmc.pause();
            else if (action.startsWith("seek:")) {
                seekTo(Math.max(0, Double.parseDouble(action.substring(5))), rmc);
            }
        } catch (Throwable ignored) {}
    }

    // A converted stream has no "later" to jump to: start a new one at the wanted minute.
    private void seekTo(double seconds, RemoteMediaClient rmc) {
        Film f = film;
        if (f == null) return;
        f.at = f.duration > 0 ? Math.min(seconds, Math.max(0, f.duration - 1)) : seconds;
        if (!CastPlan.startsAnywhere(f.streams.get(f.stream))) {
            rmc.seek(new MediaSeekOptions.Builder().setPosition((long) (f.at * 1000)).build());
            return;
        }
        final int load = ++f.load; // answers to the stream we are leaving no longer count
        f.loading = true;
        f.url = "";
        ui.postDelayed(() -> { if (film == f && f.load == load) loadOnTv(f); }, SEEK_SETTLE_MS);
    }

    // The phone is done with the TV. It knows, so news about the old film must not reach it any more:
    // that closed the next episode.
    void handleStop() {
        film = null;
        castPending = false;
        castPendingJson = null;
        endSession(true);
    }

    private void endSession(boolean stopTv) {
        try { if (castContext != null) castContext.getSessionManager().endCurrentSession(stopTv); } catch (Throwable ignored) {}
    }

    private static String castStateName(int playerState) {
        switch (playerState) {
            case MediaStatus.PLAYER_STATE_PLAYING: return "playing";
            case MediaStatus.PLAYER_STATE_PAUSED: return "paused";
            case MediaStatus.PLAYER_STATE_BUFFERING: return "buffering";
            case MediaStatus.PLAYER_STATE_IDLE: return "idle";
            default: return "unknown";
        }
    }

    // The page only hears about the TV once the TV really plays; always in film time.
    private void pushCast(String state, CastSession s) {
        Film f = film;
        if (f == null || !f.playing) return;
        JSONObject j = new JSONObject();
        try {
            j.put("connected", s != null && s.isConnected());
            j.put("device", s == null ? "" : deviceName(s));
            j.put("position", (long) f.at);
            j.put("duration", (long) f.duration);
            j.put("state", state == null ? "" : state);
        } catch (Throwable ignored) {}
        host.onCastPayload(j.toString());
    }

    private static String errMsg(Throwable t) {
        if (t == null) return "unknown";
        String m = t.getMessage();
        return (m == null || m.trim().isEmpty()) ? t.getClass().getSimpleName() : m;
    }

    private final class CastSessionWatcher implements SessionManagerListener<CastSession> {
        @Override public void onSessionStarted(CastSession s, String id) {
            if (castPending) startPending(s);
            else { attachCastMediaListeners(s.getRemoteMediaClient()); onTvStatus(); }
            host.onCastStateChanged();
        }
        @Override public void onSessionResumed(CastSession s, boolean wasSuspended) {
            attachCastMediaListeners(s.getRemoteMediaClient());
            onTvStatus();
            host.onCastStateChanged();
        }
        @Override public void onSessionEnded(CastSession s, int error) {
            detachMediaListeners();
            Film f = film;
            film = null;
            host.onCastStateChanged();
            if (f == null) return;
            if (f.playing) host.onCastPayload("{\"connected\":false}");
            else { host.onCastError("the TV closed the connection"); host.onCastGaveUp(); }
        }
        @Override public void onSessionStarting(CastSession s) {}
        @Override public void onSessionStartFailed(CastSession s, int error) { castPending = false; castPendingJson = null; host.onCastError("Cast connection failed"); }
        @Override public void onSessionResuming(CastSession s, String id) {}
        @Override public void onSessionResumeFailed(CastSession s, int error) {}
        @Override public void onSessionSuspended(CastSession s, int reason) {}
        @Override public void onSessionEnding(CastSession s) {}
    }
}
