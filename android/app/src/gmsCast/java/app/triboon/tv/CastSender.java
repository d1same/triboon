package app.triboon.tv;

import android.app.Activity;
import android.net.Uri;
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

import org.json.JSONObject;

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
    private String castPendingJson;
    private MediaRouter mediaRouter;
    private MediaRouter.Callback castRouteCallback;
    private boolean castDiscovering;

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
        return s != null && s.isConnected();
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
        castPendingJson = (json == null ? "{}" : json);
        CastSession cur = currentCastSession();
        if (cur != null && cur.isConnected()) {
            String j = castPendingJson;
            castPendingJson = null;
            loadCastMedia(cur, j);
        } else {
            showCastRoutePicker();
        }
    }

    private void showCastRoutePicker() {
        try {
            ContextThemeWrapper ctw = new ContextThemeWrapper(
                    activity, androidx.appcompat.R.style.Theme_AppCompat_DayNight_Dialog);
            MediaRouteChooserDialog dialog = new MediaRouteChooserDialog(ctw);
            dialog.setRouteSelector(castRouteSelector());
            dialog.show();
        } catch (Throwable t) {
            Log.w(TAG, "Cast picker failed: " + errMsg(t));
            host.onCastError("Could not open the Cast menu");
        }
    }

    private void loadCastMedia(CastSession session, String json) {
        if (session == null) return;
        RemoteMediaClient rmc = session.getRemoteMediaClient();
        if (rmc == null) { host.onCastError("Cast device is not ready"); return; }
        String url, title, poster, contentType;
        long posMs;
        try {
            JSONObject j = new JSONObject(json == null ? "{}" : json);
            url = j.optString("url", "");
            title = j.optString("title", "Triboon");
            poster = j.optString("poster", "");
            contentType = j.optString("contentType", "video/mp4");
            posMs = Math.max(0L, (long) (j.optDouble("position", 0) * 1000));
        } catch (Throwable t) { host.onCastError("Bad cast request"); return; }
        if (url.isEmpty()) { host.onCastError("No stream URL to cast"); return; }
        MediaMetadata md = new MediaMetadata(MediaMetadata.MEDIA_TYPE_MOVIE);
        md.putString(MediaMetadata.KEY_TITLE, title);
        if (!poster.isEmpty()) {
            try { md.addImage(new WebImage(Uri.parse(poster))); } catch (Throwable ignored) {}
        }
        MediaInfo info = new MediaInfo.Builder(url)
                .setStreamType(MediaInfo.STREAM_TYPE_BUFFERED)
                .setContentType(contentType)
                .setMetadata(md)
                .build();
        MediaLoadRequestData req = new MediaLoadRequestData.Builder()
                .setMediaInfo(info).setAutoplay(true).setCurrentTime(posMs).build();
        attachCastMediaListeners(rmc);
        try { rmc.load(req); } catch (Throwable t) { host.onCastError("Cast could not load this title"); return; }
        host.onCastMediaLoaded();
        pushCast("connected", session);
    }

    private void attachCastMediaListeners(RemoteMediaClient rmc) {
        if (rmc == null) return;
        if (castProgress == null) castProgress = (pos, dur) -> pushCastProgress();
        if (castCallback == null) castCallback = new RemoteMediaClient.Callback() {
            @Override public void onStatusUpdated() { pushCastProgress(); }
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
                long ms = (long) (Double.parseDouble(action.substring(5)) * 1000);
                rmc.seek(new MediaSeekOptions.Builder().setPosition(Math.max(0, ms)).build());
            }
        } catch (Throwable ignored) {}
    }

    void handleStop() {
        try { if (castContext != null) castContext.getSessionManager().endCurrentSession(true); } catch (Throwable ignored) {}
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

    private void pushCastProgress() {
        CastSession s = currentCastSession();
        RemoteMediaClient rmc = (s == null) ? null : s.getRemoteMediaClient();
        pushCast(rmc != null ? castStateName(rmc.getPlayerState()) : "unknown", s);
    }

    private void pushCast(String state, CastSession s) {
        RemoteMediaClient rmc = (s != null) ? s.getRemoteMediaClient() : null;
        long posSec = 0, durSec = 0;
        String device = "";
        try {
            if (rmc != null) { posSec = rmc.getApproximateStreamPosition() / 1000; durSec = rmc.getStreamDuration() / 1000; }
            if (s != null && s.getCastDevice() != null) device = s.getCastDevice().getFriendlyName();
        } catch (Throwable ignored) {}
        JSONObject j = new JSONObject();
        try {
            j.put("connected", s != null && s.isConnected());
            j.put("device", device == null ? "" : device);
            j.put("position", posSec);
            j.put("duration", durSec);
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
            if (castPendingJson != null) { String j = castPendingJson; castPendingJson = null; loadCastMedia(s, j); }
            else { attachCastMediaListeners(s.getRemoteMediaClient()); pushCast("connected", s); }
            host.onCastStateChanged();
        }
        @Override public void onSessionResumed(CastSession s, boolean wasSuspended) {
            attachCastMediaListeners(s.getRemoteMediaClient());
            pushCast("connected", s);
            host.onCastStateChanged();
        }
        @Override public void onSessionEnded(CastSession s, int error) {
            detachMediaListeners();
            host.onCastStateChanged();
            host.onCastPayload("{\"connected\":false}");
        }
        @Override public void onSessionStarting(CastSession s) {}
        @Override public void onSessionStartFailed(CastSession s, int error) { host.onCastError("Cast connection failed"); }
        @Override public void onSessionResuming(CastSession s, String id) {}
        @Override public void onSessionResumeFailed(CastSession s, int error) {}
        @Override public void onSessionSuspended(CastSession s, int reason) {}
        @Override public void onSessionEnding(CastSession s) {}
    }
}
