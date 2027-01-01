package app.triboon.tv;

// Triboon TV shell — a deliberately thin wrapper around the Triboon web UI (which already
// speaks D-pad natively: spatial nav, focus ring, long-press OK menus). The shell's job:
//   1. TV launcher integration (leanback intent, banner) + fullscreen ink-black WebView.
//   2. First-run "connect to server" screen, remembered in SharedPreferences.
//   3. BACK key → the web app's Escape handling via window.__tvBack(); it answers 'exit'
//      only at the home root, where BACK-twice leaves the app (Plex behavior).
//   4. Remote media keys (play/pause/ff/rew) → the web player's keyboard shortcuts.
// D-pad arrows/OK need no bridging: Android WebView translates DPAD_* to DOM arrow/Enter
// key events, including auto-repeat — which the web UI's long-press OK detection expects.

import android.annotation.SuppressLint;
import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.ActivityManager;
import android.app.PictureInPictureParams;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageInfo;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Outline;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.ClipDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.text.TextUtils;
import android.util.Rational;
import android.util.Base64;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import android.view.animation.LinearInterpolator;
import android.view.WindowManager;
import android.window.OnBackInvokedDispatcher;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.Tracks;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.analytics.AnalyticsListener;
import androidx.media3.exoplayer.audio.AudioCapabilities;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioSink;
import androidx.media3.exoplayer.SeekParameters;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.upstream.DefaultBandwidthMeter;
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy;
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.CaptionStyleCompat;
import androidx.media3.ui.PlayerView;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Collections;
import java.util.Locale;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.KeyStore;
import java.net.URLEncoder;
import java.util.List;
import java.util.Map;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

@UnstableApi
public class MainActivity extends Activity {

    private static final String TAG = "TriboonTV";
    private static final String PREFS = "triboon";
    private static final String KEY_SERVER = "server";
    private static final String KEY_AUDIO_PASSTHROUGH = "audioPassthrough";
    // Exact server URL the user has explicitly approved for unencrypted (plain-HTTP) remote access.
    // Empty unless they confirmed the insecure-connection prompt; lets a self-hoster use HTTP without
    // re-confirming on every cold start, while a fresh/edited address still requires the deliberate tap.
    private static final String KEY_ALLOW_INSECURE = "allowInsecureServer";
    private static final String KEY_CACHE_VERSION = "cacheVersion";
    private static final String KEY_PERSONAL_IPTV = "personalIptvSources";
    private static final String KEY_PERSONAL_IPTV_CHANNEL_CACHE = "personalIptvChannelCache";
    private static final String KEY_PERSONAL_IPTV_GUIDE_CACHE = "personalIptvGuideCache";
    private static final String PERSONAL_IPTV_KEY_ALIAS = "triboon_personal_iptv";
    private static final String PERSONAL_IPTV_ENC_PREFIX = "v1:";
    private static final int PERSONAL_IPTV_MAX_CHANNELS = 20000;
    private static final int PERSONAL_IPTV_MAX_BYTES = 32 * 1024 * 1024;
    private static final int PERSONAL_IPTV_GUIDE_MAX_CHANNELS = 48;
    private static final long PERSONAL_IPTV_CACHE_TTL_MS = 24L * 60L * 60L * 1000L;
    private static final long PERSONAL_IPTV_STALE_TTL_MS = 7L * 24L * 60L * 60L * 1000L;
    private static final int PERSONAL_IPTV_CONNECT_TIMEOUT_MS = 12000;
    private static final int PERSONAL_IPTV_READ_TIMEOUT_MS = 20000;
    private static final int REQ_VOICE = 31;
    private static final int REQ_MIC = 32;
    private static final int REQ_NOTIF = 33; // POST_NOTIFICATIONS for the music media notification (API 33+)
    private static final long WEB_RENDERER_CRASH_WINDOW_MS = 15000L;
    private static final int WEB_RENDERER_CRASH_LIMIT = 2;
    private static final int MIN_WEBVIEW_MAJOR = 88;
    private static final long PERSONAL_IPTV_HOST_SAFETY_TTL_MS = 60000L;
    private static final int NATIVE_BACKDROP_MAX_BYTES = 6 * 1024 * 1024;
    private static final int NATIVE_BACKDROP_MAX_WIDTH = 1280;
    private static final int NATIVE_BACKDROP_MAX_HEIGHT = 720;
    private static final long APP_UPDATE_MAX_BYTES = 256L * 1024L * 1024L;

    private WebView web;
    private ScrollView setupScroll;
    private LinearLayout setup;
    private LinearLayout connectingOverlay;
    private Button connectingCancelBtn;
    private boolean connectingServer;
    private static final long CONNECTING_OVERLAY_DELAY_MS = 2200L;
    private final Runnable showConnectingOverlay = this::revealConnectingOverlay;
    private ConnectionScreen connectionScreen;
    // The page that finished loading is an error page (WebView reports those as finished too).
    private boolean mainFrameFailed;
    // WebView reports an HTTP error before onPageStarted of the page that carries it.
    private boolean httpErrorBeforeStart;
    // The address was just typed: a failure belongs on the form, where it can be corrected.
    private boolean connectingFromForm;
    private int connectionProbeSeq;
    // The connection screen started the page load that is running now.
    private boolean openingFromConnection;
    private boolean formOpenedFromConnection;
    private EditText addr;
    private TextView setupMsg;
    // Set to a remote plain-HTTP URL after the first Connect tap warns about it; a second tap on the
    // same URL is the explicit "yes, connect unencrypted" confirmation. Cleared on any other outcome.
    private String pendingInsecureServer = null;
    private FrameLayout root;
    private View fullscreenVideo;            // WebChromeClient custom view (HTML5 fullscreen)
    private WebChromeClient.CustomViewCallback fullscreenVideoCallback;
    private final Object personalIptvKeyLock = new Object();
    private final Object personalIptvCacheLock = new Object();
    private FrameLayout nativePlayerLayer;   // Android-native player overlay
    private PlayerView nativePlayerView;
    private int phoneOrientationBeforePlayback = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
    private boolean phonePlaybackOrientationLocked = false;
    private TextView nativeGuidePipRevealScrim;
    private LinearLayout nativeTop;
    private TextView nativePlayerTitle;
    private TextView nativePlayerSubline;
    private TextView nativePlayerBadge;
    private TextView nativeChromeTitle;
    private TextView nativeChromeSubline;
    private TextView nativeChromeQuality;
    private TextView nativeClock;
    private TextView nativeEndsAt;
    private FrameLayout nativeLoading;
    private ImageView nativeLoadingBackdrop;
    private TextView nativeLoadingTitle;
    private TextView nativeLoadingStatus;
    private View nativeLoadingLaneGlow;
    private ObjectAnimator nativeLoadingLaneAnimator;
    private int nativeLoadingToken;
    private int nativePlaybackStartSeq;
    // nativePlaybackStartSeq when the Next button or the Up Next card silenced the video for a
    // handoff; -1 when nothing is silenced (review R5, see onNativeNextRefused).
    private int nativeNextHandoffStartSeq = -1;
    private int nativeLoadingStatusIndex;
    private String[] nativeLoadingStatuses = new String[]{"Preparing", "Finding source", "Mounting", "Checking health...", "Starting stream"};
    private final String[] usenetLoadingStatuses = nativeLoadingStatuses;
    // A file already on the server's disk is not searched, mounted from usenet, or health-checked.
    private final String[] localLoadingStatuses = new String[]{"Opening file", "Starting playback"};
    private final Runnable nativeLoadingStatusTick = new Runnable() {
        @Override public void run() {
            if (nativeLoading == null || nativeLoading.getVisibility() != View.VISIBLE || nativeLoadingStatus == null) return;
            nativeLoadingStatusIndex = Math.min(nativeLoadingStatusIndex + 1, nativeLoadingStatuses.length - 1);
            nativeLoadingStatus.setText(nativeLoadingStatuses[nativeLoadingStatusIndex]);
            if (nativeLoadingStatusIndex < nativeLoadingStatuses.length - 1) {
                nativeProgress.postDelayed(this, 1050L);
            }
        }
    };
    private View nativeTopShade;
    private View nativeControlShade;
    private LinearLayout nativeMetaBar;
    private LinearLayout nativeChrome;
    private SeekBar nativeSeek;
    private TextView nativeElapsed;
    private TextView nativeTime;
    private HorizontalScrollView nativeEpisodeStrip;
    private LinearLayout nativeEpisodeList;
    private ImageButton nativePlayBtn;
    private ImageButton nativeChPrevBtn;
    private ImageButton nativeChNextBtn;
    private ImageButton nativeRewBtn;
    private ImageButton nativeFwdBtn;
    private TextView nativeToastView;
    private final Handler nativeToastHandler = new Handler(Looper.getMainLooper());
    private final Runnable nativeHideToast = () -> {
        if (nativeToastView != null) nativeToastView.setVisibility(View.GONE);
    };
    private LinearLayout nativeRecentBar;
    private LinearLayout nativeRecentRow;
    private boolean nativeRecentBarOpen = false;
    private int nativeRecentFocusIdx = 0;
    private final java.util.ArrayList<Integer> nativeRecentChannelIdxs = new java.util.ArrayList<>();
    private final java.util.ArrayList<String> nativeRecentChannelChids = new java.util.ArrayList<>();
    private boolean nativeRightDown = false;
    private boolean nativeRightHoldTriggered = false;
    private final Runnable nativeRightHoldRunnable = () -> {
        if (!nativeRightDown) return;
        nativeRightHoldTriggered = true;
        openNativeRecentChannels();
    };
    private LinearLayout nativeLiveBanner;
    private TextView nativeBannerNum;
    private TextView nativeBannerTitle;
    private TextView nativeBannerNow;
    private View nativeBannerProgTrack;
    private View nativeBannerProgFill;
    private TextView nativeBannerNext;
    private TextView nativeBannerTech;
    private final Runnable nativeHideLiveBanner = () -> {
        if (nativeLiveBanner != null) nativeLiveBanner.setVisibility(View.GONE);
    };
    private LinearLayout nativeDigitOverlay;
    private TextView nativeDigitText;
    private TextView nativeDigitMatch;
    private final Runnable nativeHideDigitOverlay = () -> {
        if (nativeDigitOverlay != null) nativeDigitOverlay.setVisibility(View.GONE);
    };
    private ImageButton nativeAspectBtn;
    private int nativeAspectMode = 0; // 0=Fit, 1=Fill, 2=16:9, 3=4:3
    private boolean nativeAutoFrameRate = true; // Android 11+ Match Content Frame Rate (AFR)
    private ImageButton nativeGuideBtn;
    private ImageButton nativeAboutBtn;
    private ImageButton nativeCcBtn;
    private ImageButton nativeAudioBtn;
    private ImageButton nativeQualityBtn;
    private ImageButton nativeStatsBtn;
    private ImageButton nativeCastBtn;
    private ImageButton nativeNextBtn;
    private ImageButton nativeFavBtn;
    private ImageButton nativeLiveBtn;       // live: broadcast-waves icon — jump back to the live edge
    private LinearLayout nativeEpgStrip;     // live: channel schedule strip above the seek bar
    private org.json.JSONArray nativeEpgData; // programmes the web pushes via setLiveEpg()
    private boolean nativeLiveFav = false;
    private View nativeUpNextCard;   // the row: play pill + dismiss glyph
    private TextView nativeUpNextKicker;
    private TextView nativeUpNextTitle;
    private TextView nativeUpNextSub;
    private View nativeUpNextArt;     // still + play disc
    private ImageView nativeUpNextStill;
    private ImageView nativeUpNextPlayIcon;
    private View nativeUpNextPlay;    // the translucent play pill (primary action)
    private View nativeUpNextDismiss; // the small circular ✕
    private boolean nativeUpNextVisible = false;
    private static final class NativeSkipSegment {
        final String kind;
        final double startSec;
        final double endSec;
        NativeSkipSegment(String kind, double startSec, double endSec) {
            this.kind = kind == null ? "intro" : kind;
            this.startSec = startSec;
            this.endSec = endSec;
        }
        String key() {
            return kind + ":" + Math.round(startSec) + ":" + Math.round(endSec);
        }
        String label() {
            if ("recap".equals(kind)) return "Skip Recap";
            if ("credits".equals(kind)) return "Skip Credits";
            return "Skip Intro";
        }
    }
    private LinearLayout nativeSkipCard;
    private TextView nativeSkipBtn;
    private TextView nativeSkipDismissBtn;
    private boolean nativeSkipVisible = false;
    private final java.util.ArrayList<NativeSkipSegment> nativeSkipSegments = new java.util.ArrayList<>();
    private final java.util.HashSet<String> nativeSkipUsedKeys = new java.util.HashSet<>();
    private NativeSkipSegment nativeActiveSkipSegment = null;
    private View nativeAboutOverlay;
    private ImageView nativeAboutPoster;
    private TextView nativeAboutKicker;
    private TextView nativeAboutTitle;
    private TextView nativeAboutSubline;
    private TextView nativeAboutMeta;
    private TextView nativeAboutPlot;
    private HorizontalScrollView nativeAboutCastScroll;
    private LinearLayout nativeAboutCast;
    private org.json.JSONObject nativeAboutData;
    private boolean nativeAboutOpen = false;
    private boolean nativeAboutAvailable = false;
    private LinearLayout nativeSheet;
    private ScrollView nativeSheetScroll;
    private LinearLayout nativeSheetRows;
    private View nativeSheetReturnFocus;
    private int nativeSheetRestoreIndex = -1;
    private int nativeControlIndex = -1;
    private TextView nativeSubtitleOverlay;
    private ExoPlayer nativePlayer;
    private DefaultBandwidthMeter nativeBandwidthMeter;
    private DefaultHttpDataSource.Factory nativeHttpDataSourceFactory;
    // volatile: read on the ExoPlayer loader thread in nativeRemuxLoadErrorPolicy, written on the main
    // thread — a stale read at a source switch could apply the remux no-retry policy to a direct stream.
    private volatile String nativeMode = "";          // "live" or "video"
    private volatile String nativeKind = "direct";
    private String nativeQualityLabel = "1080p";
    private int nativeTranscodeHeight;
    private String nativeUrl = "";
    private String nativeMime = "";
    private String nativeHostHeader = "";
    private String nativeFallbackUrl = "";
    private String nativeRemuxLink = "";     // the server's converted versions of this film, for a Chromecast
    private String nativeTranscodeLink = "";
    private String nativeFallbackMime = "";
    private final java.util.ArrayList<String> nativeFallbackUrls = new java.util.ArrayList<>();
    private final java.util.ArrayList<String> nativeFallbackMimes = new java.util.ArrayList<>();
    private final java.util.ArrayList<String> nativeFallbackHostHeaders = new java.util.ArrayList<>();
    private int nativeFallbackIndex = 0;
    private String nativePlaybackTitle = "Triboon";
    private String nativePlaybackSubline = "";
    private String nativePlaybackDelivery = "";
    private String nativePlaybackBackdropUrl = "";
    private long nativePlaybackSizeBytes = 0L;
    private volatile long nativePlaybackToken = 0L;
    private int nativeBufferGoalSec = 0;        // server read-ahead goal (s) for this stream's resolution
    private double nativePlaybackDurationSec = 0; // for turning the goal (s) into a byte budget
    private boolean nativeTriedFallback = false;
    private boolean nativeHasNext = false;
    private boolean nativeHasQualityChoices = false;
    // Latch CC/audio availability per playback: a server-seek (remux/transcode) respawns the
    // stream and the track options momentarily CLEAR then repopulate — without the latch the
    // CC/audio/quality buttons dimmed→undimmed on every skip ("buttons keep flashing") and a
    // focused button could lose focusability mid-flap, bouncing focus ("jumping around").
    private boolean nativeCcOptionsLatch = false;
    private boolean nativeAudioOptionsLatch = false;
    private final java.util.ArrayList<NativeEpisode> nativeEpisodes = new java.util.ArrayList<>();
    private int nativeEpisodeIndex = 0;
    private boolean nativeEpisodeStripOpen = false;
    private long nativeEpisodeScrollAtMs = 0L;
    private String nativeCoverSize = "M";
    private String nativeSubtitleUrl = "";
    private String nativeSubtitleHostHeader = "";
    private String nativeSubtitleLang = "";
    private String nativeSubtitleLabel = "";
    private String nativeSubtitleRel = "";
    private int nativeSideSubtitleFails = 0; // consecutive failed re-reads of the side file
    private String nativeSubtitleSize = "M";
    private final java.util.ArrayList<String> nativeSubtitleChoiceRels = new java.util.ArrayList<>();
    private final java.util.ArrayList<String> nativeSubtitleChoiceLabels = new java.util.ArrayList<>();
    private final java.util.ArrayList<String> nativeSubtitleChoiceActions = new java.util.ArrayList<>();
    private final java.util.ArrayList<String> nativeSubtitleChoiceLangs = new java.util.ArrayList<>();
    private final java.util.ArrayList<String> nativeSubtitleChoiceUrls = new java.util.ArrayList<>();
    // Web-probed audio tracks for SERVER-MUXED streams (remux/transcode carry ONE audio track, so
    // ExoPlayer's own list has nothing to switch — selections round-trip via __tvNativeVideoAudio).
    private final java.util.ArrayList<String> nativeAudioChoiceLabels = new java.util.ArrayList<>();
    private final java.util.ArrayList<Integer> nativeAudioChoiceIndexes = new java.util.ArrayList<>();
    private int nativeAudioChoiceSelected = -1;
    // Brief 137: probe rows that RELABEL ExoPlayer's own audio list on direct play (one row shape on
    // every app). Paired by file order + language + channels; any mismatch keeps Exo's labels.
    private final java.util.ArrayList<NativeAudioRows.Row> nativeAudioRows = new java.util.ArrayList<>();
    // Brief 137 step 6: "Other versions" rows (another release of this title with better sound this
    // box plays as it is). A pick round-trips to the web, which switches at the live second.
    private final java.util.ArrayList<String> nativeOtherVersionKeys = new java.util.ArrayList<>();
    // Brief 137 step 4: the subtitle inside the file to show (ordinal among the file's subtitle tracks,
    // language and codec to verify), whether it is on screen, and per-choice file facts for the menu.
    private org.json.JSONObject nativeFileSubtitle = null;
    private boolean nativeFileSubtitleApplied = false;
    private boolean nativeFileSubtitlesActive = false;
    private final java.util.ArrayList<String> nativeSubtitleChoiceFiles = new java.util.ArrayList<>();
    private final java.util.ArrayList<String> nativeOtherVersionLabels = new java.util.ArrayList<>();
    // Audio-language selection state: the payload carries the user's saved preference (web
    // Preferences → Audio language); a manual in-player pick is stickier and survives the
    // quiet-seek player rebuilds that used to silently reset audio to the hardcoded "en".
    private String nativePreferredAudioLang = "";
    private String nativeManualAudioLang = "";
    // Audio Description is never the start track (brief 121). The server-probed AD tracks of this file
    // (direct play: Media3 cannot read the Matroska flag), whether the check ran for this player, and
    // whether the viewer's own pick was an AD track (then it is kept).
    private final java.util.HashSet<Integer> nativeAudioDescriptionRels = new java.util.HashSet<>();
    private boolean nativeAudioDescriptionChecked = false;
    private boolean nativeManualAudioIsDescription = false;
    private final java.util.ArrayList<NativeCue> nativeSubtitleCues = new java.util.ArrayList<>();
    private double[] nativeSubtitleStarts = new double[0];
    private double[] nativeSubtitleEnds = new double[0];
    private double nativeSubtitleMaxCueDur = 0.0;
    // Path of the file whose cues are on screen. A refresh of that same file
    // keeps the line up until the new copy arrives.
    private String nativeSubtitleLoadedKey = "";
    private final Handler nativeSubtitleHandler = new Handler(Looper.getMainLooper());
    private volatile int nativeSubtitleLoadToken;
    private int nativeSubtitleSeq = 0;
    private final Object nativeSubtitleFetchLock = new Object();
    private HttpURLConnection nativeSubtitleConn;
    private float nativeSubtitleShift;
    private long nativeSubtitleShownMs = -1L;
    private long nativeSubtitleShownWallMs;
    private long nativeSubtitleSlipMs;
    private long nativeSubtitleSlipLogAt;
    private boolean nativeHasWyzieSubtitle;
    private boolean nativeLiveStarted;
    private static final int NATIVE_SEEK_MAX = 10000;
    private boolean nativeUserSeeking;
    private boolean nativeProgressRunning;
    private long nativePendingTouchSeekMs = -1L;
    private String nativeLastSubtitleText;
    private int nativeLastSubtitleVisibility = -1;
    private String nativeLastEpgKey;
    private int nativeLastPlayBtnStateKey;
    private final SimpleDateFormat nativeClockFmt = new SimpleDateFormat("h:mm a", Locale.US);
    private boolean nativeSeekDpadMode;
    private boolean nativeBackConsumedChromeDown;
    private boolean nativeGuideMode;
    private int nativeGuideEpoch;
    // Set from the web music player (TriboonTV.musicSession). When true, onPause() must NOT pause the
    // WebView, so music keeps playing with the screen off / app backgrounded. volatile: written on the
    // JS binder thread, read on the UI thread.
    private volatile boolean musicPlaying;
    private boolean musicServiceUp; // whether the foreground MusicService is currently running
    // Weak-ish static handle so the MusicService can forward lock-screen transport to the WebView.
    static volatile MainActivity active;
    private View nativeClickArmedView;
    private long nativeClickArmedAtMs;
    private boolean nativeOpenSubtitleMenuAfterRefresh;
    private long nativeKnownDurationMs;
    private long nativePendingStartMs;
    private double nativePendingStartFraction;
    private boolean nativePendingStartFromFraction;
    private boolean nativePercentResumePending;
    private long nativePercentResumeArmedAtMs;
    private boolean nativeLiveIsCatchup;
    private boolean nativeQuietSeekHoldPlay;
    private long nativeSeekHoldDisplayMs;
    private long nativeUserSeekTargetMs = -1L;
    private long nativeUserSeekUntilMs;
    private long nativeStartSeekIssuedAtMs;
    private long nativeStartOffsetMs;
    private long nativeLiveUnhealthySinceMs;
    private long nativeLiveLastRecoveryMs;
    private long nativeLivePlayingSinceMs;
    private int nativeLiveRecoveryCount;
    private long nativeVideoUnhealthySinceMs;
    private long nativeIssuePauseAtMs;
    private boolean nativeIssuePauseNoted;
    private long nativeResumeGraceUntilMs;
    private long nativeUserPausedAtMs;
    // Set only by our own pause/play calls. ExoPlayer's reason covers the rest
    // (another app took the sound, headphones, a remote command).
    private String nativePauseCause;
    private String nativeResumeCause;
    private int nativeLastPlayWhenReadyReason = Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST;
    private boolean nativeStayedPausedNoted;
    private boolean nativeVideoStarted;
    // What the audio output is for this player, for a timeout's reason ("" until audio starts).
    private String nativeAudioOutputText = "";
    private boolean nativeVideoMemoryTrimmedDuringBuffer;
    private boolean nativeVideoErrorNotified;
    private long nativeVideoErrorReportedAtMs; // B15B-02: when the last one-shot report went out
    // The same OK press that first reveals chrome must not also click Play.
    private boolean nativeIgnoreNextPlayClick;
    private long nativeLastVideoDisplayMs;
    private long nativeLastAutoResumeSeekMs;
    private int nativeBackwardTicks;
    // Bounds the remux reconnect-resume (see nativeRemuxLoadErrorPolicy) so a dead source can't loop.
    private long nativeReconnectWindowStartMs;
    private int nativeReconnectCount;
    private long nativeLastStatsMs;
    private static final long NATIVE_VIDEO_STARTUP_STALL_MS = 7000L;
    private static final long NATIVE_VIDEO_HEAVY_STARTUP_STALL_MS = 12000L;
    private static final long NATIVE_VIDEO_REBUFFER_TRIM_MS = 15000L;
    private static final long NATIVE_VIDEO_REBUFFER_RECOVERY_MS = 30000L;
    private static final long NATIVE_VIDEO_HEAVY_REBUFFER_RECOVERY_MS = 90000L;
    private static final long NATIVE_VIDEO_RESUME_GRACE_MS = 25000L;
    private static final long NATIVE_VIDEO_REMUX_RESUME_GRACE_MS = 20000L;
    private static final long NATIVE_LIVE_STALL_RECOVERY_MS = 45000L;
    private static final long NATIVE_LIVE_STARTUP_STALL_RECOVERY_MS = 12000L;
    private static final long NATIVE_LIVE_RECOVERY_COOLDOWN_MS = 15000L;
    private static final int NATIVE_LIVE_READ_TIMEOUT_MS = 60000;
    // ---- Google Cast (sender; zero-dependency stub in amazonRelease) ----
    private CastSender castSender;
    private boolean nativePipAutoEnterOn; // Android 12+: shrink to the small window when the person leaves
    private final Handler nativeProgress = new Handler(Looper.getMainLooper());
    // Remux/transcode cannot seek in-place. Each Left used to spawn a new ffmpeg + usenet
    // reader immediately. Hold 320ms (same as web nudgeSeek) and remount only the last target.
    private static final long NATIVE_SERVER_SEEK_DEBOUNCE_MS = 320L;
    // Leftover remux should play immediately. If Play does not start, remount the same file.
    // Heavy 4K HEVC/DV + HDMI surround audio re-sync can legitimately take ~1.0-1.8s on wake,
    // so give 4K extra headroom before killing a healthy in-place resume into a full remount.
    private static final long NATIVE_REMUX_INPLACE_RESUME_MS = 900L;
    private static final long NATIVE_HEAVY_REMUX_INPLACE_RESUME_MS = 2200L;
    // A phone call pauses for a minute or two. The downloaded leftover still looks
    // healthy, then stutters every second on a dead connection. Start the same file fresh.
    private static final long NATIVE_LONG_PAUSE_REMOUNT_MS = 45000L;
    private final Handler nativeSeekHandler = new Handler(Looper.getMainLooper());
    private final Runnable nativeRemuxInPlaceResumeCheck = this::checkNativeRemuxInPlaceResume;
    private long nativePendingServerSeekMs = -1L;
    private final Runnable nativeServerSeekFlush = () -> {
        long at = nativePendingServerSeekMs;
        nativePendingServerSeekMs = -1L;
        if (at >= 0L) requestNativeVideoSeek(at);
    };
    private final Runnable nativeSubtitleTick = new Runnable() {
        @Override public void run() {
            updateNativeSubtitleOverlay();
            if (nativePlayerOpen() && nativeHasWyzieSubtitle && !nativeSubtitleCues.isEmpty()) {
                nativeSubtitleHandler.postDelayed(this, 250);
            }
        }
    };
    private long lastBackAtRoot;             // BACK-twice-to-exit window
    private long lastSystemBackAt;           // guard duplicate dispatch + OnBackInvoked callbacks
    private boolean pageReady;               // main frame finished at least once
    private boolean pageTvReady;             // web focus model installed and has a target
    private volatile String currentWebUrl = ""; // WebView URL mirrored on UI thread for JavaBridge checks
    private volatile boolean pageInputFocused; // page reports text-field focus via the JS bridge
    private android.speech.SpeechRecognizer speech; // in-app voice search (created per use)
    private boolean voiceListening;
    private boolean voicePending;            // mic permission was requested BY a voice tap
    private boolean voiceActivityInFlight;   // external RecognizerIntent fallback activity is open
    private int voiceSessionGen;             // invalidates stale callbacks/timeouts from previous voice sessions
    private String voiceLastPartial = "";
    private final Handler voiceHandler = new Handler(Looper.getMainLooper());
    private Runnable voiceWatchdog;
    private Runnable voiceStartRunnable;
    private long lastVoiceEndedAt;
    private int focusRecoveryEpoch;
    // Invalidates a delayed WebView suspension if the Activity resumes before the final playback
    // checkpoint callback returns (for example, a very fast app switch).
    private int webPauseEpoch;
    private android.window.OnBackInvokedCallback backInvokedCallback; // stored so onDestroy can unregister it
    private long lastWebRendererGoneAt;
    private int webRendererGoneCount;
    private final java.util.ArrayList<String> pendingTvKeys = new java.util.ArrayList<>();
    private final java.util.concurrent.ConcurrentHashMap<String, PersonalIptvHostPin> personalIptvHostSafetyCache = new java.util.concurrent.ConcurrentHashMap<>();
    private volatile String nativePlaybackCapsCache; // written on main, read on the JS bridge thread
    private String nativeAudioRescueUrl = ""; // the stream we already raised a sound problem for
    private final AudioDeviceCallback nativeAudioOutputCallback = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) { onNativeAudioOutputChanged(); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) { onNativeAudioOutputChanged(); }
    };
    private volatile MediaCodecInfo[] nativeDecoderInfoCache;
    private boolean nativeVoiceDucked;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        active = this; // MusicService forwards lock-screen transport back to this Activity
        // Keep TV screens awake globally; on phones/tablets only keep screen awake while video plays.
        if (isTvDevice()) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        AudioManager audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        if (audioManager != null) audioManager.registerAudioDeviceCallback(nativeAudioOutputCallback, new Handler(Looper.getMainLooper()));

        root = new FrameLayout(this);
        root.setBackgroundColor(0xFF0B0812); // --ink
        root.setFocusable(true);
        root.setFocusableInTouchMode(true);
        setContentView(root);
        // Phones show the system bars, and on modern Android (targetSdk 35+) the window is edge-to-edge
        // — content can draw UNDER the status/nav bars. Pad the content below the status bar and above
        // the nav bar so nothing (e.g. the top-left menu button) hides under a bar. Immersive (TV, or
        // fullscreen video) takes zero padding so the picture stays truly edge-to-edge. root's ink
        // background fills the bar regions, so the bars sit on the app's own color.
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            boolean immersive = isTvDevice() || phonePlaybackOrientationLocked;
            if (immersive) {
                v.setPadding(0, 0, 0, 0);
                return insets;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                android.graphics.Insets bars = insets.getInsets(
                        android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.displayCutout());
                int bottom = bars.bottom;
                if (setup != null && setup.getVisibility() == View.VISIBLE) {
                    android.graphics.Insets ime = insets.getInsets(android.view.WindowInsets.Type.ime());
                    if (ime.bottom > bottom) bottom = ime.bottom;
                }
                v.setPadding(bars.left, bars.top, bars.right, bottom);
                // Consume the system-bar/cutout insets once applied to root so Chromium WebView
                // does not apply CSS env(safe-area-inset-*) a second time (dead space above #burger).
                return android.view.WindowInsets.CONSUMED;
            }
            v.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets.consumeSystemWindowInsets();
        });
        applySystemUiPolicy();

        buildSetupScreen();
        if (!ensureWebViewReady()) {
            showSetup(webViewUnavailableMessage());
            return;
        }
        // Pre-warm SimpleCache SQLite index off the UI thread so first Play never stalls on disk I/O.
        Thread precacheWarm = new Thread(() -> {
            try { precache(); } catch (Throwable ignored) {}
        }, "TriboonPrecacheWarm");
        precacheWarm.setDaemon(true);
        precacheWarm.setPriority(Thread.MIN_PRIORITY);
        precacheWarm.start();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            backInvokedCallback = this::handleSystemBack;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    backInvokedCallback);
        }

        String server = normalizeServerUrl(prefs().getString(KEY_SERVER, ""));
        if (!server.equals(prefs().getString(KEY_SERVER, ""))) {
            prefs().edit().putString(KEY_SERVER, server).apply();
        }
        if (server.isEmpty()) showSetup(null);
        else {
            String serverError = serverUrlValidationError(server);
            boolean approvedInsecure = isRemoteCleartextServer(server)
                    && server.equals(prefs().getString(KEY_ALLOW_INSECURE, ""));
            if (!serverError.isEmpty() && !approvedInsecure) showSetup(serverError);
            else web.loadUrl(server);
            if (setup.getVisibility() != View.VISIBLE) beginConnectingServer();
        }

        // startVoiceFlow asks for the mic on demand. A permission sheet here
        // pauses the TV activity before setup or the first frame can load.
        handleTriboonIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleTriboonIntent(intent);
    }

    private void handleTriboonIntent(Intent intent) {
        String payload = parseTriboonIntentToJson(intent);
        if (payload == null) return;
        pendingDeepLinkJson = payload;
        if (pageReady && web != null && (setup == null || setup.getVisibility() != View.VISIBLE)) {
            flushPendingDeepLink();
        }
    }

    private void flushPendingDeepLink() {
        String payload = pendingDeepLinkJson;
        if (payload == null || payload.isEmpty() || web == null || !pageReady) return;
        pendingDeepLinkJson = null;
        if (nativePlayerOpen()) closeNativePlayback(true);
        evalJs("window.__triboonDeepLink && window.__triboonDeepLink(" + payload + ")", null);
    }

    static String parseTriboonIntentToJson(Intent intent) {
        if (intent == null) return null;
        try {
            String action = intent.getAction();
            android.net.Uri data = intent.getData();
            org.json.JSONObject out = new org.json.JSONObject();
            if ("android.media.action.MEDIA_PLAY_FROM_SEARCH".equals(action)) {
                String q = intent.getStringExtra(android.app.SearchManager.QUERY);
                if (q == null || q.trim().isEmpty()) {
                    q = intent.getStringExtra(android.provider.MediaStore.EXTRA_MEDIA_TITLE);
                }
                if (q == null || q.trim().isEmpty()) return null;
                String clean = q.trim();
                out.put("action", "play");
                out.put("query", clean.substring(0, Math.min(120, clean.length())));
                return out.toString();
            }
            if (Intent.ACTION_SEARCH.equals(action)) {
                String q = intent.getStringExtra(android.app.SearchManager.QUERY);
                if (q == null || q.trim().isEmpty()) return null;
                String clean = q.trim();
                out.put("action", "search");
                out.put("query", clean.substring(0, Math.min(120, clean.length())));
                return out.toString();
            }
            if (data != null && "triboon".equalsIgnoreCase(data.getScheme())) {
                String host = data.getHost() == null ? "" : data.getHost().toLowerCase(Locale.US);
                if ("title".equals(host)) {
                    java.util.List<String> segs = data.getPathSegments();
                    if (segs != null && segs.size() >= 2) {
                        String mt = "tv".equalsIgnoreCase(segs.get(0)) ? "tv" : ("movie".equalsIgnoreCase(segs.get(0)) ? "movie" : "");
                        int tid = Integer.parseInt(segs.get(1));
                        if (!mt.isEmpty() && tid > 0) {
                            out.put("action", "open");
                            out.put("mediaType", mt);
                            out.put("tmdbId", tid);
                            return out.toString();
                        }
                    }
                    return null;
                }
                if ("play".equals(host) || "open".equals(host)) {
                    String key = data.getQueryParameter("key");
                    String q = data.getQueryParameter("q");
                    if (key != null && !key.trim().isEmpty()) {
                        String clean = key.trim();
                        out.put("action", host);
                        out.put("key", clean.substring(0, Math.min(120, clean.length())));
                        return out.toString();
                    }
                    if (q != null && !q.trim().isEmpty()) {
                        String clean = q.trim();
                        out.put("action", host);
                        out.put("query", clean.substring(0, Math.min(120, clean.length())));
                        return out.toString();
                    }
                    return null;
                }
                if ("search".equals(host)) {
                    String q = data.getQueryParameter("q");
                    if (q == null || q.trim().isEmpty()) return null;
                    String clean = q.trim();
                    out.put("action", "search");
                    out.put("query", clean.substring(0, Math.min(120, clean.length())));
                    return out.toString();
                }
                if ("live".equals(host)) {
                    String ch = data.getQueryParameter("channel");
                    if (ch == null || ch.trim().isEmpty()) ch = data.getQueryParameter("q");
                    if (ch == null || ch.trim().isEmpty()) return null;
                    String clean = ch.trim();
                    out.put("action", "live");
                    out.put("channel", clean.substring(0, Math.min(100, clean.length())));
                    return out.toString();
                }
            }
        } catch (Throwable ignored) {}
        return null;
    }

    @Override
    protected void onResume() {
        super.onResume();
        webPauseEpoch++;
        applySystemUiPolicy();
        onNativeAudioOutputChanged(); // a receiver can wake or change while the app is in the background
        if (web != null) {
            web.onResume();
            web.resumeTimers();
        }
        if (connectionScreen != null) connectionScreen.resume();
        // Lazily bring up Google Cast on phones/tablets only (TV boxes are receivers, not senders;
        // skipping MediaRouter discovery on Android TV saves continuous mDNS/CPU wakeups).
        if (!isTvDevice() && !BuildConfig.AMAZON_DISTRIBUTION) {
            try { startCastDiscovery(); } catch (Throwable ignored) {}
        }
        scheduleTvFocusRecovery("resume");
        if (nativePlayerOpen() && nativePlayer != null && !nativeProgressRunning) {
            startNativeProgress();
            if (nativeChrome != null && nativeChrome.getVisibility() == View.VISIBLE) {
                scheduleNativeChromeHide();
            }
        }
        // Returned from granting "install unknown apps"? Continue the update the user already started,
        // so they never have to press Update a second time.
        if (pendingUpdateUrl != null
                && (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getPackageManager().canRequestPackageInstalls())) {
            String u = pendingUpdateUrl; pendingUpdateUrl = null;
            downloadAndInstallUpdate(u);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applySystemUiPolicy();
            scheduleTvFocusRecovery("window");
        }
    }

    private void scheduleTvFocusRecovery(String reason) {
        // The mic session makes the window focus flap. Each flap used to
        // re-grab the page, so voice search flashed the whole screen.
        if (voiceListening) return;
        final int epoch = ++focusRecoveryEpoch;
        recoverTvFocus(reason);
        // Mirrored by focusSearchMic() retries in web/index.html (80/220/520/1100/1600).
        // A later tick here without a matching JS re-land steals Search mic focus after ~1s.
        long[] delays = new long[] { 80L, 220L, 520L, 1100L };
        for (long delay : delays) {
            root.postDelayed(() -> {
                if (epoch == focusRecoveryEpoch) recoverTvFocus(reason);
            }, delay);
        }
    }

    private void recoverTvFocus(String reason) {
        if (voiceListening) return;
        if (root == null) return;
        if (setup != null && setup.getVisibility() == View.VISIBLE) {
            if (isTvDevice()) {
                if (addr != null) addr.requestFocus();
            } else {
                root.requestFocus();
            }
            return;
        }
        if (connectionScreenInFront()) {
            connectionScreen.keepFocus();
            return;
        }
        // IME / text-field focus: do not steal the WebView out from under Gboard.
        // Search typing used to die when window-focus recovery re-requested web at 520/1100ms.
        if (pageInputFocused) return;
        // In native GUIDE mode the WebView owns focus (the EPG is web-rendered), so fall through to
        // the web.requestFocus() branch below. Without this guard a lost focus in guide/PiP mode
        // requested focus on the non-focusable player layer (a no-op) and the guide went dead to
        // the D-pad until BACK was pressed.
        if (nativePlayerOpen() && !nativeGuideMode) {
            View current = getCurrentFocus();
            if (current == null || !current.isShown()) {
                if (nativePlayBtn != null && nativeChrome != null && nativeChrome.getVisibility() == View.VISIBLE) {
                    nativePlayBtn.requestFocus();
                } else if (nativePlayerLayer != null) {
                    nativePlayerLayer.requestFocus();
                }
            }
            return;
        }
        if (web != null && web.getVisibility() == View.VISIBLE) {
            web.setFocusable(true);
            web.setFocusableInTouchMode(true);
            // A settings hash change fires onPageFinished without losing native
            // focus. Re-requesting it on every retry moves DOM focus back to
            // Profiles, away from the control the viewer just selected.
            if (!"page".equals(reason) || !pageTvReady || !isTvDevice() || !web.hasFocus()) {
                web.requestFocus();
            }
            if (pageTvReady) flushPendingTvKeys();
        } else {
            root.requestFocus();
        }
    }

    private void applySystemUiPolicy() {
        try {
            // Immersive (bars hidden) on TV always; on a phone only while a video is fullscreen.
            // Otherwise (phone, browsing) the status bar (top) and back/home/recents nav bar
            // (bottom) stay visible so the app sits inside the normal system UI.
            boolean immersive = isTvDevice() || phonePlaybackOrientationLocked;
            if (isTvDevice()) {
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE);
            } else if (!phonePlaybackOrientationLocked) {
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            }
            View decor = getWindow().getDecorView();
            if (immersive) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    WindowManager.LayoutParams lp = getWindow().getAttributes();
                    lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                    getWindow().setAttributes(lp);
                }
                decor.setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
            } else {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    WindowManager.LayoutParams lp = getWindow().getAttributes();
                    lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
                    getWindow().setAttributes(lp);
                }
                // Bars VISIBLE, but lay the content out edge-to-edge UNDER them; the root inset
                // listener pads it back below the status bar / above the nav bar. Doing it this way
                // (rather than relying on the framework to inset) is consistent across Android
                // versions — API 35+ is edge-to-edge regardless of these flags.
                decor.setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
            }
            // Re-run the inset padding for the new immersive state (e.g. entering/leaving fullscreen video).
            if (root != null) root.requestApplyInsets();
        } catch (Exception ignored) {
        }
    }

    private boolean ensureWebViewReady() {
        String problem = webViewSupportProblem();
        if (problem != null) {
            Log.e(TAG, problem);
            return false;
        }
        if (web != null) return true;
        try {
            buildWebView();
            return true;
        } catch (Throwable t) {
            Log.e(TAG, "WebView startup failed", t);
            disposeWebView(web, false);
            return false;
        }
    }

    private String webViewUnavailableMessage() {
        String problem = webViewSupportProblem();
        if (problem != null) return problem;
        return "Android System WebView could not start. Update Android System WebView or Chrome, then reopen Triboon.";
    }

    private String webViewSupportProblem() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null;
        try {
            PackageInfo pkg = WebView.getCurrentWebViewPackage();
            if (pkg == null) {
                return "Android System WebView is missing or disabled. Update or enable Android System WebView or Chrome, then reopen Triboon.";
            }
            int major = parseMajorVersion(pkg.versionName);
            if (major > 0 && major < MIN_WEBVIEW_MAJOR) {
                return "Android System WebView is too old for Triboon. Update Android System WebView or Chrome, then reopen the app.";
            }
            return null;
        } catch (Throwable t) {
            Log.e(TAG, "WebView provider check failed", t);
            return "Android System WebView is not available. Update Android System WebView or Chrome, then reopen Triboon.";
        }
    }

    private int parseMajorVersion(String versionName) {
        if (versionName == null) return 0;
        try {
            String first = versionName.trim().split("\\.", 2)[0];
            return first.isEmpty() ? 0 : Integer.parseInt(first);
        } catch (Exception ignored) {
            return 0;
        }
    }

    private SharedPreferences prefs() { return getSharedPreferences(PREFS, MODE_PRIVATE); }

    private String normalizeServerUrl(String raw) {
        String url = raw == null ? "" : raw.trim();
        if (url.isEmpty()) return "";
        url = url.replaceAll("(?i)%3a", ":").replaceAll("(?i)%2f", "/");
        if (!url.startsWith("http://") && !url.startsWith("https://")) url = "http://" + url;
        return url.replaceAll("/+$", "");
    }

    private String serverUrlValidationError(String url) {
        try {
            Uri u = Uri.parse(url == null ? "" : url.trim());
            String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.US);
            if ("https".equals(scheme)) return "";
            if (!"http".equals(scheme)) return "Use an http or https Triboon server address.";
            if (isLocalCleartextServerHost(u.getHost())) return "";
        } catch (Exception ignored) {
        }
        return "Use HTTPS for remote Triboon addresses. Plain HTTP is limited to local/private LAN servers.";
    }

    // True when the address is plain HTTP to a non-local (remote) host — the one validation failure a
    // user may deliberately override by confirming they accept an unencrypted connection.
    private boolean isRemoteCleartextServer(String url) {
        try {
            Uri u = Uri.parse(url == null ? "" : url.trim());
            String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.US);
            return "http".equals(scheme) && !isLocalCleartextServerHost(u.getHost());
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean isLocalCleartextServerHost(String host) {
        if (host == null) return false;
        String h = host.trim().toLowerCase(Locale.US);
        if (h.isEmpty()) return false;
        if (h.startsWith("[") && h.endsWith("]")) h = h.substring(1, h.length() - 1);
        if (isAndroidLoopbackAlias(h)) return true;
        if (h.indexOf('.') < 0 && !h.matches("[0-9]+") && !h.startsWith("0x")) return true; // short LAN names like "triboon" or "nas".
        if (h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home.arpa")) return true;
        if (!hostLooksLiteral(h)) return false;
        try {
            return isLocalCleartextServerAddress(InetAddress.getByName(h));
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean isLocalCleartextServerAddress(InetAddress addr) {
        if (addr == null) return false;
        if (addr.isLoopbackAddress() || addr.isLinkLocalAddress() || addr.isSiteLocalAddress()) return true;
        byte[] b = addr.getAddress();
        if (b == null) return false;
        if (b.length == 4) return isLocalCleartextIpv4Bytes(b, 0);
        if (b.length == 16) {
            int b0 = b[0] & 0xff;
            if ((b0 & 0xfe) == 0xfc) return true; // Unique local fc00::/7
            boolean mapped = true;
            for (int i = 0; i < 10; i++) mapped = mapped && b[i] == 0;
            if (mapped && (b[10] & 0xff) == 0xff && (b[11] & 0xff) == 0xff) {
                return isLocalCleartextIpv4Bytes(b, 12);
            }
            if (b0 == 0 && (b[1] & 0xff) == 0x64 && (b[2] & 0xff) == 0xff && (b[3] & 0xff) == 0x9b) {
                return isLocalCleartextIpv4Bytes(b, 12); // Well-known NAT64 prefix.
            }
        }
        return false;
    }

    private boolean isLocalCleartextIpv4Bytes(byte[] b, int offset) {
        if (b == null || b.length < offset + 4) return false;
        int a = b[offset] & 0xff;
        int c = b[offset + 1] & 0xff;
        if (a == 10 || a == 127) return true;
        if (a == 100 && c >= 64 && c <= 127) return true; // Private overlay/Tailscale-style CGNAT.
        if (a == 169 && c == 254) return true;
        if (a == 172 && c >= 16 && c <= 31) return true;
        return a == 192 && c == 168;
    }

    private int normalizedPort(Uri u) {
        if (u == null) return -1;
        int port = u.getPort();
        if (port > 0) return port;
        String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.US);
        if ("https".equals(scheme)) return 443;
        if ("http".equals(scheme)) return 80;
        return -1;
    }

    private boolean sameOrigin(Uri a, Uri b) {
        if (a == null || b == null) return false;
        String as = a.getScheme() == null ? "" : a.getScheme().toLowerCase(Locale.US);
        String bs = b.getScheme() == null ? "" : b.getScheme().toLowerCase(Locale.US);
        String ah = a.getHost() == null ? "" : a.getHost().toLowerCase(Locale.US);
        String bh = b.getHost() == null ? "" : b.getHost().toLowerCase(Locale.US);
        if (as.isEmpty() || !as.equals(bs) || ah.isEmpty() || normalizedPort(a) != normalizedPort(b)) {
            return false;
        }
        return ah.equals(bh) || (isAndroidLoopbackAlias(ah) && isAndroidLoopbackAlias(bh));
    }

    private boolean isAndroidLoopbackAlias(String host) {
        if (host == null) return false;
        String h = host.trim().toLowerCase(Locale.US);
        if (h.startsWith("[") && h.endsWith("]")) h = h.substring(1, h.length() - 1);
        return "localhost".equals(h) || "127.0.0.1".equals(h) || "::1".equals(h) || "10.0.2.2".equals(h);
    }

    private boolean isTrustedServerUrl(String raw) {
        String server = normalizeServerUrl(prefs().getString(KEY_SERVER, ""));
        if (server.isEmpty() || raw == null || raw.trim().isEmpty()) return false;
        try {
            return sameOrigin(Uri.parse(raw), Uri.parse(server));
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean trustedBridgeOrigin() {
        return isTrustedServerUrl(currentWebUrl);
    }

    private String jsonEscape(String value) {
        if (value == null) return "";
        return value.replace("\\", "\\\\").replace("\"", "\\\"");
    }

    private boolean allowedAppUpdateUrl(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.US);
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.US);
        String path = uri.getPath() == null ? "" : uri.getPath();
        if (!"https".equals(scheme) || !"github.com".equals(host)) return false;
        // Pin the official repository and stable asset names. The downloaded archive is also
        // checked for package id, production signer, and a higher versionCode before installation.
        return UpdateVerifier.allowedGithubReleasePath(path);
    }

    private void openPlayStoreListing() {
        String pkg = getPackageName();
        try {
            Intent market = new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + pkg));
            market.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(market);
        } catch (Exception ignored) {
            try {
                Intent web = new Intent(Intent.ACTION_VIEW,
                        Uri.parse("https://play.google.com/store/apps/details?id=" + pkg));
                web.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(web);
            } catch (Exception e) {
                Toast.makeText(this, "Updates are delivered through Google Play", Toast.LENGTH_SHORT).show();
            }
        }
    }

    // Canonical Amazon Appstore ASIN for Triboon (Fire TV / Fire OS). Using `asin=` avoids
    // "App not Found" on Fire TV clients where `p=<package>` lookup is unavailable.
    private static final String AMAZON_APPSTORE_ASIN = "B0GZGF3LSG";

    private void openAmazonAppstoreListing() {
        try {
            Intent amzn = new Intent(Intent.ACTION_VIEW,
                    Uri.parse("amzn://apps/android?asin=" + AMAZON_APPSTORE_ASIN));
            amzn.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(amzn);
        } catch (Exception ignored) {
            try {
                Intent web = new Intent(Intent.ACTION_VIEW,
                        Uri.parse("https://www.amazon.com/gp/mas/dl/android?asin=" + AMAZON_APPSTORE_ASIN));
                web.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(web);
            } catch (Exception e) {
                Toast.makeText(this, "Updates are delivered through the Amazon Appstore", Toast.LENGTH_SHORT).show();
            }
        }
    }

    private void openExternalUrl(String rawUrl) {
        if (BuildConfig.AMAZON_DISTRIBUTION) {
            openAmazonAppstoreListing();
            return;
        }
        if (BuildConfig.PLAY_DISTRIBUTION) {
            openPlayStoreListing();
            return;
        }
        try {
            Uri uri = Uri.parse(rawUrl == null ? "" : rawUrl.trim());
            if (!allowedAppUpdateUrl(uri)) {
                Toast.makeText(this, "Update link was blocked", Toast.LENGTH_SHORT).show();
                return;
            }
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(this, "Could not open update link", Toast.LENGTH_SHORT).show();
        }
    }

    private volatile boolean updateInProgress = false;
    private String pendingUpdateUrl = null;       // set when we bounce the user to grant "install unknown apps"
    private String pendingDeepLinkJson = null;
    private java.io.File cachedUpdateApk = null;   // last APK downloaded this session — a re-press installs it instantly

    // Download the signed release APK (same allowlisted GitHub URL the browser path uses) and hand
    // it straight to the system package installer — no browser/downloader detour. A failed
    // download or verification never reaches Package Installer.
    private void downloadAndInstallUpdate(String rawUrl) {
        if (BuildConfig.AMAZON_DISTRIBUTION) {
            openAmazonAppstoreListing();
            return;
        }
        if (BuildConfig.PLAY_DISTRIBUTION) {
            openPlayStoreListing();
            return;
        }
        final String url = rawUrl == null ? "" : rawUrl.trim();
        Uri uri = Uri.parse(url);
        if (!allowedAppUpdateUrl(uri)) { Toast.makeText(this, "Update link was blocked", Toast.LENGTH_SHORT).show(); return; }
        if (updateInProgress) { Toast.makeText(this, "Update is already downloading…", Toast.LENGTH_SHORT).show(); return; }
        // Android 8+: the app needs the one-time "install unknown apps" grant. Send the user there and
        // REMEMBER the URL so onResume continues automatically once it's granted — no second press.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
            pendingUpdateUrl = url;
            Toast.makeText(this, "Allow Triboon to install apps — the update continues automatically", Toast.LENGTH_LONG).show();
            try {
                Intent perm = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                perm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(perm);
            } catch (Exception e) { pendingUpdateUrl = null; openExternalUrl(url); }
            return;
        }
        // Already downloaded this session? Go straight to the installer — if the install prompt didn't
        // surface the first time, a re-press installs instantly instead of downloading all over again.
        if (cachedUpdateApk != null && cachedUpdateApk.isFile()
                && cachedUpdateApk.length() > 100000) {
            launchApkInstall(cachedUpdateApk);
            return;
        }
        cachedUpdateApk = null;
        updateInProgress = true;
        Toast.makeText(this, "Downloading update…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            java.io.File out = new java.io.File(getCacheDir(), "triboon-update.apk");
            try {
                java.net.HttpURLConnection conn = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(60000);
                conn.setRequestProperty("User-Agent", "TriboonTV/" + BuildConfig.VERSION_NAME);
                int code = conn.getResponseCode();
                if (code != 200) throw new java.io.IOException("HTTP " + code);
                try (java.io.InputStream in = conn.getInputStream();
                     java.io.FileOutputStream fos = new java.io.FileOutputStream(out)) {
                    byte[] buf = new byte[65536]; int n; long total = 0;
                    while ((n = in.read(buf)) != -1) {
                        total += n;
                        if (total > APP_UPDATE_MAX_BYTES) {
                            throw new java.io.IOException("downloaded update is too large");
                        }
                        fos.write(buf, 0, n);
                    }
                }
                conn.disconnect();
                if (out.length() < 100000) throw new java.io.IOException("downloaded file too small");
                if (!verifyDownloadedUpdate(out)) {
                    throw new java.io.IOException("downloaded update failed verification");
                }
                runOnUiThread(() -> { updateInProgress = false; cachedUpdateApk = out; launchApkInstall(out); });
            } catch (Exception e) {
                if (out.isFile()) out.delete();
                runOnUiThread(() -> {
                    updateInProgress = false;
                    Toast.makeText(this, "Update download or verification failed", Toast.LENGTH_LONG).show();
                });
            }
        }, "triboon-update-dl").start();
    }

    private boolean verifyDownloadedUpdate(java.io.File apk) {
        if (apk == null || !apk.isFile() || apk.length() < 100000 || apk.length() > APP_UPDATE_MAX_BYTES) {
            return false;
        }
        try {
            android.content.pm.PackageManager pm = getPackageManager();
            android.content.pm.PackageInfo candidate;
            byte[][] modernSigners = null;
            byte[][] legacySigners;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                // Android 9 and 10 can leave signingInfo empty for an archive when only
                // GET_SIGNING_CERTIFICATES is asked, which failed every in-app update there.
                // Ask for both; signingInfo stays first, the old list is only the fallback.
                candidate = pm.getPackageArchiveInfo(apk.getAbsolutePath(),
                        android.content.pm.PackageManager.GET_SIGNING_CERTIFICATES
                                | android.content.pm.PackageManager.GET_SIGNATURES);
                if (candidate == null) return false;
                if (candidate.signingInfo != null) {
                    modernSigners = signerBytes(candidate.signingInfo.getApkContentsSigners());
                }
                legacySigners = signerBytes(candidate.signatures);
            } else {
                candidate = pm.getPackageArchiveInfo(apk.getAbsolutePath(),
                        android.content.pm.PackageManager.GET_SIGNATURES);
                if (candidate == null) return false;
                legacySigners = signerBytes(candidate.signatures);
            }
            byte[] signerCert = UpdateVerifier.pickSingleSigner(modernSigners, legacySigners);
            if (signerCert == null) return false;
            String signer = sha256Hex(signerCert);
            android.content.pm.PackageInfo installed = pm.getPackageInfo(getPackageName(), 0);
            long candidateCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                    ? candidate.getLongVersionCode() : candidate.versionCode;
            long installedCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                    ? installed.getLongVersionCode() : installed.versionCode;
            return UpdateVerifier.metadataAllowed(candidate.packageName, candidateCode,
                    installedCode, signer);
        } catch (Exception ignored) {
            return false;
        }
    }

    private static byte[][] signerBytes(android.content.pm.Signature[] signers) {
        if (signers == null) return null;
        byte[][] out = new byte[signers.length][];
        for (int i = 0; i < signers.length; i++) out[i] = signers[i] == null ? null : signers[i].toByteArray();
        return out;
    }

    private String sha256Hex(byte[] value) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(value);
        StringBuilder out = new StringBuilder(digest.length * 2);
        for (byte b : digest) out.append(String.format(Locale.US, "%02x", b & 0xff));
        return out.toString();
    }

    private void launchApkInstall(java.io.File apk) {
        if (apk == null || !apk.isFile()) {
            cachedUpdateApk = null;
            Toast.makeText(this, "Update verification failed", Toast.LENGTH_LONG).show();
            return;
        }
        Thread t = new Thread(() -> {
            boolean ok = verifyDownloadedUpdate(apk);
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                if (!ok) {
                    if (apk.isFile()) apk.delete();
                    cachedUpdateApk = null;
                    Toast.makeText(this, "Update verification failed", Toast.LENGTH_LONG).show();
                    return;
                }
                launchVerifiedApkInstall(apk);
            });
        }, "TriboonApkVerify");
        t.setDaemon(true);
        t.start();
    }

    private void launchVerifiedApkInstall(java.io.File apk) {
        if (apk == null || !apk.isFile()) return;
        try {
            Uri apkUri = androidx.core.content.FileProvider.getUriForFile(this, getPackageName() + ".updateprovider", apk);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(this, "Could not start the installer", Toast.LENGTH_SHORT).show();
        }
    }

    private boolean isBlockedPersonalIptvAddress(InetAddress addr) {
        if (addr == null) return true;
        if (addr.isAnyLocalAddress() || addr.isLoopbackAddress() || addr.isLinkLocalAddress()
                || addr.isSiteLocalAddress() || addr.isMulticastAddress()) return true;
        byte[] b = addr.getAddress();
        if (b == null) return true;
        if (b.length == 4) return isBlockedIpv4Bytes(b, 0);
        if (b.length == 16) {
            int b0 = b[0] & 0xff;
            int b1 = b[1] & 0xff;
            int b2 = b[2] & 0xff;
            int b3 = b[3] & 0xff;
            if ((b0 & 0xfe) == 0xfc) return true;                 // Unique local fc00::/7
            if (b0 == 0x20 && b1 == 0x02) return true;             // 6to4 can embed private IPv4
            if (b0 == 0x20 && b1 == 0x01 && b2 == 0 && b3 == 0) return true; // Teredo
            boolean mapped = true;
            for (int i = 0; i < 10; i++) mapped = mapped && b[i] == 0;
            if (mapped && (b[10] & 0xff) == 0xff && (b[11] & 0xff) == 0xff) {
                return isBlockedIpv4Bytes(b, 12);
            }
            if (b0 == 0 && b1 == 0x64 && b2 == 0xff && b3 == 0x9b) {
                return isBlockedIpv4Bytes(b, 12);                 // Well-known NAT64 prefix
            }
        }
        return false;
    }

    private boolean isBlockedIpv4Bytes(byte[] b, int offset) {
        if (b == null || b.length < offset + 4) return true;
        int a = b[offset] & 0xff;
        int c = b[offset + 1] & 0xff;
        if (a == 0 || a == 10 || a == 127) return true;
        if (a == 100 && c >= 64 && c <= 127) return true;          // CGNAT
        if (a == 169 && c == 254) return true;
        if (a == 172 && c >= 16 && c <= 31) return true;
        if (a == 192 && (c == 0 || c == 168)) return true;
        if (a == 198 && (c == 18 || c == 19)) return true;
        return a >= 224;
    }

    private static class ValidatedNativeUrl {
        final String originalUrl;
        final String connectUrl;
        final String hostHeader;

        ValidatedNativeUrl(String originalUrl, String connectUrl, String hostHeader) {
            this.originalUrl = originalUrl == null ? "" : originalUrl;
            this.connectUrl = connectUrl == null ? "" : connectUrl;
            this.hostHeader = hostHeader == null ? "" : hostHeader;
        }
    }

    private static class PersonalIptvHostPin {
        final InetAddress address;
        final long expiresAt;

        PersonalIptvHostPin(InetAddress address, long expiresAt) {
            this.address = address;
            this.expiresAt = expiresAt;
        }
    }

    private String hostHeaderFor(Uri u) {
        if (u == null || u.getHost() == null || u.getHost().trim().isEmpty()) return "";
        String host = u.getHost().trim();
        if (host.indexOf(':') >= 0 && !host.startsWith("[") && !host.endsWith("]")) {
            host = "[" + host + "]";
        }
        int port = u.getPort();
        String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.US);
        boolean defaultPort = ("http".equals(scheme) && port == 80) || ("https".equals(scheme) && port == 443);
        return port > 0 && !defaultPort ? host + ":" + port : host;
    }

    private String addressAuthority(InetAddress address, int port, String scheme) {
        String host = address == null ? "" : address.getHostAddress();
        if (host.indexOf('%') >= 0) host = host.substring(0, host.indexOf('%'));
        if (host.indexOf(':') >= 0 && !host.startsWith("[") && !host.endsWith("]")) {
            host = "[" + host + "]";
        }
        boolean defaultPort = ("http".equals(scheme) && port == 80) || ("https".equals(scheme) && port == 443);
        return port > 0 && !defaultPort ? host + ":" + port : host;
    }

    private boolean hostHeaderSafe(String hostHeader) {
        return hostHeader != null && !hostHeader.trim().isEmpty()
                && hostHeader.indexOf('\r') < 0 && hostHeader.indexOf('\n') < 0;
    }

    private boolean hostLooksLiteral(String host) {
        if (host == null) return false;
        String h = host.trim();
        if (h.isEmpty()) return false;
        return h.indexOf(':') >= 0 || h.matches("^[0-9.]+$");
    }

    private ValidatedNativeUrl validateAndPinPersonalIptvUrl(String raw) throws IOException {
        String url = normalizeHttpUrl(raw, false);
        Uri u = Uri.parse(url);
        String scheme = u == null || u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.US);
        String host = u == null || u.getHost() == null ? "" : u.getHost().trim();
        if (!"http".equals(scheme) && !"https".equals(scheme)) throw new IOException("only http/https URLs are supported");
        if (host.isEmpty()) throw new IOException("host is missing");
        if ("localhost".equalsIgnoreCase(host) || host.toLowerCase(Locale.US).endsWith(".localhost")) {
            throw new IOException("local/private IPTV hosts are blocked on this device");
        }
        String cacheKey = scheme + "|" + host.toLowerCase(Locale.US) + "|" + normalizedPort(u);
        long now = SystemClock.elapsedRealtime();
        PersonalIptvHostPin cached = personalIptvHostSafetyCache.get(cacheKey);
        InetAddress picked = cached != null && cached.expiresAt > now ? cached.address : null;
        if (picked == null) {
            if (!hostLooksLiteral(host) && Looper.myLooper() == Looper.getMainLooper()) {
                // B15A-02 (A1-4): never run DNS on the UI thread. The bridge warms the pin first
                // (warmNativePlaybackPins); a caller that still lands here gets a readable error.
                // A numeric IP needs no DNS (getAllByName only parses it), so it is not refused.
                throw new IOException("stream host is still being checked; try again");
            }
            InetAddress[] addresses = InetAddress.getAllByName(host);
            if (addresses == null || addresses.length == 0) throw new IOException("host could not be resolved");
            for (InetAddress address : addresses) {
                if (isBlockedPersonalIptvAddress(address)) {
                    throw new IOException("local/private IPTV hosts are blocked on this device");
                }
            }
            picked = addresses[0];
            personalIptvHostSafetyCache.put(cacheKey, new PersonalIptvHostPin(picked, now + PERSONAL_IPTV_HOST_SAFETY_TTL_MS));
        }
        if ("https".equals(scheme) && !hostLooksLiteral(host)) {
            throw new IOException("device-local HTTPS IPTV cannot be DNS-pinned on this Android build; add this playlist to the server instead");
        }
        String hostHeader = hostHeaderFor(u);
        if (!hostHeaderSafe(hostHeader)) throw new IOException("invalid IPTV host");
        String pinnedAuthority = addressAuthority(picked, u.getPort(), scheme);
        String pinnedUrl = u.buildUpon().encodedAuthority(pinnedAuthority).build().toString();
        return new ValidatedNativeUrl(url, pinnedUrl, hostHeader);
    }

    private String validatedPersonalIptvUrl(String raw) throws IOException {
        return validateAndPinPersonalIptvUrl(raw).originalUrl;
    }

    private ValidatedNativeUrl validateNativePlaybackUrl(String raw) throws IOException {
        String url = normalizeHttpUrl(raw, false);
        if (url.isEmpty()) throw new IOException("missing stream url");
        if (isTrustedServerUrl(url)) return new ValidatedNativeUrl(url, url, "");
        return validateAndPinPersonalIptvUrl(url);
    }

    private String nativeThrowableMessage(Throwable e) {
        String msg = e == null ? "" : e.getMessage();
        if (msg == null || msg.trim().isEmpty()) {
            msg = e == null ? "native player failed" : e.getClass().getSimpleName();
        }
        return msg;
    }

    // B15A-02 (A1-4): runs on the JavaBridge thread before a native start is posted. Validates
    // (and so DNS-pins, TTL 60s) every URL startNativePlayback will check on the UI thread.
    // Returns the primary URL's failure, or null. Fallback failures are logged and skipped
    // there as before.
    private Throwable warmNativePlaybackPins(String json) {
        try {
            org.json.JSONObject j = new org.json.JSONObject(json == null ? "{}" : json);
            try {
                validateNativePlaybackUrl(j.optString("url", ""));
            } catch (Throwable e) {
                return e;
            }
            warmNativeFallbackPin(j.optString("fallbackUrl", ""), "primary fallback");
            warmNativeFallbackPin(j.optString("subtitleUrl", ""), "subtitle");
            org.json.JSONArray fallbacks = j.optJSONArray("fallbacks");
            if (fallbacks != null) {
                for (int i = 0; i < fallbacks.length(); i++) {
                    org.json.JSONObject fb = fallbacks.optJSONObject(i);
                    if (fb != null) warmNativeFallbackPin(fb.optString("url", ""), "fallback " + i);
                }
            }
            return null;
        } catch (Throwable e) {
            return e;
        }
    }

    private void warmNativeFallbackPin(String raw, String label) {
        if (raw == null || raw.trim().isEmpty()) return;
        try {
            validateNativePlaybackUrl(raw);
        } catch (Throwable e) {
            Log.w(TAG, "Native " + label + " precheck failed: " + nativeThrowableMessage(e));
        }
    }

    private ValidatedNativeUrl optionalNativeFallbackUrl(String raw, String label) {
        String url = raw == null ? "" : raw.trim();
        if (url.isEmpty()) return null;
        try {
            return validateNativePlaybackUrl(url);
        } catch (Exception e) {
            Log.w(TAG, "Skipping invalid native fallback " + label + ": " + nativeThrowableMessage(e));
            return null;
        }
    }

    private ValidatedNativeUrl validateNativeSubtitleOverlayUrl(String raw, String pinnedHostHeader) throws IOException {
        ValidatedNativeUrl safe = validateNativePlaybackUrl(raw);
        String hostHeader = safe.hostHeader;
        try {
            String connectHost = Uri.parse(safe.connectUrl).getHost();
            if (hostHeaderSafe(pinnedHostHeader) && hostLooksLiteral(connectHost)) {
                hostHeader = pinnedHostHeader.trim();
            }
        } catch (Exception ignored) {}
        return new ValidatedNativeUrl(safe.originalUrl, safe.connectUrl, hostHeader);
    }

    private String validatedNativePlaybackUrl(String raw) throws IOException {
        return validateNativePlaybackUrl(raw).connectUrl;
    }

    private boolean isTvDevice() {
        android.app.UiModeManager ui = (android.app.UiModeManager) getSystemService(UI_MODE_SERVICE);
        return ui != null && ui.getCurrentModeType() == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION;
    }

    private void setPhonePlaybackOrientation(boolean active) {
        if (isTvDevice()) return;
        try {
            if (active) {
                if (!phonePlaybackOrientationLocked) {
                    phoneOrientationBeforePlayback = getRequestedOrientation();
                    phonePlaybackOrientationLocked = true;
                }
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            } else if (phonePlaybackOrientationLocked) {
                phonePlaybackOrientationLocked = false;
                setRequestedOrientation(phoneOrientationBeforePlayback);
                phoneOrientationBeforePlayback = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
            }
            // The lock flag just flipped — re-apply so bars hide on entering fullscreen video
            // and the status/nav bars come back on exit.
            applySystemUiPolicy();
        } catch (Exception ignored) {
        }
    }

    private void hidePhoneKeyboard(View tokenView) {
        if (isTvDevice()) return;
        try {
            View v = tokenView == null ? root : tokenView;
            if (v == null) return;
            ((android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE))
                    .hideSoftInputFromWindow(v.getWindowToken(), 0);
        } catch (Exception ignored) {
        }
    }

    // ---------- WebView ----------
    @SuppressLint("SetJavaScriptEnabled")
    private void buildWebView() {
        // Lets chrome://inspect (or the DevTools protocol over adb) attach to the page —
        // adb access is owner-gated anyway, and this is how TV-side issues get diagnosed.
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        web = new WebView(this);
        web.setLayerType(View.LAYER_TYPE_HARDWARE, null);
        // Fire TV draws a page's first video behind the page and cuts a hole for it. That hole does not go
        // through a flattened layer: the first Multiview channel had sound but no picture.
        if (getPackageManager().hasSystemFeature("amazon.hardware.fire_tv")) web.setLayerType(View.LAYER_TYPE_NONE, null);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }
        // The shell HTML is served no-cache by the server. Keep WebView's normal disk cache
        // for art/assets between launches; only flush once after an APK version change.
        String cacheVersion = prefs().getString(KEY_CACHE_VERSION, "");
        if (!BuildConfig.VERSION_NAME.equals(cacheVersion)) {
            web.postDelayed(() -> {
                if (web == null) return;
                web.clearCache(true);
                prefs().edit().putString(KEY_CACHE_VERSION, BuildConfig.VERSION_NAME).apply();
            }, 5500);
        }
        web.setBackgroundColor(0xFF0B0812);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);                       // login token lives in localStorage
        s.setMediaPlaybackRequiresUserGesture(false);       // press-play = instant playback
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setOffscreenPreRaster(true);
        s.setSupportZoom(false);
        // Tag the UA so the web UI can adapt. Phones stay in responsive touch mode; TVs get
        // the D-pad shell class and direct-play-first TV treatment.
        boolean isTv = isTvDevice();
        s.setUserAgentString(s.getUserAgentString() + (isTv ? " TriboonTV/" : " TriboonAndroid/") + BuildConfig.VERSION_NAME);

        // TV surfaces vary (1080p UI on onn-class boxes, true 4K on a Shield set to 4K UI).
        // Left to its own devices the WebView lays the page out at a tablet-ish width and
        // upscales — soft on a 4K panel. Lay out at a fixed CSS width and scale it onto
        // the REAL surface. 1440 matches Plex Home on this TV (1280 too big, 1920 too small).
        android.util.DisplayMetrics dm = new android.util.DisplayMetrics();
        getWindowManager().getDefaultDisplay().getRealMetrics(dm);
        if (isTv) {
            s.setUseWideViewPort(false);
            // 1440 CSS px is the Plex 10-foot size on this TV (checked on-device against
            // Plex Home). 1280 was ~50% too big; 1920 made rail/icons/posters desktop-small.
            // Only the page LAYOUT scales — video still decodes at full surface resolution.
            web.setInitialScale((int) Math.round(Math.max(dm.widthPixels, dm.heightPixels) / 1440.0 * 100));
        } else {
            // Phone/tablet sideloads keep stock responsive behavior.
            s.setLoadWithOverviewMode(true);
            s.setUseWideViewPort(true);
        }

        web.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView v, String url, android.graphics.Bitmap favicon) {
                pageReady = false;
                pageTvReady = false;
                mainFrameFailed = httpErrorBeforeStart;
                httpErrorBeforeStart = false;
                currentWebUrl = url == null ? "" : url;
                pendingTvKeys.clear();
            }

            @Override public void onPageFinished(WebView v, String url) {
                httpErrorBeforeStart = false;
                if (mainFrameFailed) return; // the connection screen or the form is already up
                clearConnectingServer();
                connectingFromForm = false;
                hideConnectionScreen();
                if (setup != null && setup.getVisibility() == View.VISIBLE) return;
                pageReady = true;
                currentWebUrl = url == null ? "" : url;
                scheduleTvFocusRecovery("page");
                if (!isTvDevice()) clearPhoneInitialWebInputFocus();
                flushPendingDeepLink();
            }

            @Override public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) onServerPageFailed(ConnectionState.NO_ANSWER);
            }

            // A proxy or tunnel in front of a stopped server answers with its own error page.
            @Override public void onReceivedHttpError(WebView v, WebResourceRequest req, WebResourceResponse res) {
                if (req.isForMainFrame() && res != null && ConnectionState.serverIsAway(res.getStatusCode())) {
                    httpErrorBeforeStart = true;
                    onServerPageFailed(res.getStatusCode());
                }
            }

            @Override
            @androidx.annotation.RequiresApi(Build.VERSION_CODES.O)
            public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
                final boolean didCrash = detail != null && detail.didCrash();
                final int priorityAtExit = detail == null ? -1 : detail.rendererPriorityAtExit();
                root.post(() -> recoverWebRenderer(v, didCrash, priorityAtExit));
                return true;
            }

            // Stay inside the app: only the configured server's pages render here. The web UI
            // hands video off to intent URLs only on desktop (VLC), so anything else is noise.
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                Uri u = req.getUrl();
                return u == null || !isTrustedServerUrl(u.toString());
            }
        });

        // HTML5 fullscreen (the player's F toggle) → swap in the custom view like a video app.
        // JS dialogs (the web app's add-profile prompt()s, delete confirm()s) get native,
        // D-pad-friendly dialogs — a WebView silently returns null for them otherwise.
        web.setWebChromeClient(new WebChromeClient() {
            // WebView paints a DEFAULT gray play-button bitmap whenever a <video> has no
            // frame — a giant icon flashing on every seek restart. A 1×1 transparent
            // bitmap keeps the screen on the last frame / black instead.
            @Override public android.graphics.Bitmap getDefaultVideoPoster() {
                return android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888);
            }

            @Override public void onShowCustomView(View view, CustomViewCallback cb) {
                if (fullscreenVideo != null) { cb.onCustomViewHidden(); return; }
                fullscreenVideo = view;
                fullscreenVideoCallback = cb;
                web.setVisibility(View.GONE);
                root.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                // Phone HTML5 fullscreen video (trailers / web player) goes immersive like native
                // playback; hides the now-visible phone bars. No-op on TV (already immersive).
                setPhonePlaybackOrientation(true);
            }
            @Override public void onHideCustomView() {
                exitFullscreenVideo(false);
            }

            @Override public boolean onJsAlert(WebView v, String url, String msg, android.webkit.JsResult r) {
                new android.app.AlertDialog.Builder(MainActivity.this)
                        .setMessage(msg)
                        .setPositiveButton(android.R.string.ok, (d, w) -> r.confirm())
                        .setOnCancelListener(d -> r.cancel())
                        .show();
                return true;
            }

            @Override public boolean onJsConfirm(WebView v, String url, String msg, android.webkit.JsResult r) {
                new android.app.AlertDialog.Builder(MainActivity.this)
                        .setMessage(msg)
                        .setPositiveButton(android.R.string.ok, (d, w) -> r.confirm())
                        .setNegativeButton(android.R.string.cancel, (d, w) -> r.cancel())
                        .setOnCancelListener(d -> r.cancel())
                        .show();
                return true;
            }

            @Override public boolean onJsPrompt(WebView v, String url, String msg, String def, android.webkit.JsPromptResult r) {
                EditText input = new EditText(MainActivity.this);
                input.setText(def == null ? "" : def);
                input.setSingleLine(true);
                new android.app.AlertDialog.Builder(MainActivity.this)
                        .setMessage(msg)
                        .setView(input)
                        .setPositiveButton(android.R.string.ok, (d, w) -> r.confirm(input.getText().toString()))
                        .setNegativeButton(android.R.string.cancel, (d, w) -> r.cancel())
                        .setOnCancelListener(d -> r.cancel())
                        .show();
                return true;
            }
        });

        // The page reports whether a text field has real focus (see __tvInputState in the
        // web UI) — while it does, D-pad keys are handed back to native/IME handling.
        // startVoice() runs the platform speech recognizer (WebView has no speech backend);
        // the transcript goes back to the page through window.__tvVoice.
        web.addJavascriptInterface(new Object() {
            @android.webkit.JavascriptInterface
            public void inputFocus(boolean focused) {
                if (!trustedBridgeOrigin()) return;
                pageInputFocused = focused;
            }

            @android.webkit.JavascriptInterface
            public void appReady() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> {
                    pageTvReady = true;
                    scheduleTvFocusRecovery("appReady");
                    flushPendingTvKeys();
                });
            }

            @android.webkit.JavascriptInterface
            public void startVoice() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(MainActivity.this::startVoiceFlow);
            }

            @android.webkit.JavascriptInterface
            public void stopVoice() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> cancelVoiceFlow(false));
            }

            // "Change server" (Preferences → Profile & Pins): re-open the server-entry screen, pre-filled
            // with the current server, so the user can point the app at a different Triboon server without
            // reinstalling. connect() saves the new URL to prefs and loads it.
            @android.webkit.JavascriptInterface
            public void changeServer() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> {
                    if (web != null) web.setVisibility(View.GONE);
                    showSetup(null);
                });
            }

            @android.webkit.JavascriptInterface
            public int nativeChromeVersion() {
                if (!trustedBridgeOrigin()) return 0;
                return 4; // v4: native live EPG strip + Go-live; v3: in-app self-update; v2: Up Next card
            }

            // Cast Phase 2: the web UI relays the server's configured custom-receiver app-id here so
            // the native Cast sender (CastOptionsProvider) launches the right receiver. Persisted to
            // SharedPreferences; validated to 8 hex chars (empty clears it -> Default Media Receiver).
            // The Cast SDK reads the app-id once at process start, so a change takes effect on next
            // launch — until then the previous/default receiver is used, which is always safe.
            @android.webkit.JavascriptInterface
            public void setCastReceiverAppId(String id) {
                if (!trustedBridgeOrigin()) return;
                String v = (id == null) ? "" : id.trim().toUpperCase(Locale.ROOT);
                if (!v.matches("[0-9A-F]{8}")) v = ""; // empty = fall back to Default Media Receiver
                try {
                    SharedPreferences p = prefs();
                    if (!v.equals(p.getString("castReceiverAppId", ""))) {
                        p.edit().putString("castReceiverAppId", v).apply();
                    }
                } catch (Exception ignored) {}
            }

            @android.webkit.JavascriptInterface
            public void setLiveEpg(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> {
                    try { nativeEpgData = (json == null || json.isEmpty()) ? null : new org.json.JSONArray(json); }
                    catch (Exception e) { nativeEpgData = null; }
                    renderNativeEpgStrip();
                });
            }

            @android.webkit.JavascriptInterface
            public void upNext(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> showNativeUpNext(json));
            }

            @android.webkit.JavascriptInterface
            public void upNextHide() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> dismissNativeUpNext(false));
            }

            @android.webkit.JavascriptInterface
            public void updateSkipSegments(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> applyNativeSkipSegments(json));
            }

            @android.webkit.JavascriptInterface
            public void syncTvHome(String json) {
                if (!trustedBridgeOrigin()) return;
                TvHomeSync.syncAsync(getApplicationContext(), json);
            }

            @android.webkit.JavascriptInterface
            public void setLiveFav(boolean on) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> { nativeLiveFav = on; applyNativeFavIcon(); });
            }

            @android.webkit.JavascriptInterface
            public void playerToast(String message) {
                if (!trustedBridgeOrigin()) return;
                String clean = message == null ? "" : message.trim();
                if (clean.isEmpty()) return;
                runOnUiThread(() -> showNativePlayerToast(clean));
            }

            @android.webkit.JavascriptInterface
            public String nativePlaybackCaps() {
                if (!trustedBridgeOrigin()) return "{}";
                return buildNativePlaybackCaps();
            }

            @android.webkit.JavascriptInterface
            public String audioPassthroughMode() {
                if (!trustedBridgeOrigin()) return "auto";
                return nativeAudioPassthroughMode();
            }

            @android.webkit.JavascriptInterface
            public void setAudioPassthroughMode(String mode) {
                if (!trustedBridgeOrigin()) return;
                prefs().edit().putString(KEY_AUDIO_PASSTHROUGH, NativeAudioRescue.cleanPassthroughMode(mode)).apply();
                runOnUiThread(() -> onNativeAudioOutputChanged());
            }

            @android.webkit.JavascriptInterface
            public String appVersion() {
                if (!trustedBridgeOrigin()) return "{}";
                return "{\"versionName\":\"" + jsonEscape(BuildConfig.VERSION_NAME)
                        + "\",\"versionCode\":" + BuildConfig.VERSION_CODE
                        + ",\"tv\":" + (isTvDevice() ? "true" : "false")
                        + ",\"audiobookPlayback\":true"
                        + ",\"distribution\":\"" + (BuildConfig.AMAZON_DISTRIBUTION ? "amazon" : (BuildConfig.PLAY_DISTRIBUTION ? "play" : "direct")) + "\"}";
            }

            @android.webkit.JavascriptInterface
            public void openAppUpdate(String url) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> openExternalUrl(url));
            }

            // In-app self-update: download the signed APK and launch the system installer directly,
            // instead of bouncing to a browser/downloader. Falls back to openExternalUrl on failure.
            @android.webkit.JavascriptInterface
            public void installAppUpdate(String url) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> downloadAndInstallUpdate(url));
            }

            @android.webkit.JavascriptInterface
            public int personalIptvVersion() {
                if (!trustedBridgeOrigin()) return 0;
                return 1;
            }

            @android.webkit.JavascriptInterface
            public String personalIptvSources() {
                if (!trustedBridgeOrigin()) return "[]";
                return personalIptvSourcesRedacted();
            }

            @android.webkit.JavascriptInterface
            public String personalIptvSave(String json) {
                if (!trustedBridgeOrigin()) return "{\"ok\":false,\"error\":\"untrusted page\"}";
                return savePersonalIptvSource(json);
            }

            @android.webkit.JavascriptInterface
            public String personalIptvDelete(String id) {
                if (!trustedBridgeOrigin()) return "{\"ok\":false,\"error\":\"untrusted page\"}";
                return deletePersonalIptvSource(id);
            }

            @android.webkit.JavascriptInterface
            public void personalIptvLoad(String token) {
                if (!trustedBridgeOrigin()) return;
                loadPersonalIptvChannels(token);
            }

            @android.webkit.JavascriptInterface
            public void personalIptvGuide(String token, String json) {
                if (!trustedBridgeOrigin()) return;
                loadPersonalIptvGuide(token, json);
            }

            @android.webkit.JavascriptInterface
            public void playLive(String json) {
                if (!trustedBridgeOrigin()) return;
                // B15A-02 (A1-4): a device-local IPTV host name is looked up HERE, on the JavaBridge
                // thread, so the UI-thread start finds a fresh pin and never runs DNS itself
                // (that was "Live TV unavailable: NetworkOnMainThreadException" after 60s idle).
                Throwable precheck = warmNativePlaybackPins(json);
                if (precheck != null) {
                    runOnUiThread(() -> handleNativePlaybackStartFailure(precheck, "live", "Live TV", "",
                            "direct", "", "", 0L));
                    return;
                }
                runOnUiThread(() -> startNativeLive(json));
            }

            @android.webkit.JavascriptInterface
            public void previewLiveChannel(String title, String subline) {
                if (!trustedBridgeOrigin()) return;
                final String safeTitle = title == null ? "" : title.trim();
                final String safeSubline = subline == null ? "" : subline.trim();
                runOnUiThread(() -> {
                    if (!nativePlayerOpen() || !"live".equals(nativeMode)) return;
                    if (!safeTitle.isEmpty() && nativePlayerTitle != null) {
                        nativePlaybackTitle = safeTitle;
                        nativePlayerTitle.setText(safeTitle);
                        nativePlayerTitle.setVisibility(View.VISIBLE);
                    }
                    if (nativePlayerSubline != null) {
                        nativePlayerSubline.setText(safeSubline);
                        nativePlayerSubline.setVisibility(safeSubline.isEmpty() ? View.GONE : View.VISIBLE);
                    }
                    showNativeChrome(false);
                });
            }

            @android.webkit.JavascriptInterface
            public void showNativeToast(String message) {
                if (!trustedBridgeOrigin()) return;
                final String msg = message == null ? "" : message.trim();
                if (msg.isEmpty()) return;
                runOnUiThread(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show());
            }

            @android.webkit.JavascriptInterface
            public void showLiveBanner(String json) {
                if (!trustedBridgeOrigin() || json == null) return;
                final String raw = json;
                runOnUiThread(() -> showNativeLiveBannerFromJson(raw));
            }

            @android.webkit.JavascriptInterface
            public void showLiveDigits(String digits, String matchName) {
                if (!trustedBridgeOrigin()) return;
                final String d = digits == null ? "" : digits.trim();
                final String m = matchName == null ? "" : matchName.trim();
                runOnUiThread(() -> showNativeLiveDigitsOverlay(d, m));
            }

            @android.webkit.JavascriptInterface
            public void setAutoFrameRate(boolean enabled) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> {
                    nativeAutoFrameRate = enabled;
                    try {
                        getSharedPreferences("triboon_player", MODE_PRIVATE)
                                .edit().putBoolean("auto_frame_rate", enabled).apply();
                    } catch (Throwable ignored) {}
                    applyNativeAutoFrameRate();
                });
            }

            @android.webkit.JavascriptInterface
            public boolean getAutoFrameRate() {
                if (!trustedBridgeOrigin()) return true;
                try {
                    return getSharedPreferences("triboon_player", MODE_PRIVATE)
                            .getBoolean("auto_frame_rate", true);
                } catch (Throwable ignored) {
                    return nativeAutoFrameRate;
                }
            }

            @android.webkit.JavascriptInterface
            public void playVideo(String json) {
                if (!trustedBridgeOrigin()) return;
                warmNativePlaybackPins(json); // server URLs return before any lookup
                runOnUiThread(() -> startNativeVideo(json));
            }

            @android.webkit.JavascriptInterface
            public void toggleVideo() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> {
                    if (nativePlayer == null || !nativePlayerOpen()) return;
                    nativeTogglePlayPause();
                    updateNativeChrome();
                });
            }

            // Web OSD / nudgeSeek land here. Remux/transcode still remount via playVideo;
            // direct play seeks the live ExoPlayer clock so rewind actually moves.
            @android.webkit.JavascriptInterface
            public void seekTo(String seconds) {
                if (!trustedBridgeOrigin()) return;
                double s = 0;
                try { s = Double.parseDouble(seconds == null ? "0" : seconds.trim()); }
                catch (NumberFormatException ignored) { return; }
                long ms = Math.max(0L, Math.round(s * 1000.0));
                runOnUiThread(() -> nativeSeekToDisplayPosition(ms));
            }

            @android.webkit.JavascriptInterface
            public void showVideoLoading(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> showNativeVideoLoading(json));
            }

            // Review R5: the web refused the next episode the Next button or Up Next card asked for.
            @android.webkit.JavascriptInterface
            public void nativeNextRefused(String message, String token) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> onNativeNextRefused(message, token));
            }

            @android.webkit.JavascriptInterface
            public void closeVideo() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(MainActivity.this::closeNativePlaybackForWebSurface);
            }

            @android.webkit.JavascriptInterface
            public void updateSubtitleChoices(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> updateNativeSubtitleChoices(json));
            }

            @android.webkit.JavascriptInterface
            public void updateAudioChoices(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> updateNativeAudioChoices(json));
            }

            @android.webkit.JavascriptInterface
            public void updateActiveSubtitle(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> updateNativeActiveSubtitle(json));
            }

            @android.webkit.JavascriptInterface
            public void updateVideoDuration(String seconds) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> updateNativeVideoDuration(seconds));
            }

            @android.webkit.JavascriptInterface
            public void updateEpisodeChoices(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> updateNativeEpisodeChoices(json));
            }

            @android.webkit.JavascriptInterface
            public void updateTitleInfo(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> updateNativeTitleInfo(json));
            }

            @android.webkit.JavascriptInterface
            public void showTitleInfo(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> {
                    if (json != null && !json.isEmpty()) updateNativeTitleInfo(json);
                    showNativeTitleInfo();
                });
            }

            @android.webkit.JavascriptInterface
            public void hideTitleInfo() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(MainActivity.this::hideNativeTitleInfo);
            }

            @android.webkit.JavascriptInterface
            public void closeGuide() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(MainActivity.this::closeNativeGuideMode);
            }

            @android.webkit.JavascriptInterface
            public void openGuide() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(MainActivity.this::openNativeLiveGuide);
            }

            @android.webkit.JavascriptInterface
            public void setGuidePipRect(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> applyNativeGuidePipRect(json));
            }

            // Web music player pushes now-playing state (title/artist/artwork/duration/position +
            // playing). The shell keeps the WebView alive (onPause guard) AND mirrors it into the
            // foreground MusicService for background playback + lock-screen/notification controls.
            @android.webkit.JavascriptInterface
            public void musicSession(String json) {
                if (!trustedBridgeOrigin()) return;
                org.json.JSONObject j;
                try { j = new org.json.JSONObject(json); } catch (Throwable ignored) { return; }
                final boolean playing = j.optBoolean("playing", false);
                musicPlaying = playing;
                runOnUiThread(() -> updateMusicService(j, playing));
            }
            @android.webkit.JavascriptInterface
            public void musicStop() {
                if (!trustedBridgeOrigin()) return;
                musicPlaying = false;
                runOnUiThread(MainActivity.this::stopMusicService);
            }
            // Google Cast (sender): the web player's Cast button routes here when running in the app.
            // castRequest shows the route picker + loads the stream on the receiver; the web reflects
            // cast state via window.__tvCast(...). VOD only (the web gates Live TV out).
            @android.webkit.JavascriptInterface
            public void castRequest(String json) {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> handleCastRequest(json));
            }
            @android.webkit.JavascriptInterface
            public void castControl(String action) { // "play" | "pause" | "seek:<seconds>"
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(() -> handleCastControl(action));
            }
            @android.webkit.JavascriptInterface
            public void castStop() {
                if (!trustedBridgeOrigin()) return;
                runOnUiThread(MainActivity.this::handleCastStop);
            }
            // Is a Cast device discoverable right now? Cached flag updated on the UI thread by the
            // CastStateListener (this runs on the JS bridge thread, so it must not init CastContext).
            @android.webkit.JavascriptInterface
            public boolean castAvailable() {
                if (!trustedBridgeOrigin()) return false;
                CastSender cs = castSender;
                return cs != null && cs.hasDevices();
            }
            // Pre-cache the opening bytes of a prepared DIRECT-PLAY stream so press-play buffers
            // from disk. json: { url, budgetMb, size }. Best-effort — errors only log.
            @android.webkit.JavascriptInterface
            public void prefetchStream(String json) {
                if (!trustedBridgeOrigin()) return;
                handleNativePrefetch(json);
            }

            // Display → Size on this device. Medium keeps the current native About poster and
            // episode-strip thumbs; Small/Large scale around that.
            @android.webkit.JavascriptInterface
            public void coverSize(String size) {
                if (!trustedBridgeOrigin()) return;
                final String v = ("S".equals(size) || "L".equals(size)) ? size : "M";
                runOnUiThread(() -> applyNativeCoverSize(v));
            }
        }, "TriboonTV");

        addWebViewBehindOverlays();
        web.requestFocus(View.FOCUS_DOWN);
    }

    private void addWebViewBehindOverlays() {
        root.addView(web, 0, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void resetWebPageState() {
        pageReady = false;
        pageTvReady = false;
        currentWebUrl = "";
        pageInputFocused = false;
        pendingTvKeys.clear();
        // A reloaded/recovered WebView has thrown away the <audio> element, so the music session is
        // gone: clear the flag (else onPause would skip suspending the WebView, thinking music is
        // live) and tear down the now-orphaned foreground service + its stale notification. A real
        // resume re-arms both via the musicSession() JS bridge.
        if (musicPlaying) {
            musicPlaying = false;
            stopMusicService();
        }
    }

    private void clearPhoneInitialWebInputFocus() {
        if (web == null) return;
        web.postDelayed(() -> {
            if (web == null || isTvDevice()) return;
            web.evaluateJavascript("(function(){var a=document.activeElement;if(a&&/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)){a.blur();}document.body&&document.body.focus&&document.body.focus();})()", null);
            hidePhoneKeyboard(web);
        }, 350);
    }

    private org.json.JSONArray personalIptvStoredSources() {
        try {
            org.json.JSONArray arr = new org.json.JSONArray(readPersonalIptvJson());
            return arr;
        } catch (Exception ignored) {
            return new org.json.JSONArray();
        }
    }

    private void savePersonalIptvStoredSources(org.json.JSONArray arr) {
        writePersonalEncryptedPref(KEY_PERSONAL_IPTV, arr == null ? "[]" : arr.toString());
    }

    private String readPersonalIptvJson() {
        return readPersonalEncryptedPref(KEY_PERSONAL_IPTV, "[]");
    }

    private String readPersonalEncryptedPref(String key, String fallback) {
        android.content.SharedPreferences p = prefs();
        if (!p.contains(key)) return fallback;
        String stored = p.getString(key, fallback);
        if (stored == null || stored.isEmpty()) return fallback;
        if (!stored.startsWith(PERSONAL_IPTV_ENC_PREFIX)) {
            p.edit().remove(key).apply();
            Log.w(TAG, "Cleared legacy plaintext personal IPTV pref");
            return fallback;
        }
        try {
            String body = stored.substring(PERSONAL_IPTV_ENC_PREFIX.length());
            int sep = body.indexOf(':');
            if (sep <= 0) return fallback;
            byte[] iv = Base64.decode(body.substring(0, sep), Base64.NO_WRAP);
            byte[] cipherText = Base64.decode(body.substring(sep + 1), Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, personalIptvSecretKey(), new GCMParameterSpec(128, iv));
            return new String(cipher.doFinal(cipherText), StandardCharsets.UTF_8);
        } catch (Exception e) {
            Log.w(TAG, "Personal IPTV pref decrypt failed: " + e.getClass().getSimpleName());
            return fallback;
        }
    }

    private void writePersonalEncryptedPref(String key, String json) {
        prefs().edit().putString(key, encryptPersonalIptvJson(json == null ? "{}" : json)).apply();
    }

    private java.io.File personalCacheFile(String key) {
        java.io.File dir = new java.io.File(getFilesDir(), "personal_iptv_cache");
        if (!dir.exists()) dir.mkdirs();
        String safe = (key == null ? "cache" : key).replaceAll("[^A-Za-z0-9._-]", "_");
        return new java.io.File(dir, safe + ".enc");
    }

    private String decryptPersonalIptvBlob(String stored, String fallback) {
        if (stored == null || stored.isEmpty() || !stored.startsWith(PERSONAL_IPTV_ENC_PREFIX)) return fallback;
        try {
            String body = stored.substring(PERSONAL_IPTV_ENC_PREFIX.length());
            int sep = body.indexOf(':');
            if (sep <= 0) return fallback;
            byte[] iv = Base64.decode(body.substring(0, sep), Base64.NO_WRAP);
            byte[] cipherText = Base64.decode(body.substring(sep + 1), Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, personalIptvSecretKey(), new GCMParameterSpec(128, iv));
            return new String(cipher.doFinal(cipherText), StandardCharsets.UTF_8);
        } catch (Exception e) {
            Log.w(TAG, "Personal IPTV cache decrypt failed: " + e.getClass().getSimpleName());
            return fallback;
        }
    }

    private org.json.JSONObject readPersonalCacheObject(String key) {
        synchronized (personalIptvCacheLock) {
            try {
                java.io.File f = personalCacheFile(key);
                if (f.isFile()) {
                    try (java.io.FileInputStream in = new java.io.FileInputStream(f)) {
                        byte[] raw = readLimitedBytes(in, 64 * 1024 * 1024);
                        String dec = decryptPersonalIptvBlob(new String(raw, StandardCharsets.UTF_8), "{}");
                        return new org.json.JSONObject(dec);
                    }
                }
                // One-time transparent migration from legacy SharedPreferences blob → encrypted file,
                // then drop the huge SharedPreferences key so XML prefs stay tiny and fast.
                android.content.SharedPreferences p = prefs();
                if (p.contains(key)) {
                    String legacy = readPersonalEncryptedPref(key, "{}");
                    org.json.JSONObject obj = new org.json.JSONObject(legacy);
                    writePersonalCacheObject(key, obj);
                    p.edit().remove(key).apply();
                    return obj;
                }
                return new org.json.JSONObject();
            } catch (Exception ignored) {
                return new org.json.JSONObject();
            }
        }
    }

    private void writePersonalCacheObject(String key, org.json.JSONObject obj) {
        synchronized (personalIptvCacheLock) {
            try {
                String enc = encryptPersonalIptvJson(obj == null ? "{}" : obj.toString());
                java.io.File target = personalCacheFile(key);
                java.io.File tmp = new java.io.File(target.getParentFile(), target.getName() + ".tmp");
                try (java.io.FileOutputStream out = new java.io.FileOutputStream(tmp)) {
                    out.write(enc.getBytes(StandardCharsets.UTF_8));
                    out.getFD().sync();
                }
                if (!tmp.renameTo(target)) {
                    try (java.io.FileOutputStream out = new java.io.FileOutputStream(target)) {
                        out.write(enc.getBytes(StandardCharsets.UTF_8));
                    }
                    tmp.delete();
                }
                if (prefs().contains(key)) prefs().edit().remove(key).apply();
            } catch (Exception e) {
                Log.w(TAG, "Personal IPTV cache write skipped: " + e.getMessage());
            }
        }
    }

    private String encryptPersonalIptvJson(String json) {
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, personalIptvSecretKey());
            byte[] iv = cipher.getIV();
            byte[] cipherText = cipher.doFinal((json == null ? "[]" : json).getBytes(StandardCharsets.UTF_8));
            return PERSONAL_IPTV_ENC_PREFIX
                    + Base64.encodeToString(iv, Base64.NO_WRAP)
                    + ":"
                    + Base64.encodeToString(cipherText, Base64.NO_WRAP);
        } catch (Exception e) {
            Log.w(TAG, "Personal IPTV encrypt failed: " + e.getClass().getSimpleName());
            throw new IllegalStateException("secure personal IPTV storage is unavailable", e);
        }
    }

    private SecretKey personalIptvSecretKey() throws Exception {
        synchronized (personalIptvKeyLock) {
            KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
            ks.load(null);
            KeyStore.Entry entry = ks.getEntry(PERSONAL_IPTV_KEY_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
            }
            KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            kg.init(new KeyGenParameterSpec.Builder(PERSONAL_IPTV_KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setRandomizedEncryptionRequired(true)
                    .build());
            return kg.generateKey();
        }
    }

    private org.json.JSONArray personalIptvRedactedArray() {
        org.json.JSONArray stored = personalIptvStoredSources();
        org.json.JSONArray out = new org.json.JSONArray();
        for (int i = 0; i < stored.length(); i++) {
            org.json.JSONObject src = stored.optJSONObject(i);
            if (src == null) continue;
            org.json.JSONObject row = new org.json.JSONObject();
            try {
                String mode = src.optString("mode", "xtream");
                row.put("id", src.optString("id", ""));
                row.put("mode", mode);
                row.put("name", src.optString("name", "Personal IPTV"));
                row.put("host", "m3u".equals(mode) ? hostLabel(src.optString("url", "")) : hostLabel(src.optString("host", "")));
                row.put("hasUser", !src.optString("user", "").isEmpty());
                out.put(row);
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private String personalIptvSourcesRedacted() {
        return personalIptvRedactedArray().toString();
    }

    private String savePersonalIptvSource(String json) {
        try {
            org.json.JSONObject j = new org.json.JSONObject(json == null ? "{}" : json);
            String id = j.optString("id", "").trim();
            org.json.JSONArray stored = personalIptvStoredSources();
            org.json.JSONObject existing = null;
            if (!id.isEmpty()) {
                for (int i = 0; i < stored.length(); i++) {
                    org.json.JSONObject old = stored.optJSONObject(i);
                    if (old != null && id.equals(old.optString("id", ""))) {
                        existing = old;
                        break;
                    }
                }
            }
            String existingMode = existing == null ? "" : existing.optString("mode", "xtream");
            String mode = "m3u".equals(j.optString("mode", existingMode.isEmpty() ? "xtream" : existingMode)) ? "m3u" : "xtream";
            boolean sameMode = existing != null && mode.equals(existingMode);
            String name = cleanText(j.optString("name", ""));
            if (name.isEmpty() && existing != null) name = cleanText(existing.optString("name", ""));
            org.json.JSONObject src = new org.json.JSONObject();
            src.put("mode", mode);
            if ("m3u".equals(mode)) {
                String rawUrl = j.optString("url", j.optString("host", ""));
                String url = normalizeHttpUrl(rawUrl, false);
                if (url.isEmpty() && sameMode) url = existing.optString("url", "");
                if (url.isEmpty()) throw new IllegalArgumentException("M3U URL required");
                src.put("url", url);
                if (name.isEmpty()) name = hostLabel(url);
            } else {
                String host = normalizeHttpUrl(j.optString("host", ""), true);
                String user = j.optString("user", "").trim();
                String pass = j.optString("pass", "");
                if (host.isEmpty() && sameMode) host = existing.optString("host", "");
                if (user.isEmpty() && sameMode) user = existing.optString("user", "");
                if (pass.isEmpty() && sameMode) pass = existing.optString("pass", "");
                if (host.isEmpty() || user.isEmpty() || pass.isEmpty()) {
                    throw new IllegalArgumentException("Xtream host, username and password required");
                }
                src.put("host", host);
                src.put("user", user);
                src.put("pass", pass);
                if (name.isEmpty()) name = hostLabel(host);
            }
            String epg = normalizeHttpUrl(j.optString("epgUrl", ""), false);
            if (!epg.isEmpty()) src.put("epgUrl", epg);
            else if (existing != null && existing.has("epgUrl")) src.put("epgUrl", existing.optString("epgUrl", ""));
            src.put("name", name.isEmpty() ? "Personal IPTV" : name);
            if (id.isEmpty()) {
                id = "p" + shaHex(mode + "|" + src.optString("host", "") + "|" + src.optString("url", "")
                        + "|" + src.optString("user", "")).substring(0, 14);
            }
            src.put("id", id);

            org.json.JSONArray next = new org.json.JSONArray();
            boolean replaced = false;
            for (int i = 0; i < stored.length(); i++) {
                org.json.JSONObject old = stored.optJSONObject(i);
                if (old == null) continue;
                if (id.equals(old.optString("id", ""))) {
                    next.put(src);
                    replaced = true;
                } else {
                    next.put(old);
                }
            }
            if (!replaced) next.put(src);
            savePersonalIptvStoredSources(next);
            clearPersonalIptvSourceCache(id);
            return new org.json.JSONObject()
                    .put("ok", true)
                    .put("sources", personalIptvRedactedArray())
                    .toString();
        } catch (Exception e) {
            return bridgeError(e);
        }
    }

    private String deletePersonalIptvSource(String id) {
        try {
            String wanted = id == null ? "" : id.trim();
            org.json.JSONArray stored = personalIptvStoredSources();
            org.json.JSONArray next = new org.json.JSONArray();
            for (int i = 0; i < stored.length(); i++) {
                org.json.JSONObject src = stored.optJSONObject(i);
                if (src == null || wanted.equals(src.optString("id", ""))) continue;
                next.put(src);
            }
            savePersonalIptvStoredSources(next);
            clearPersonalIptvSourceCache(wanted);
            return new org.json.JSONObject()
                    .put("ok", true)
                    .put("sources", personalIptvRedactedArray())
                    .toString();
        } catch (Exception e) {
            return bridgeError(e);
        }
    }

    private String bridgeError(Exception e) {
        try {
            return new org.json.JSONObject()
                    .put("ok", false)
                    .put("error", e == null || e.getMessage() == null ? "failed" : e.getMessage())
                    .toString();
        } catch (Exception ignored) {
            return "{\"ok\":false,\"error\":\"failed\"}";
        }
    }

    private void loadPersonalIptvChannels(String token) {
        final String callbackToken = token == null ? "" : token;
        new Thread(() -> {
            String result;
            try {
                org.json.JSONArray sources = personalIptvStoredSources();
                org.json.JSONArray channels = new org.json.JSONArray();
                org.json.JSONArray errors = new org.json.JSONArray();
                int[] idx = new int[]{-900000};
                for (int i = 0; i < sources.length() && channels.length() < PERSONAL_IPTV_MAX_CHANNELS; i++) {
                    org.json.JSONObject src = sources.optJSONObject(i);
                    if (src == null) continue;
                    try {
                        if ("m3u".equals(src.optString("mode", ""))) loadPersonalM3uSource(src, channels, idx);
                        else loadPersonalXtreamSource(src, channels, idx);
                    } catch (Exception e) {
                        errors.put(new org.json.JSONObject()
                                .put("sourceName", src.optString("name", "Personal IPTV"))
                                .put("error", e == null || e.getMessage() == null ? "source failed" : e.getMessage()));
                    }
                }
                result = new org.json.JSONObject()
                        .put("configured", sources.length() > 0)
                        .put("epg", personalIptvHasGuideSource(sources))
                        .put("channels", channels)
                        .put("sourceErrors", errors)
                        .put("sources", personalIptvRedactedArray())
                        .toString();
            } catch (Exception e) {
                try {
                    result = new org.json.JSONObject()
                            .put("configured", personalIptvStoredSources().length() > 0)
                            .put("channels", new org.json.JSONArray())
                            .put("sourceErrors", new org.json.JSONArray()
                                    .put(new org.json.JSONObject().put("sourceName", "This device").put("error", e.getMessage())))
                            .toString();
                } catch (Exception ignored) {
                    result = "{\"configured\":false,\"channels\":[],\"sourceErrors\":[]}";
                }
            }
            final String callbackResult = result;
            runOnUiThread(() -> {
                if (web == null) return;
                web.evaluateJavascript("window.__tvPersonalIptvLoaded && window.__tvPersonalIptvLoaded("
                        + org.json.JSONObject.quote(callbackToken) + ","
                        + org.json.JSONObject.quote(callbackResult) + ")", null);
            });
        }, "TriboonPersonalIptv").start();
    }

    private boolean personalIptvHasGuideSource(org.json.JSONArray sources) {
        for (int i = 0; i < sources.length(); i++) {
            org.json.JSONObject src = sources.optJSONObject(i);
            if (src == null) continue;
            if ("xtream".equals(src.optString("mode", "xtream"))) return true;
            if (!src.optString("epgUrl", "").trim().isEmpty()) return true;
        }
        return false;
    }

    private String personalSourceKey(org.json.JSONObject src) {
        if (src == null) return "";
        try {
            return shaHex(src.optString("mode", "xtream") + "|"
                    + src.optString("host", "") + "|"
                    + src.optString("url", "") + "|"
                    + src.optString("user", "") + "|"
                    + src.optString("epgUrl", ""));
        } catch (Exception ignored) {
            return "";
        }
    }

    private org.json.JSONObject personalCacheEntry(String prefKey, org.json.JSONObject src) {
        try {
            String id = src.optString("id", "");
            org.json.JSONObject sources = readPersonalCacheObject(prefKey).optJSONObject("sources");
            return sources == null ? null : sources.optJSONObject(id);
        } catch (Exception ignored) {
            return null;
        }
    }

    private void writePersonalSourceCacheEntry(String prefKey, org.json.JSONObject src, org.json.JSONObject entry) {
        try {
            String id = src.optString("id", "");
            if (id.isEmpty()) return;
            org.json.JSONObject root = readPersonalCacheObject(prefKey);
            org.json.JSONObject sources = root.optJSONObject("sources");
            if (sources == null) sources = new org.json.JSONObject();
            sources.put(id, entry);
            root.put("sources", sources);
            writePersonalCacheObject(prefKey, root);
        } catch (Exception ignored) {
        }
    }

    private void clearPersonalIptvSourceCache(String sourceId) {
        if (sourceId == null || sourceId.trim().isEmpty()) return;
        clearPersonalIptvSourceCacheIn(KEY_PERSONAL_IPTV_CHANNEL_CACHE, sourceId);
        clearPersonalIptvSourceCacheIn(KEY_PERSONAL_IPTV_GUIDE_CACHE, sourceId);
        clearPersonalIptvSourceCacheIn(KEY_PERSONAL_IPTV_GUIDE_CACHE, sourceId + ":xmltv");
    }

    private void clearPersonalIptvSourceCacheIn(String prefKey, String sourceId) {
        try {
            org.json.JSONObject root = readPersonalCacheObject(prefKey);
            org.json.JSONObject sources = root.optJSONObject("sources");
            if (sources == null) return;
            sources.remove(sourceId);
            root.put("sources", sources);
            writePersonalCacheObject(prefKey, root);
        } catch (Exception ignored) {
        }
    }

    private org.json.JSONArray personalXtreamChannelCache(org.json.JSONObject src, boolean freshOnly) {
        org.json.JSONObject entry = personalCacheEntry(KEY_PERSONAL_IPTV_CHANNEL_CACHE, src);
        if (entry == null || !personalSourceKey(src).equals(entry.optString("key", ""))) return null;
        long at = entry.optLong("at", 0L);
        long maxAge = freshOnly ? PERSONAL_IPTV_CACHE_TTL_MS : PERSONAL_IPTV_STALE_TTL_MS;
        if (at <= 0L || System.currentTimeMillis() - at > maxAge) return null;
        org.json.JSONArray rows = entry.optJSONArray("channels");
        return rows == null || rows.length() == 0 ? null : rows;
    }

    private void putPersonalXtreamCachedChannels(org.json.JSONObject src, org.json.JSONArray rows) {
        try {
            writePersonalSourceCacheEntry(KEY_PERSONAL_IPTV_CHANNEL_CACHE, src, new org.json.JSONObject()
                    .put("key", personalSourceKey(src))
                    .put("at", System.currentTimeMillis())
                    .put("channels", rows == null ? new org.json.JSONArray() : rows));
        } catch (Exception ignored) {
        }
    }

    private void appendPersonalXtreamCachedChannels(org.json.JSONObject src, org.json.JSONArray cached,
                                                    org.json.JSONArray channels, int[] idx) throws Exception {
        for (int i = 0; i < cached.length() && channels.length() < PERSONAL_IPTV_MAX_CHANNELS; i++) {
            org.json.JSONObject row = cached.optJSONObject(i);
            if (row == null) continue;
            String streamId = row.optString("streamId", "");
            if (streamId.isEmpty()) continue;
            String base = normalizeHttpUrl(src.optString("host", ""), true);
            String user = src.optString("user", "");
            String pass = src.optString("pass", "");
            String ts = base + "/live/" + path(user) + "/" + path(pass) + "/" + path(streamId) + ".ts";
            String hls = base + "/live/" + path(user) + "/" + path(pass) + "/" + path(streamId) + ".m3u8";
            channels.put(personalChannel(src, idx[0]--, row.optString("name", "Live channel"),
                    row.optString("logo", ""), row.optString("group", "Other"),
                    ts, "video/mp2t", hls, "application/x-mpegURL",
                    streamId, row.optString("tvgId", "")));
        }
    }

    private org.json.JSONArray personalM3uChannelCache(org.json.JSONObject src, boolean freshOnly) {
        org.json.JSONObject entry = personalCacheEntry(KEY_PERSONAL_IPTV_CHANNEL_CACHE, src);
        if (entry == null || !personalSourceKey(src).equals(entry.optString("key", ""))) return null;
        long at = entry.optLong("at", 0L);
        long maxAge = freshOnly ? PERSONAL_IPTV_CACHE_TTL_MS : PERSONAL_IPTV_STALE_TTL_MS;
        if (at <= 0L || System.currentTimeMillis() - at > maxAge) return null;
        org.json.JSONArray rows = entry.optJSONArray("channels");
        return rows == null || rows.length() == 0 ? null : rows;
    }

    private void putPersonalM3uCachedChannels(org.json.JSONObject src, org.json.JSONArray rows) {
        try {
            writePersonalSourceCacheEntry(KEY_PERSONAL_IPTV_CHANNEL_CACHE, src, new org.json.JSONObject()
                    .put("key", personalSourceKey(src))
                    .put("at", System.currentTimeMillis())
                    .put("channels", rows == null ? new org.json.JSONArray() : rows));
        } catch (Exception ignored) {
        }
    }

    private void appendPersonalM3uCachedChannels(org.json.JSONObject src, org.json.JSONArray cached,
                                                 org.json.JSONArray channels, int[] idx) throws Exception {
        for (int i = 0; i < cached.length() && channels.length() < PERSONAL_IPTV_MAX_CHANNELS; i++) {
            org.json.JSONObject row = cached.optJSONObject(i);
            if (row == null) continue;
            String stream = row.optString("stream", "");
            if (stream.isEmpty()) continue;
            channels.put(personalChannel(src, idx[0]--, row.optString("name", "Live channel"),
                    row.optString("logo", ""), row.optString("group", "Other"),
                    stream, row.optString("mime", liveMime(stream)), "", "",
                    "", row.optString("tvgId", "")));
        }
    }

    private void loadPersonalXtreamSource(org.json.JSONObject src, org.json.JSONArray channels, int[] idx) throws Exception {
        org.json.JSONArray fresh = personalXtreamChannelCache(src, true);
        if (fresh != null) {
            appendPersonalXtreamCachedChannels(src, fresh, channels, idx);
            return;
        }
        org.json.JSONArray stale = personalXtreamChannelCache(src, false);
        String base = normalizeHttpUrl(src.optString("host", ""), true);
        String user = src.optString("user", "");
        String pass = src.optString("pass", "");
        if (base.isEmpty() || user.isEmpty() || pass.isEmpty()) throw new IOException("Xtream credentials missing");
        org.json.JSONArray streams;
        try {
            String streamsUrl = base + "/player_api.php?username=" + q(user) + "&password=" + q(pass) + "&action=get_live_streams";
            streams = new org.json.JSONArray(personalHttpGetText(streamsUrl, PERSONAL_IPTV_MAX_BYTES));
        } catch (Exception e) {
            if (stale != null) {
                appendPersonalXtreamCachedChannels(src, stale, channels, idx);
                return;
            }
            throw e;
        }
        org.json.JSONObject cats = new org.json.JSONObject();
        try {
            String catUrl = base + "/player_api.php?username=" + q(user) + "&password=" + q(pass) + "&action=get_live_categories";
            org.json.JSONArray catRows = new org.json.JSONArray(personalHttpGetText(catUrl, 2 * 1024 * 1024));
            for (int i = 0; i < catRows.length(); i++) {
                org.json.JSONObject c = catRows.optJSONObject(i);
                if (c != null) cats.put(String.valueOf(c.opt("category_id")), c.optString("category_name", ""));
            }
        } catch (Exception ignored) {
        }
        org.json.JSONArray cacheRows = new org.json.JSONArray();
        for (int i = 0; i < streams.length() && channels.length() < PERSONAL_IPTV_MAX_CHANNELS; i++) {
            org.json.JSONObject row = streams.optJSONObject(i);
            if (row == null) continue;
            String streamId = String.valueOf(row.opt("stream_id"));
            if (streamId == null || streamId.equals("null") || streamId.trim().isEmpty()) continue;
            String name = cleanText(row.optString("name", "Live channel"));
            String group = cleanText(cats.optString(String.valueOf(row.opt("category_id")), row.optString("category_name", "Other")));
            String logo = row.optString("stream_icon", "");
            String tvgId = row.optString("epg_channel_id", "");
            String ts = base + "/live/" + path(user) + "/" + path(pass) + "/" + path(streamId) + ".ts";
            String hls = base + "/live/" + path(user) + "/" + path(pass) + "/" + path(streamId) + ".m3u8";
            channels.put(personalChannel(src, idx[0]--, name, logo, group, ts, "video/mp2t", hls, "application/x-mpegURL", streamId, tvgId));
            cacheRows.put(new org.json.JSONObject()
                    .put("streamId", streamId)
                    .put("name", name)
                    .put("logo", logo)
                    .put("group", group)
                    .put("tvgId", tvgId));
        }
        putPersonalXtreamCachedChannels(src, cacheRows);
    }

    private void loadPersonalM3uSource(org.json.JSONObject src, org.json.JSONArray channels, int[] idx) throws Exception {
        org.json.JSONArray fresh = personalM3uChannelCache(src, true);
        if (fresh != null) {
            appendPersonalM3uCachedChannels(src, fresh, channels, idx);
            return;
        }
        org.json.JSONArray stale = personalM3uChannelCache(src, false);
        String url = normalizeHttpUrl(src.optString("url", ""), false);
        if (url.isEmpty()) throw new IOException("M3U URL missing");
        HttpURLConnection conn = openPersonalHttpFollowingRedirects(url);
        try {
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) throw new IOException("m3u playlist HTTP " + code);
            org.json.JSONArray cacheRows = new org.json.JSONArray();
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String ext = "";
                String line;
                long bytes = 0L;
                URL baseUrl = new URL(url);
                while ((line = reader.readLine()) != null && channels.length() < PERSONAL_IPTV_MAX_CHANNELS) {
                    bytes += line.length() + 1L;
                    if (bytes > 128L * 1024L * 1024L) break;
                    line = line.trim();
                    if (line.isEmpty()) continue;
                    if (line.startsWith("#EXTINF")) {
                        ext = line;
                        continue;
                    }
                    if (line.startsWith("#")) continue;
                    if (ext.isEmpty()) continue;
                    String stream = line;
                    if (!stream.startsWith("http://") && !stream.startsWith("https://")) {
                        stream = new URL(baseUrl, stream).toString();
                    }
                    String name = cleanText(m3uName(ext));
                    String logo = m3uAttr(ext, "tvg-logo");
                    String group = cleanText(m3uAttr(ext, "group-title"));
                    if (name.isEmpty()) name = "Live channel";
                    if (group.isEmpty()) group = "Other";
                    String tvgId = m3uAttr(ext, "tvg-id");
                    channels.put(personalChannel(src, idx[0]--, name, logo, group, stream, liveMime(stream), "", "", "", tvgId));
                    cacheRows.put(new org.json.JSONObject()
                            .put("stream", stream)
                            .put("mime", liveMime(stream))
                            .put("name", name)
                            .put("logo", logo)
                            .put("group", group)
                            .put("tvgId", tvgId));
                    ext = "";
                }
            }
            putPersonalM3uCachedChannels(src, cacheRows);
        } catch (Exception e) {
            if (stale != null) {
                appendPersonalM3uCachedChannels(src, stale, channels, idx);
                return;
            }
            throw e;
        } finally {
            conn.disconnect();
        }
    }

    private void loadPersonalIptvGuide(String token, String json) {
        final String callbackToken = token == null ? "" : token;
        new Thread(() -> {
            String result;
            try {
                result = personalIptvGuideResult(json).toString();
            } catch (Exception e) {
                try {
                    result = new org.json.JSONObject()
                            .put("epg", false)
                            .put("channels", new org.json.JSONArray())
                            .put("error", e == null || e.getMessage() == null ? "guide failed" : e.getMessage())
                            .toString();
                } catch (Exception ignored) {
                    result = "{\"epg\":false,\"channels\":[]}";
                }
            }
            final String callbackResult = result;
            runOnUiThread(() -> {
                if (web == null) return;
                web.evaluateJavascript("window.__tvPersonalIptvGuideLoaded && window.__tvPersonalIptvGuideLoaded("
                        + org.json.JSONObject.quote(callbackToken) + ","
                        + org.json.JSONObject.quote(callbackResult) + ")", null);
            });
        }, "TriboonPersonalIptvGuide").start();
    }

    private static final class ParsedXmltv {
        final java.util.HashMap<String, String> nameToId = new java.util.HashMap<>();
        final java.util.HashMap<String, org.json.JSONArray> programmesById = new java.util.HashMap<>();
    }

    private static final class PersonalGuideBatch {
        final org.json.JSONObject cacheRoot;
        final java.util.HashSet<String> wantedIds;
        final java.util.HashSet<String> wantedNames;
        final java.util.HashMap<String, ParsedXmltv> parsedXmltv = new java.util.HashMap<>();
        boolean cacheDirty = false;
        PersonalGuideBatch(org.json.JSONObject cacheRoot,
                           java.util.HashSet<String> wantedIds,
                           java.util.HashSet<String> wantedNames) {
            this.cacheRoot = cacheRoot;
            this.wantedIds = wantedIds;
            this.wantedNames = wantedNames;
        }
    }

    private final ThreadLocal<PersonalGuideBatch> activePersonalGuideBatch = new ThreadLocal<>();

    private org.json.JSONObject personalGuideCacheEntry(org.json.JSONObject src) {
        PersonalGuideBatch batch = activePersonalGuideBatch.get();
        if (batch == null) return personalCacheEntry(KEY_PERSONAL_IPTV_GUIDE_CACHE, src);
        try {
            String id = src.optString("id", "");
            org.json.JSONObject sources = batch.cacheRoot.optJSONObject("sources");
            return sources == null ? null : sources.optJSONObject(id);
        } catch (Exception ignored) {
            return null;
        }
    }

    private void putPersonalGuideCacheEntry(org.json.JSONObject src, org.json.JSONObject entry) {
        PersonalGuideBatch batch = activePersonalGuideBatch.get();
        if (batch == null) {
            writePersonalSourceCacheEntry(KEY_PERSONAL_IPTV_GUIDE_CACHE, src, entry);
            return;
        }
        try {
            String id = src.optString("id", "");
            if (id.isEmpty()) return;
            org.json.JSONObject sources = batch.cacheRoot.optJSONObject("sources");
            if (sources == null) {
                sources = new org.json.JSONObject();
                batch.cacheRoot.put("sources", sources);
            }
            sources.put(id, entry);
            batch.cacheDirty = true;
        } catch (Exception ignored) {
        }
    }

    private org.json.JSONObject personalIptvGuideResult(String json) throws Exception {
        org.json.JSONArray requested = new org.json.JSONObject(json == null ? "{}" : json).optJSONArray("channels");
        org.json.JSONArray out = new org.json.JSONArray();
        if (requested == null || requested.length() == 0) {
            return new org.json.JSONObject().put("epg", false).put("channels", out);
        }
        java.util.HashMap<String, org.json.JSONObject> sourcesById = new java.util.HashMap<>();
        org.json.JSONArray storedSources = personalIptvStoredSources();
        for (int i = 0; i < storedSources.length(); i++) {
            org.json.JSONObject s = storedSources.optJSONObject(i);
            if (s != null && !s.optString("id", "").isEmpty()) {
                sourcesById.put(s.optString("id", ""), s);
            }
        }
        java.util.HashSet<String> wantedIds = new java.util.HashSet<>();
        java.util.HashSet<String> wantedNames = new java.util.HashSet<>();
        for (int i = 0; i < requested.length() && i < PERSONAL_IPTV_GUIDE_MAX_CHANNELS; i++) {
            org.json.JSONObject ch = requested.optJSONObject(i);
            if (ch == null) continue;
            String tid = ch.optString("tvgId", "").trim();
            if (!tid.isEmpty()) wantedIds.add(tid);
            String nm = normGuideName(ch.optString("name", ""));
            if (!nm.isEmpty()) wantedNames.add(nm);
        }
        PersonalGuideBatch batch = new PersonalGuideBatch(
                readPersonalCacheObject(KEY_PERSONAL_IPTV_GUIDE_CACHE), wantedIds, wantedNames);
        activePersonalGuideBatch.set(batch);
        java.util.HashMap<String, String> xmltvBatchCache = new java.util.HashMap<>();
        try {
            for (int i = 0; i < requested.length() && i < PERSONAL_IPTV_GUIDE_MAX_CHANNELS; i++) {
                org.json.JSONObject ch = requested.optJSONObject(i);
                if (ch == null) continue;
                org.json.JSONObject src = sourcesById.get(ch.optString("sourceId", ""));
                org.json.JSONArray programmes = new org.json.JSONArray();
                if (src != null) {
                    if ("xtream".equals(src.optString("mode", "xtream")) && !ch.optString("xtreamId", "").isEmpty()) {
                        programmes = personalXtreamGuide(src, ch.optString("xtreamId", ""), ch);
                    }
                    if (programmes.length() == 0 && !src.optString("epgUrl", "").isEmpty()) {
                        programmes = personalXmltvGuide(src, ch, xmltvBatchCache);
                    }
                }
                if (programmes.length() == 0) programmes.put(personalFallbackProgramme(ch));
                out.put(new org.json.JSONObject()
                        .put("idx", ch.optInt("idx", -1))
                        .put("programmes", programmes));
            }
        } finally {
            activePersonalGuideBatch.remove();
            if (batch.cacheDirty) {
                writePersonalCacheObject(KEY_PERSONAL_IPTV_GUIDE_CACHE, batch.cacheRoot);
            }
        }
        return new org.json.JSONObject().put("epg", true).put("channels", out);
    }

    private org.json.JSONObject personalSourceById(String id) {
        org.json.JSONArray sources = personalIptvStoredSources();
        String wanted = id == null ? "" : id;
        for (int i = 0; i < sources.length(); i++) {
            org.json.JSONObject src = sources.optJSONObject(i);
            if (src != null && wanted.equals(src.optString("id", ""))) return src;
        }
        return null;
    }

    private org.json.JSONArray personalXtreamGuide(org.json.JSONObject src, String streamId, org.json.JSONObject ch) {
        org.json.JSONObject sourceEntry = personalGuideCacheEntry(src);
        String key = personalSourceKey(src);
        org.json.JSONObject streams = null;
        org.json.JSONObject hit = null;
        if (sourceEntry != null && key.equals(sourceEntry.optString("key", ""))) {
            streams = sourceEntry.optJSONObject("streams");
            hit = streams == null ? null : streams.optJSONObject(streamId);
            if (hit != null && System.currentTimeMillis() - hit.optLong("at", 0L) < PERSONAL_IPTV_CACHE_TTL_MS) {
                org.json.JSONArray list = hit.optJSONArray("list");
                if (list != null && list.length() > 0) return list;
            }
        }
        org.json.JSONArray stale = hit != null && System.currentTimeMillis() - hit.optLong("at", 0L) < PERSONAL_IPTV_STALE_TTL_MS
                ? hit.optJSONArray("list")
                : null;
        try {
            org.json.JSONArray list = fetchPersonalXtreamGuide(src, streamId);
            if (list.length() == 0) list.put(personalFallbackProgramme(ch));
            if (streams == null) streams = new org.json.JSONObject();
            streams.put(streamId, new org.json.JSONObject()
                    .put("at", System.currentTimeMillis())
                    .put("list", list));
            putPersonalGuideCacheEntry(src, new org.json.JSONObject()
                    .put("key", key)
                    .put("at", System.currentTimeMillis())
                    .put("streams", streams));
            return list;
        } catch (Exception e) {
            if (stale != null && stale.length() > 0) return stale;
            org.json.JSONArray fallback = new org.json.JSONArray();
            try { fallback.put(personalFallbackProgramme(ch)); } catch (Exception ignored) {}
            return fallback;
        }
    }

    private org.json.JSONArray fetchPersonalXtreamGuide(org.json.JSONObject src, String streamId) throws Exception {
        org.json.JSONArray list = fetchPersonalXtreamGuideAction(src, streamId, "get_short_epg");
        if (list.length() > 0) return list;
        try {
            return fetchPersonalXtreamGuideAction(src, streamId, "get_simple_data_table");
        } catch (Exception ignored) {
            return list;
        }
    }

    private org.json.JSONArray fetchPersonalXtreamGuideAction(org.json.JSONObject src, String streamId, String action) throws Exception {
        String base = normalizeHttpUrl(src.optString("host", ""), true);
        String user = src.optString("user", "");
        String pass = src.optString("pass", "");
        String url = base + "/player_api.php?username=" + q(user) + "&password=" + q(pass)
                + "&action=" + q(action) + "&stream_id=" + q(streamId) + "&limit=24";
        String text = personalHttpGetText(url, 2 * 1024 * 1024);
        Object parsed = new org.json.JSONTokener(text.isEmpty() ? "[]" : text).nextValue();
        org.json.JSONArray raw;
        if (parsed instanceof org.json.JSONArray) raw = (org.json.JSONArray) parsed;
        else if (parsed instanceof org.json.JSONObject) {
            org.json.JSONObject obj = (org.json.JSONObject) parsed;
            raw = obj.optJSONArray("epg_listings");
            if (raw == null) raw = obj.optJSONArray("epg");
            if (raw == null) raw = obj.optJSONArray("listings");
            if (raw == null) raw = obj.optJSONArray("programmes");
            if (raw == null) raw = obj.optJSONArray("programs");
            if (raw == null) raw = new org.json.JSONArray();
        } else raw = new org.json.JSONArray();
        org.json.JSONArray out = new org.json.JSONArray();
        for (int i = 0; i < raw.length() && out.length() < 24; i++) {
            org.json.JSONObject programme = personalXtreamProgramme(raw.optJSONObject(i));
            if (programme != null) out.put(programme);
        }
        return sortProgrammes(out);
    }

    private org.json.JSONObject personalXtreamProgramme(org.json.JSONObject e) {
        if (e == null) return null;
        String title = maybeBase64(e.optString("title", e.optString("name", "")));
        long start = parsePersonalGuideTime(firstJsonValue(e, "start_timestamp", "start", "start_time"));
        long stop = parsePersonalGuideTime(firstJsonValue(e, "stop_timestamp", "end_timestamp", "stop", "end", "end_time"));
        if (title.trim().isEmpty() || start <= 0L || stop <= start) return null;
        try {
            return new org.json.JSONObject().put("title", title.trim()).put("start", start).put("stop", stop);
        } catch (Exception ignored) {
            return null;
        }
    }

    private Object firstJsonValue(org.json.JSONObject obj, String... keys) {
        for (String key : keys) if (obj.has(key)) return obj.opt(key);
        return null;
    }

    private String maybeBase64(String raw) {
        String compact = raw == null ? "" : raw.trim().replaceAll("\\s+", "");
        if (compact.isEmpty() || compact.length() % 4 == 1 || !compact.matches("^[A-Za-z0-9+/]+={0,2}$")) {
            return raw == null ? "" : raw;
        }
        try {
            String decoded = new String(Base64.decode(compact, Base64.DEFAULT), StandardCharsets.UTF_8)
                    .replace("\u0000", "").trim();
            if (decoded.isEmpty() || decoded.indexOf('\uFFFD') >= 0 || !decoded.matches("(?s).*[A-Za-z0-9].*")) {
                return raw;
            }
            int printable = 0;
            for (int i = 0; i < decoded.length(); i++) {
                char c = decoded.charAt(i);
                if (c >= 0x20 && c <= 0x7e) printable++;
            }
            return printable >= Math.max(1, decoded.length() * 85 / 100) ? decoded : raw;
        } catch (Exception ignored) {
            return raw == null ? "" : raw;
        }
    }

    private long parsePersonalGuideTime(Object v) {
        if (v == null || org.json.JSONObject.NULL.equals(v)) return 0L;
        String s = String.valueOf(v).trim();
        if (s.isEmpty()) return 0L;
        if (s.matches("^\\d+$")) {
            try {
                long n = Long.parseLong(s);
                return n > 100000000000L ? n : n * 1000L;
            } catch (Exception ignored) {
                return 0L;
            }
        }
        String[] patterns = new String[]{"yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd HH:mm", "yyyy-MM-dd'T'HH:mm"};
        for (String pattern : patterns) {
            try {
                SimpleDateFormat fmt = new SimpleDateFormat(pattern, Locale.US);
                Date d = fmt.parse(s.replace("Z", ""));
                if (d != null) return d.getTime();
            } catch (Exception ignored) {
            }
        }
        return 0L;
    }

    private org.json.JSONArray personalXmltvGuide(org.json.JSONObject src, org.json.JSONObject ch,
                                                  java.util.HashMap<String, String> xmltvBatchCache) {
        org.json.JSONObject cacheSrc = personalCacheSource(src, "xmltv");
        String guideKey = ch.optString("tvgId", "");
        if (guideKey.isEmpty()) guideKey = "name:" + normGuideName(ch.optString("name", ""));
        if (guideKey.isEmpty()) return new org.json.JSONArray();
        org.json.JSONObject sourceEntry = personalGuideCacheEntry(cacheSrc);
        String sourceKey = personalSourceKey(src) + "|xmltv";
        org.json.JSONObject streams = null;
        org.json.JSONObject hit = null;
        if (sourceEntry != null && sourceKey.equals(sourceEntry.optString("key", ""))) {
            streams = sourceEntry.optJSONObject("streams");
            hit = streams == null ? null : streams.optJSONObject(guideKey);
            if (hit != null && System.currentTimeMillis() - hit.optLong("at", 0L) < PERSONAL_IPTV_CACHE_TTL_MS) {
                org.json.JSONArray list = hit.optJSONArray("list");
                if (list != null && list.length() > 0) return list;
            }
        }
        org.json.JSONArray stale = hit != null && System.currentTimeMillis() - hit.optLong("at", 0L) < PERSONAL_IPTV_STALE_TTL_MS
                ? hit.optJSONArray("list")
                : null;
        try {
            org.json.JSONArray list = fetchPersonalXmltvGuide(src, ch, xmltvBatchCache);
            if (list.length() == 0) return stale == null ? new org.json.JSONArray() : stale;
            if (streams == null) streams = new org.json.JSONObject();
            streams.put(guideKey, new org.json.JSONObject()
                    .put("at", System.currentTimeMillis())
                    .put("list", list));
            putPersonalGuideCacheEntry(cacheSrc, new org.json.JSONObject()
                    .put("key", sourceKey)
                    .put("at", System.currentTimeMillis())
                    .put("streams", streams));
            return list;
        } catch (Exception ignored) {
            return stale == null ? new org.json.JSONArray() : stale;
        }
    }

    private org.json.JSONObject personalCacheSource(org.json.JSONObject src, String suffix) {
        try {
            org.json.JSONObject copy = new org.json.JSONObject(src == null ? "{}" : src.toString());
            copy.put("id", copy.optString("id", "personal") + ":" + suffix);
            return copy;
        } catch (Exception ignored) {
            return src;
        }
    }

    private static final class BoundedInputStream extends java.io.FilterInputStream {
        private final long maxBytes;
        private long count = 0L;
        BoundedInputStream(InputStream in, long maxBytes) {
            super(in);
            this.maxBytes = maxBytes;
        }
        @Override public int read() throws IOException {
            int b = super.read();
            if (b >= 0 && ++count > maxBytes) throw new IOException("provider response too large");
            return b;
        }
        @Override public int read(byte[] b, int off, int len) throws IOException {
            int n = super.read(b, off, len);
            if (n > 0) {
                count += n;
                if (count > maxBytes) throw new IOException("provider response too large");
            }
            return n;
        }
    }

    private ParsedXmltv streamParsePersonalXmltv(String epgUrl, int maxBytes,
                                                 java.util.Set<String> wantedIds,
                                                 java.util.Set<String> wantedNames) throws Exception {
        ParsedXmltv parsed = new ParsedXmltv();
        java.util.HashSet<String> activeIds = new java.util.HashSet<>();
        if (wantedIds != null) activeIds.addAll(wantedIds);
        long from = System.currentTimeMillis() - 90L * 60000L;
        long to = System.currentTimeMillis() + 4L * 3600000L;
        HttpURLConnection conn = openPersonalHttpFollowingRedirects(epgUrl);
        try {
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
            InputStream raw = new java.io.BufferedInputStream(new BoundedInputStream(conn.getInputStream(), maxBytes), 16384);
            raw.mark(4);
            int b0 = raw.read();
            int b1 = raw.read();
            raw.reset();
            boolean isGzip = (b0 == 0x1f && b1 == 0x8b)
                    || "gzip".equalsIgnoreCase(conn.getContentEncoding());
            InputStream stream = isGzip
                    ? new BoundedInputStream(new java.util.zip.GZIPInputStream(raw, 16384), maxBytes)
                    : raw;
            try {
                org.xmlpull.v1.XmlPullParser parser = android.util.Xml.newPullParser();
                parser.setFeature(org.xmlpull.v1.XmlPullParser.FEATURE_PROCESS_NAMESPACES, false);
                parser.setInput(stream, "UTF-8");
                int event = parser.getEventType();
                String currentChannelId = null;
                String currentProgChannel = null;
                long currentProgStart = 0L;
                long currentProgStop = 0L;
                boolean currentProgMatched = false;
                while (event != org.xmlpull.v1.XmlPullParser.END_DOCUMENT) {
                    if (event == org.xmlpull.v1.XmlPullParser.START_TAG) {
                        String tag = parser.getName();
                        if ("channel".equals(tag)) {
                            currentChannelId = parser.getAttributeValue(null, "id");
                        } else if ("display-name".equals(tag) && currentChannelId != null && !currentChannelId.isEmpty()) {
                            String dn = normGuideName(parser.nextText());
                            if (!dn.isEmpty() && (wantedNames == null || wantedNames.isEmpty() || wantedNames.contains(dn))) {
                                if (!parsed.nameToId.containsKey(dn)) parsed.nameToId.put(dn, currentChannelId);
                                activeIds.add(currentChannelId);
                            }
                        } else if ("programme".equals(tag)) {
                            currentProgChannel = parser.getAttributeValue(null, "channel");
                            currentProgMatched = false;
                            if (currentProgChannel != null && (activeIds.isEmpty() || activeIds.contains(currentProgChannel))) {
                                org.json.JSONArray existing = parsed.programmesById.get(currentProgChannel);
                                if (existing == null || existing.length() < 24) {
                                    currentProgStart = parseXmltvDate(parser.getAttributeValue(null, "start"));
                                    currentProgStop = parseXmltvDate(parser.getAttributeValue(null, "stop"));
                                    if (currentProgStart > 0L && currentProgStop > currentProgStart
                                            && currentProgStop >= from && currentProgStart <= to) {
                                        currentProgMatched = true;
                                    }
                                }
                            }
                        } else if ("title".equals(tag) && currentProgMatched) {
                            String title = parser.nextText();
                            if (title != null) title = title.trim();
                            if (title != null && !title.isEmpty()) {
                                org.json.JSONArray list = parsed.programmesById.get(currentProgChannel);
                                if (list == null) {
                                    list = new org.json.JSONArray();
                                    parsed.programmesById.put(currentProgChannel, list);
                                }
                                if (list.length() < 24) {
                                    list.put(new org.json.JSONObject()
                                            .put("title", title)
                                            .put("start", currentProgStart)
                                            .put("stop", currentProgStop));
                                }
                                currentProgMatched = false;
                            }
                        }
                    } else if (event == org.xmlpull.v1.XmlPullParser.END_TAG) {
                        String tag = parser.getName();
                        if ("channel".equals(tag)) currentChannelId = null;
                        else if ("programme".equals(tag)) {
                            currentProgChannel = null;
                            currentProgMatched = false;
                        }
                    }
                    event = parser.next();
                }
            } finally {
                try { stream.close(); } catch (Exception ignored) {}
            }
        } finally {
            conn.disconnect();
        }
        return parsed;
    }

    private org.json.JSONArray fetchPersonalXmltvGuide(org.json.JSONObject src, org.json.JSONObject ch,
                                                       java.util.HashMap<String, String> xmltvBatchCache) throws Exception {
        String epgUrl = src.optString("epgUrl", "");
        if (epgUrl.isEmpty()) return new org.json.JSONArray();
        PersonalGuideBatch batch = activePersonalGuideBatch.get();
        String xml = xmltvBatchCache == null ? null : xmltvBatchCache.get(epgUrl);
        ParsedXmltv parsed = batch == null ? null : batch.parsedXmltv.get(epgUrl);
        if (xml == null || parsed == null) {
            int maxGuideBytes = nativeConservativePlaybackDevice() ? 32 * 1024 * 1024 : 96 * 1024 * 1024;
            java.util.Set<String> wantIds;
            java.util.Set<String> wantNames;
            if (batch != null) {
                wantIds = batch.wantedIds;
                wantNames = batch.wantedNames;
            } else {
                wantIds = new java.util.HashSet<>();
                wantNames = new java.util.HashSet<>();
                String tid = ch.optString("tvgId", "").trim();
                if (!tid.isEmpty()) wantIds.add(tid);
                String nm = normGuideName(ch.optString("name", ""));
                if (!nm.isEmpty()) wantNames.add(nm);
            }
            parsed = streamParsePersonalXmltv(epgUrl, maxGuideBytes, wantIds, wantNames);
            if (batch != null) batch.parsedXmltv.put(epgUrl, parsed);
            xml = "streamed";
            if (xmltvBatchCache != null) xmltvBatchCache.put(epgUrl, xml);
        }
        String wantedId = ch.optString("tvgId", "").trim();
        String wantedName = normGuideName(ch.optString("name", ""));
        if (wantedId.isEmpty() && !wantedName.isEmpty()) {
            String mapped = parsed.nameToId.get(wantedName);
            if (mapped != null) wantedId = mapped;
        }
        if (wantedId.isEmpty()) return new org.json.JSONArray();
        org.json.JSONArray list = parsed.programmesById.get(wantedId);
        return list == null ? new org.json.JSONArray() : sortProgrammes(list);
    }

    private long parseXmltvDate(String s) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("^(\\d{4})(\\d{2})(\\d{2})(\\d{2})(\\d{2})(\\d{2})(?:\\s*([+-]\\d{4}))?").matcher(s == null ? "" : s);
        if (!m.find()) return 0L;
        long utc = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("UTC")).getTimeInMillis();
        try {
            java.util.Calendar cal = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("UTC"));
            cal.set(java.util.Calendar.YEAR, Integer.parseInt(m.group(1)));
            cal.set(java.util.Calendar.MONTH, Integer.parseInt(m.group(2)) - 1);
            cal.set(java.util.Calendar.DAY_OF_MONTH, Integer.parseInt(m.group(3)));
            cal.set(java.util.Calendar.HOUR_OF_DAY, Integer.parseInt(m.group(4)));
            cal.set(java.util.Calendar.MINUTE, Integer.parseInt(m.group(5)));
            cal.set(java.util.Calendar.SECOND, Integer.parseInt(m.group(6)));
            cal.set(java.util.Calendar.MILLISECOND, 0);
            utc = cal.getTimeInMillis();
            if (m.group(7) != null) {
                String off = m.group(7);
                int sign = off.charAt(0) == '-' ? -1 : 1;
                int hours = Integer.parseInt(off.substring(1, 3));
                int mins = Integer.parseInt(off.substring(3, 5));
                utc -= sign * (hours * 60L + mins) * 60000L;
            }
        } catch (Exception ignored) {
            return 0L;
        }
        return utc;
    }

    private org.json.JSONObject personalFallbackProgramme(org.json.JSONObject ch) throws Exception {
        long now = System.currentTimeMillis();
        long from = now - (now % 1800000L) - 1800000L;
        long to = now + 2L * 3600000L;
        String title = cleanText(ch.optString("name", "Live channel"))
                .replaceAll("^\\w{2,3}\\s*[:|-]\\s*", "")
                .replaceAll("\\[[^\\]]*\\]", "")
                .trim();
        if (title.isEmpty()) title = "Live channel";
        return new org.json.JSONObject().put("title", title).put("start", from).put("stop", to).put("synthetic", true);
    }

    private org.json.JSONArray sortProgrammes(org.json.JSONArray input) throws Exception {
        java.util.ArrayList<org.json.JSONObject> rows = new java.util.ArrayList<>();
        for (int i = 0; i < input.length(); i++) {
            org.json.JSONObject row = input.optJSONObject(i);
            if (row != null) rows.add(row);
        }
        // List.sort was added in API 24; Collections.sort keeps the API 23 client safe.
        Collections.sort(rows, (a, b) -> Long.compare(a.optLong("start", 0L), b.optLong("start", 0L)));
        org.json.JSONArray out = new org.json.JSONArray();
        for (org.json.JSONObject row : rows) out.put(row);
        return out;
    }

    private String normGuideName(String s) {
        return cleanText(s).toLowerCase(Locale.US)
                .replaceAll("^[a-z]{2,3}\\s*[:|-]\\s*", "")
                .replaceAll("\\[[^\\]]*\\]|\\([^)]*\\)", " ")
                .replaceAll("\\b(uhd|fhd|hd|sd|4k|8k|1080p?|720p?|h26[45]|hevc|raw|vip|plus|backup)\\b", " ")
                .replaceAll("[^a-z0-9]", "");
    }

    private String xmlText(String s) {
        return (s == null ? "" : s)
                .replace("<![CDATA[", "")
                .replace("]]>", "")
                .replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&apos;", "'");
    }

    private org.json.JSONObject personalChannel(org.json.JSONObject src, int idx, String name, String logo,
                                                String group, String url, String mime,
                                                String fallbackUrl, String fallbackMime,
                                                String xtreamId, String tvgId) throws Exception {
        String safeUrl = validatedPersonalIptvUrl(url);
        String safeFallbackUrl = fallbackUrl == null || fallbackUrl.trim().isEmpty()
                ? ""
                : validatedPersonalIptvUrl(fallbackUrl);
        String sourceId = src.optString("id", "personal");
        return new org.json.JSONObject()
                .put("id", "device:" + sourceId + ":" + shaHex(safeUrl).substring(0, 14))
                .put("idx", idx)
                .put("personal", true)
                .put("sourceId", sourceId)
                .put("sourceName", src.optString("name", "This device"))
                .put("xtreamId", xtreamId == null ? "" : xtreamId)
                .put("tvgId", tvgId == null ? "" : tvgId)
                .put("name", name == null || name.trim().isEmpty() ? "Live channel" : name.trim())
                .put("logo", logo == null ? "" : logo.trim())
                .put("group", group == null || group.trim().isEmpty() ? "Other" : group.trim())
                .put("streamUrl", safeUrl)
                .put("nativeUrl", safeUrl)
                .put("nativeMime", mime == null ? "" : mime)
                .put("nativeFallbackUrl", safeFallbackUrl)
                .put("nativeFallbackMime", fallbackMime == null ? "" : fallbackMime);
    }

    private HttpURLConnection openPersonalHttp(String url) throws IOException {
        ValidatedNativeUrl safe = validateAndPinPersonalIptvUrl(url);
        HttpURLConnection conn = (HttpURLConnection) new URL(safe.connectUrl).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(PERSONAL_IPTV_CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(PERSONAL_IPTV_READ_TIMEOUT_MS);
        conn.setRequestProperty("User-Agent", "TriboonTV/" + BuildConfig.VERSION_NAME);
        conn.setRequestProperty("Accept", "*/*");
        conn.setRequestProperty("Connection", "close");
        if (hostHeaderSafe(safe.hostHeader)) conn.setRequestProperty("Host", safe.hostHeader);
        return conn;
    }

    private HttpURLConnection openPersonalHttpFollowingRedirects(String url) throws IOException {
        String current = validatedPersonalIptvUrl(url);
        for (int hop = 0; hop < 5; hop++) {
            HttpURLConnection conn = openPersonalHttp(current);
            int code = conn.getResponseCode();
            if (code < 300 || code >= 400) return conn;
            String location = conn.getHeaderField("Location");
            conn.disconnect();
            if (location == null || location.trim().isEmpty()) throw new IOException("redirect without location");
            current = validatedPersonalIptvUrl(new URL(new URL(current), location).toString());
        }
        throw new IOException("too many redirects");
    }

    private String personalHttpGetText(String url, int maxBytes) throws Exception {
        HttpURLConnection conn = openPersonalHttpFollowingRedirects(url);
        try {
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
            InputStream in = conn.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            int total = 0;
            while ((n = in.read(buf)) >= 0) {
                total += n;
                if (total > maxBytes) throw new IOException("provider response too large");
                out.write(buf, 0, n);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            conn.disconnect();
        }
    }

    private String normalizeHttpUrl(String input, boolean stripPath) {
        String s = input == null ? "" : input.trim();
        if (s.isEmpty()) return "";
        if (!s.startsWith("http://") && !s.startsWith("https://")) s = "http://" + s;
        if (stripPath) {
            try {
                Uri u = Uri.parse(s);
                if (u == null || u.getHost() == null || u.getHost().isEmpty()) return "";
                String scheme = u.getScheme() == null ? "http" : u.getScheme();
                String out = scheme + "://" + u.getHost();
                if (u.getPort() > 0) out += ":" + u.getPort();
                return out;
            } catch (Exception ignored) {
            }
        }
        return s;
    }

    private String hostLabel(String input) {
        try {
            Uri u = Uri.parse(input == null ? "" : input);
            String host = u == null ? "" : u.getHost();
            return host == null || host.isEmpty() ? cleanText(input) : host;
        } catch (Exception ignored) {
            return cleanText(input);
        }
    }

    private String q(String s) throws Exception {
        return URLEncoder.encode(s == null ? "" : s, StandardCharsets.UTF_8.name());
    }

    private String path(String s) throws Exception {
        return q(s).replace("+", "%20");
    }

    private String liveMime(String url) {
        String u = url == null ? "" : url.toLowerCase(Locale.US);
        if (u.contains(".m3u8")) return "application/x-mpegURL";
        if (u.contains(".ts")) return "video/mp2t";
        if (u.contains(".mp4")) return "video/mp4";
        return "";
    }

    private String cleanText(String s) {
        return s == null ? "" : s.replace('\n', ' ').replace('\r', ' ').trim();
    }

    private String m3uAttr(String line, String attr) {
        String needle = attr + "=\"";
        int start = line == null ? -1 : line.indexOf(needle);
        if (start < 0) return "";
        start += needle.length();
        int end = line.indexOf('"', start);
        return end > start ? line.substring(start, end).trim() : "";
    }

    private String m3uName(String line) {
        String byName = m3uAttr(line, "tvg-name");
        if (!byName.isEmpty()) return byName;
        int comma = line == null ? -1 : line.lastIndexOf(',');
        return comma >= 0 && comma + 1 < line.length() ? line.substring(comma + 1).trim() : "";
    }

    private String shaHex(String input) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] hash = md.digest((input == null ? "" : input).getBytes(StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder(hash.length * 2);
        for (byte b : hash) sb.append(String.format(Locale.US, "%02x", b & 0xff));
        return sb.toString();
    }

    private void recoverWebRenderer(WebView crashedWeb, boolean didCrash, int priorityAtExit) {
        boolean setupVisible = setup != null && setup.getVisibility() == View.VISIBLE;
        boolean nativeVisible = nativePlayerOpen();
        String url = crashedWeb != null ? crashedWeb.getUrl() : null;
        if (url == null || url.isEmpty() || "about:blank".equals(url)) {
            url = prefs().getString(KEY_SERVER, "");
        }

        long now = SystemClock.uptimeMillis();
        if (now - lastWebRendererGoneAt > WEB_RENDERER_CRASH_WINDOW_MS) {
            webRendererGoneCount = 0;
        }
        lastWebRendererGoneAt = now;
        webRendererGoneCount++;
        boolean tooManyCrashes = webRendererGoneCount > WEB_RENDERER_CRASH_LIMIT;

        Log.e(TAG, "WebView renderer gone"
                + " didCrash=" + didCrash
                + " priorityAtExit=" + priorityAtExit
                + " count=" + webRendererGoneCount
                + " url=" + redactedWebUrl(url));

        if (fullscreenVideo != null) {
            try { root.removeView(fullscreenVideo); } catch (Exception ignored) {}
            fullscreenVideo = null;
            fullscreenVideoCallback = null;
        }
        trimAndroidMemoryCaches(true);
        disposeWebView(crashedWeb, true);
        resetWebPageState();
        if (!ensureWebViewReady()) {
            showSetup(webViewUnavailableMessage());
            return;
        }

        if (tooManyCrashes) {
            showSetup("The TV page crashed repeatedly. Reconnect to your server, or restart Triboon if it keeps happening.");
            return;
        }

        if (setupVisible || url == null || url.isEmpty()) {
            showSetup("The TV page crashed and was restarted.");
            return;
        }

        setSetupVisible(false);
        web.loadUrl(url);
        if (nativeVisible) {
            if (nativeGuideMode) {
                enterNativeFullscreenMode();
            } else {
                web.setVisibility(View.GONE);
                nativePlayerLayer.bringToFront();
                nativePlayerLayer.requestFocus();
            }
        } else {
            web.setVisibility(View.VISIBLE);
            scheduleTvFocusRecovery("renderer");
        }
    }

    private void disposeWebView(WebView target, boolean rendererGone) {
        if (target == null) return;
        try {
            if (root != null) root.removeView(target);
        } catch (Exception ignored) {}
        try {
            target.setWebChromeClient(null);
            target.setWebViewClient(null);
            if (!rendererGone) {
                target.stopLoading();
                target.loadUrl("about:blank");
                target.removeAllViews();
            }
            target.destroy();
        } catch (Exception ignored) {}
        if (target == web) web = null;
    }

    private void evalJs(String script, android.webkit.ValueCallback<String> callback) {
        WebView target = web;
        if (target == null || script == null) return;
        try {
            target.evaluateJavascript(script, callback);
        } catch (Throwable ignored) {}
    }

    private String redactedWebUrl(String url) {
        if (url == null || url.isEmpty()) return "";
        try {
            Uri u = Uri.parse(url);
            if (u == null || u.getHost() == null) return "";
            StringBuilder out = new StringBuilder();
            out.append(u.getScheme() == null ? "http" : u.getScheme())
                    .append("://")
                    .append(u.getHost());
            if (u.getPort() >= 0) out.append(":").append(u.getPort());
            if (u.getPath() != null) out.append(u.getPath());
            if (u.getQuery() != null) out.append("?[redacted]");
            if (u.getFragment() != null) out.append("#").append(u.getFragment());
            return out.toString();
        } catch (Exception ignored) {
            return "";
        }
    }

    private String buildNativePlaybackCaps() {
        if (nativePlaybackCapsCache != null) return nativePlaybackCapsCache;
        try {
            org.json.JSONObject j = new org.json.JSONObject();
            boolean conservative = nativeConservativePlaybackDevice();
            String passthroughMode = nativeAudioPassthroughMode();
            // Dolby passthrough belongs to the HDMI output, so every box reads it. DTS and lossless
            // stay Shield-only on Auto: Onn-class boxes report them and then cannot pass them.
            boolean trustHdAudio = !conservative || "on".equals(passthroughMode);
            org.json.JSONObject sink = nativeAudioSinkCaps(trustHdAudio, passthroughMode);
            boolean sinkAc3 = sink.optBoolean("ac3");
            boolean sinkEac3 = sink.optBoolean("eac3");
            boolean sinkEac3Joc = sink.optBoolean("eac3Joc");
            boolean sinkDts = sink.optBoolean("dts");
            boolean sinkDtsHd = sink.optBoolean("dtsHd");
            boolean sinkTrueHd = sink.optBoolean("truehd");
            boolean passthrough = sink.optBoolean("passthrough");
            j.put("native", true);
            // Brief 137 step 4: this build shows a subtitle that is inside the file with ExoPlayer's own
            // text renderer (direct play only). Older builds lack it, so the web never sends them one.
            j.put("fileSubtitles", true);
            // Brief 143: on the remux/transcode this build reads the file's subtitle from the server's
            // side file (/api/filesub) and reads it again while it grows, so the web lists the file's
            // own subtitles there too.
            j.put("fileSubtitlesSide", true);
            j.put("sdk", Build.VERSION.SDK_INT);
            j.put("manufacturer", Build.MANUFACTURER == null ? "" : Build.MANUFACTURER);
            j.put("brand", Build.BRAND == null ? "" : Build.BRAND);
            j.put("model", Build.MODEL == null ? "" : Build.MODEL);
            j.put("device", Build.DEVICE == null ? "" : Build.DEVICE);
            j.put("ramMb", nativeTotalRamMb());
            j.put("deviceClass", conservative ? "budget-android-tv" : "android-tv");
            j.put("lowPower", conservative);
            j.put("mkv", true); // ExoPlayer's Matroska extractor owns container support.
            j.put("mp4", true);
            j.put("h264", nativeDecoderAvailable("video/avc"));
            // Software HEVC "supports" 4K and then melts a budget box. Same rule as AV1:
            // conservative devices only claim HEVC when a hardware decoder exists.
            // The TV emulator also reports a fake hardware HEVC that cannot do 4K.
            boolean hevc = !nativeIsEmulatorDevice() && (conservative
                    ? nativeHardwareDecoderAvailable("video/hevc")
                    : nativeDecoderAvailable("video/hevc"));
            j.put("hevc", hevc);
            // A decoder only proves the box can read it. A Shield has one on any TV, and Profile 5
            // on a screen without Dolby Vision comes up green, so the screen has to say yes too.
            j.put("dovi", nativeDecoderAvailable("video/dolby-vision") && nativeDisplayShowsDolbyVision());
            j.put("av1", nativeHardwareDecoderAvailable("video/av01")); // HW-only: software AV1 can't do 4K on budget boxes
            j.put("vp9", nativeDecoderAvailable("video/x-vnd.on2.vp9"));
            j.put("mpeg2", nativeDecoderAvailable("video/mpeg2"));
            j.put("aac", nativeDecoderAvailable("audio/mp4a-latm"));
            j.put("ac3", nativeDecoderAvailable("audio/ac3") || sinkAc3);
            j.put("eac3", nativeDecoderAvailable("audio/eac3") || nativeDecoderAvailable("audio/eac3-joc") || sinkEac3 || sinkEac3Joc);
            j.put("eac3Joc", sinkEac3Joc || (!conservative && nativeDecoderAvailable("audio/eac3-joc")));
            // Budget TV boxes often expose DTS decoders that still fail in fMP4/remux paths or
            // burn CPU. Force AAC audio remux there; Shield-class devices can still copy DTS.
            j.put("dts", trustHdAudio && (nativeDecoderAvailable("audio/vnd.dts") || nativeDecoderAvailable("audio/vnd.dts.hd") || sinkDts || sinkDtsHd));
            j.put("dtsHd", trustHdAudio && sinkDtsHd);
            j.put("truehd", trustHdAudio && sinkTrueHd);
            j.put("passthrough", passthrough);
            j.put("audioOutput", sink.optString("output", ""));
            j.put("source", "exo-mediacodec+audio-output");
            nativePlaybackCapsCache = j.toString();
            return nativePlaybackCapsCache;
        } catch (Exception e) {
            nativePlaybackCapsCache = "{\"native\":true,\"mkv\":true,\"mp4\":true,\"source\":\"exo-mediacodec\"}";
            return nativePlaybackCapsCache;
        }
    }

    private int nativeTotalRamMb() {
        try {
            ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
            ActivityManager am = (ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
            if (am == null) return 0;
            am.getMemoryInfo(mi);
            return (int) Math.max(0L, mi.totalMem / (1024L * 1024L));
        } catch (Exception ignored) {
            return 0;
        }
    }

    private boolean nativeIsShieldDevice() {
        String s = ((Build.MANUFACTURER == null ? "" : Build.MANUFACTURER) + " "
                + (Build.BRAND == null ? "" : Build.BRAND) + " "
                + (Build.MODEL == null ? "" : Build.MODEL) + " "
                + (Build.DEVICE == null ? "" : Build.DEVICE)).toLowerCase(Locale.US);
        return s.contains("nvidia") || s.contains("shield");
    }

    private boolean nativeIsOnnDevice() {
        String s = ((Build.MANUFACTURER == null ? "" : Build.MANUFACTURER) + " "
                + (Build.BRAND == null ? "" : Build.BRAND) + " "
                + (Build.MODEL == null ? "" : Build.MODEL) + " "
                + (Build.DEVICE == null ? "" : Build.DEVICE)).toLowerCase(Locale.US);
        return s.contains("onn") || s.contains("walmart");
    }

    private boolean nativeIsEmulatorDevice() {
        String s = ((Build.FINGERPRINT == null ? "" : Build.FINGERPRINT) + " "
                + (Build.MODEL == null ? "" : Build.MODEL) + " "
                + (Build.PRODUCT == null ? "" : Build.PRODUCT) + " "
                + (Build.HARDWARE == null ? "" : Build.HARDWARE) + " "
                + (Build.DEVICE == null ? "" : Build.DEVICE)).toLowerCase(Locale.US);
        return s.contains("generic") || s.contains("emulator") || s.contains("goldfish")
                || s.contains("ranchu") || s.contains("sdk_gphone") || s.contains("sdk_google")
                || s.contains("android sdk");
    }

    private boolean nativeConservativePlaybackDevice() {
        // Shield is the only box we size 4K RAM for. Onn, Fire, emulator, and
        // generic 3-8GB sticks all freeze if they get a 384MB 4K buffer plus WebView.
        return !nativeIsShieldDevice();
    }

    @SuppressLint("InlinedApi")
    private org.json.JSONObject nativeAudioSinkCaps(boolean trustHdAudio, String passthroughMode) {
        org.json.JSONObject out = new org.json.JSONObject();
        try {
            out.put("ac3", false);
            out.put("eac3", false);
            out.put("eac3Joc", false);
            out.put("dts", false);
            out.put("dtsHd", false);
            out.put("truehd", false);
            out.put("passthrough", false);
            out.put("output", "");
            if ("off".equals(passthroughMode)) return out;
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return out;
            AudioDeviceInfo[] devices = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
            boolean any = false;
            String output = "";
            for (AudioDeviceInfo d : devices) {
                if (d == null || !nativePassthroughAudioDevice(d)) continue;
                int[] enc = d.getEncodings();
                if (enc == null || enc.length == 0) continue;
                if (output.isEmpty()) output = nativeAudioDeviceLabel(d);
                boolean ac3 = nativeEncodingSupported(enc, AudioFormat.ENCODING_AC3);
                boolean eac3 = nativeEncodingSupported(enc, AudioFormat.ENCODING_E_AC3);
                boolean eac3Joc = nativeEncodingSupported(enc, AudioFormat.ENCODING_E_AC3_JOC);
                boolean dts = nativeEncodingSupported(enc, AudioFormat.ENCODING_DTS);
                boolean dtsHd = nativeEncodingSupported(enc, AudioFormat.ENCODING_DTS_HD);
                boolean truehd = nativeEncodingSupported(enc, AudioFormat.ENCODING_DOLBY_TRUEHD);
                out.put("ac3", out.optBoolean("ac3") || ac3);
                out.put("eac3", out.optBoolean("eac3") || eac3 || eac3Joc);
                out.put("eac3Joc", out.optBoolean("eac3Joc") || eac3Joc);
                out.put("dts", out.optBoolean("dts") || dts || dtsHd);
                out.put("dtsHd", out.optBoolean("dtsHd") || dtsHd);
                out.put("truehd", out.optBoolean("truehd") || truehd);
                any = any || ac3 || eac3 || eac3Joc || (trustHdAudio && (dts || dtsHd || truehd));
            }
            // Android 13+ boxes can leave getEncodings() empty while the output takes Dolby (Onn 4K
            // Pro). Ask the check ExoPlayer itself uses, so this report and the player agree.
            AudioCapabilities player = AudioCapabilities.getCapabilities(this, AudioAttributes.DEFAULT, null);
            boolean playerAc3 = nativePlayerPassesThrough(player, MimeTypes.AUDIO_AC3);
            boolean playerEac3 = nativePlayerPassesThrough(player, MimeTypes.AUDIO_E_AC3);
            boolean playerJoc = nativePlayerPassesThrough(player, MimeTypes.AUDIO_E_AC3_JOC);
            boolean playerDts = nativePlayerPassesThrough(player, MimeTypes.AUDIO_DTS);
            boolean playerDtsHd = nativePlayerPassesThrough(player, MimeTypes.AUDIO_DTS_HD);
            boolean playerTruehd = nativePlayerPassesThrough(player, MimeTypes.AUDIO_TRUEHD);
            out.put("ac3", out.optBoolean("ac3") || playerAc3);
            out.put("eac3", out.optBoolean("eac3") || playerEac3 || playerJoc);
            out.put("eac3Joc", out.optBoolean("eac3Joc") || playerJoc);
            out.put("dts", out.optBoolean("dts") || playerDts || playerDtsHd);
            out.put("dtsHd", out.optBoolean("dtsHd") || playerDtsHd);
            out.put("truehd", out.optBoolean("truehd") || playerTruehd);
            any = any || playerAc3 || playerEac3 || playerJoc || (trustHdAudio && (playerDts || playerDtsHd || playerTruehd));
            out.put("passthrough", any);
            out.put("output", output);
        } catch (Exception ignored) {}
        return out;
    }

    private boolean nativePlayerPassesThrough(AudioCapabilities capabilities, String mime) {
        return capabilities.isPassthroughPlaybackSupported(new Format.Builder()
                .setSampleMimeType(mime).setChannelCount(6).setSampleRate(48000).build(), AudioAttributes.DEFAULT);
    }

    private String nativeAudioPassthroughMode() {
        return NativeAudioRescue.cleanPassthroughMode(prefs().getString(KEY_AUDIO_PASSTHROUGH, "auto"));
    }

    @SuppressLint("InlinedApi")
    private boolean nativePassthroughAudioDevice(AudioDeviceInfo d) {
        if (d == null) return false;
        int type = d.getType();
        return type == AudioDeviceInfo.TYPE_HDMI
                || type == AudioDeviceInfo.TYPE_HDMI_ARC
                || type == AudioDeviceInfo.TYPE_HDMI_EARC;
    }

    private boolean nativeEncodingSupported(int[] encodings, int encoding) {
        if (encodings == null) return false;
        for (int e : encodings) if (e == encoding) return true;
        return false;
    }

    @SuppressLint("InlinedApi")
    private String nativeAudioDeviceLabel(AudioDeviceInfo d) {
        if (d == null) return "";
        int type = d.getType();
        if (type == AudioDeviceInfo.TYPE_HDMI_EARC) return "eARC";
        if (type == AudioDeviceInfo.TYPE_HDMI_ARC) return "ARC";
        if (type == AudioDeviceInfo.TYPE_HDMI) return "HDMI";
        return "";
    }

    private boolean nativeDecoderAvailable(String mime) {
        if (mime == null || mime.isEmpty()) return false;
        try {
            MediaCodecInfo[] infos = nativeDecoderInfos();
            for (MediaCodecInfo info : infos) {
                if (info == null || info.isEncoder()) continue;
                for (String type : info.getSupportedTypes()) {
                    if (mime.equalsIgnoreCase(type)) return true;
                }
            }
        } catch (Exception ignored) {}
        return false;
    }

    // HARDWARE decode only. A SOFTWARE decoder (Google's c2.android.* / OMX.google.*) "supports" the
    // codec but can't keep up with 4K — on a budget box (Onn / Fire TV / Chromecast) software AV1 4K
    // stutters exactly like it does on a Shield with no AV1 decoder at all. We report av1 capability
    // through THIS so a software-only AV1 decoder reads as "no AV1" and the server picks HEVC instead.
    private boolean nativeHardwareDecoderAvailable(String mime) {
        if (mime == null || mime.isEmpty()) return false;
        try {
            for (MediaCodecInfo info : nativeDecoderInfos()) {
                if (info == null || info.isEncoder()) continue;
                boolean handles = false;
                for (String type : info.getSupportedTypes()) {
                    if (mime.equalsIgnoreCase(type)) { handles = true; break; }
                }
                if (handles && nativeIsHardwareDecoder(info)) return true;
            }
        } catch (Exception ignored) {}
        return false;
    }

    private boolean nativeIsHardwareDecoder(MediaCodecInfo info) {
        if (Build.VERSION.SDK_INT >= 29) {
            try { return info.isHardwareAccelerated(); } catch (Throwable ignored) {}
        }
        // Pre-29 fallback: exclude the known software-decoder name prefixes.
        String name = info.getName() == null ? "" : info.getName().toLowerCase(Locale.US);
        return !(name.startsWith("omx.google.") || name.startsWith("c2.android.") || name.contains(".sw."));
    }

    private MediaCodecInfo[] nativeDecoderInfos() {
        if (nativeDecoderInfoCache == null) {
            nativeDecoderInfoCache = new MediaCodecList(MediaCodecList.ALL_CODECS).getCodecInfos();
        }
        return nativeDecoderInfoCache;
    }

    // ---------- native Live TV playback ----------
    private void buildNativePlayerLayer() {
        if (nativePlayerLayer != null) return;
        nativePlayerLayer = new FrameLayout(this);
        nativePlayerLayer.setBackgroundColor(Color.BLACK);
        nativePlayerLayer.setClipChildren(false);
        nativePlayerLayer.setClipToPadding(false);
        nativePlayerLayer.setFocusable(true);
        nativePlayerLayer.setFocusableInTouchMode(true);
        nativePlayerLayer.setOnKeyListener((v, code, e) -> handleNativeSurfaceKey(e));
        nativePlayerLayer.setOnClickListener(v -> toggleNativeChromeByTouch());
        nativePlayerLayer.setVisibility(View.GONE);

        nativePlayerView = (PlayerView) getLayoutInflater().inflate(R.layout.native_player_view, nativePlayerLayer, false);
        nativePlayerView.setUseController(false);
        nativePlayerView.setOnKeyListener((v, code, e) -> handleNativeSurfaceKey(e));
        nativePlayerView.setOnClickListener(v -> toggleNativeChromeByTouch());
        nativePlayerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
        nativePlayerView.setBackgroundColor(Color.BLACK);
        nativePlayerView.setShutterBackgroundColor(Color.TRANSPARENT);
        nativePlayerView.setKeepContentOnPlayerReset(true);
        nativePlayerView.setKeepScreenOn(true);
        nativePlayerView.setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING);
        if (nativePlayerView.getSubtitleView() != null) {
            nativePlayerView.getSubtitleView().setApplyEmbeddedStyles(false);
            nativePlayerView.getSubtitleView().setBottomPaddingFraction(isTvDevice() ? 0.06f : 0.04f);
            nativePlayerView.getSubtitleView().setPadding(0, 0, 0, dp(isTvDevice() ? 22 : 12));
            nativePlayerView.getSubtitleView().setStyle(new CaptionStyleCompat(
                    Color.WHITE, Color.TRANSPARENT, Color.TRANSPARENT,
                    CaptionStyleCompat.EDGE_TYPE_DROP_SHADOW, Color.BLACK, Typeface.DEFAULT_BOLD));
        }
        nativePlayerLayer.addView(nativePlayerView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        nativeGuidePipRevealScrim = new TextView(this);
        nativeGuidePipRevealScrim.setText(R.string.tuning_channel);
        nativeGuidePipRevealScrim.setTextColor(0xDDF3EFF7);
        nativeGuidePipRevealScrim.setTextSize(10);
        nativeGuidePipRevealScrim.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        nativeGuidePipRevealScrim.setGravity(android.view.Gravity.CENTER);
        nativeGuidePipRevealScrim.setBackgroundColor(0xFF050309);
        nativeGuidePipRevealScrim.setFocusable(false);
        nativeGuidePipRevealScrim.setClickable(false);
        nativeGuidePipRevealScrim.setVisibility(View.GONE);
        nativePlayerLayer.addView(nativeGuidePipRevealScrim, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        nativeTopShade = new View(this);
        nativeTopShade.setBackground(new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{0xD608090C, 0x7308090C, 0x0008090C}));
        nativeTopShade.setVisibility(View.GONE);
        nativeTopShade.setFocusable(false);
        nativeTopShade.setClickable(false);
        FrameLayout.LayoutParams topShadeLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(180),
                android.view.Gravity.TOP);
        nativePlayerLayer.addView(nativeTopShade, topShadeLp);

        nativeTop = new LinearLayout(this);
        nativeTop.setOrientation(LinearLayout.HORIZONTAL);
        nativeTop.setGravity(android.view.Gravity.TOP);
        nativeTop.setPadding(dp(34), dp(14), dp(34), dp(14));
        nativeTop.setBackgroundColor(Color.TRANSPARENT);

        LinearLayout leftCol = new LinearLayout(this);
        leftCol.setOrientation(LinearLayout.VERTICAL);
        leftCol.setGravity(android.view.Gravity.START);

        nativePlayerTitle = new TextView(this);
        nativePlayerTitle.setTextColor(0xFFEDEFF3);
        nativePlayerTitle.setTextSize(22);
        nativePlayerTitle.setTypeface(Typeface.SANS_SERIF, Typeface.BOLD);
        nativePlayerTitle.setSingleLine(true);
        nativePlayerTitle.setEllipsize(android.text.TextUtils.TruncateAt.END);
        leftCol.addView(nativePlayerTitle, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LinearLayout subRow = new LinearLayout(this);
        subRow.setOrientation(LinearLayout.HORIZONTAL);
        subRow.setGravity(android.view.Gravity.CENTER_VERTICAL);
        subRow.setPadding(0, dp(4), 0, 0);

        nativePlayerBadge = new TextView(this);
        nativePlayerBadge.setTextColor(0xFFEDEFF3);
        nativePlayerBadge.setTextSize(10);
        nativePlayerBadge.setTypeface(Typeface.SANS_SERIF, Typeface.BOLD);
        nativePlayerBadge.setGravity(android.view.Gravity.CENTER);
        nativePlayerBadge.setPadding(dp(8), dp(2), dp(8), dp(3));
        nativePlayerBadge.setBackground(nativePillBg(0x29EDEFF3, 0x00000000, dp(5)));
        LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        badgeLp.rightMargin = dp(8);
        subRow.addView(nativePlayerBadge, badgeLp);

        nativePlayerSubline = new TextView(this);
        nativePlayerSubline.setTextColor(0xC4EDEFF3);
        nativePlayerSubline.setTextSize(13.5f);
        nativePlayerSubline.setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL);
        nativePlayerSubline.setSingleLine(true);
        nativePlayerSubline.setEllipsize(android.text.TextUtils.TruncateAt.END);
        subRow.addView(nativePlayerSubline, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        leftCol.addView(subRow, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        nativeTop.addView(leftCol, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

        LinearLayout metaCol = new LinearLayout(this);
        metaCol.setOrientation(LinearLayout.VERTICAL);
        metaCol.setGravity(android.view.Gravity.END);
        metaCol.setPadding(dp(20), dp(2), 0, 0);

        nativeClock = new TextView(this);
        nativeClock.setTextColor(0xFFEDEFF3);
        nativeClock.setTextSize(16);
        nativeClock.setTypeface(Typeface.SANS_SERIF, Typeface.BOLD);
        nativeClock.setGravity(android.view.Gravity.END);
        metaCol.addView(nativeClock, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        nativeEndsAt = new TextView(this);
        nativeEndsAt.setTextColor(0xB8EDEFF3);
        nativeEndsAt.setTextSize(13.5f);
        nativeEndsAt.setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL);
        nativeEndsAt.setGravity(android.view.Gravity.END);
        nativeEndsAt.setPadding(0, dp(4), 0, 0);
        metaCol.addView(nativeEndsAt, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        nativeTop.addView(metaCol, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        FrameLayout.LayoutParams titleLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                android.view.Gravity.TOP | android.view.Gravity.START);
        nativePlayerLayer.addView(nativeTop, titleLp);

        nativeChrome = new LinearLayout(this);
        nativeChrome.setOrientation(LinearLayout.VERTICAL);
        nativeChrome.setPadding(dp(34), dp(8), dp(34), dp(10));
        nativeChrome.setBackgroundColor(Color.TRANSPARENT);
        nativeChrome.setClipChildren(false);
        nativeChrome.setClipToPadding(false);

        nativeControlShade = new View(this);
        nativeControlShade.setBackground(nativeFade(0x00000000, 0xE0000000));
        nativeControlShade.setVisibility(View.GONE);
        nativeControlShade.setFocusable(false);
        nativeControlShade.setClickable(false);
        FrameLayout.LayoutParams shadeLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(430),
                android.view.Gravity.BOTTOM);
        nativePlayerLayer.addView(nativeControlShade, shadeLp);

        // Mounted ABOVE nativeControlShade so white subtitles stay crisp over the bottom gradient
        // when OSD is open, and BELOW nativeChrome/nativeSheet/nativeAboutOverlay so menus always win.
        nativeSubtitleOverlay = new TextView(this);
        nativeSubtitleOverlay.setTextColor(Color.WHITE);
        nativeSubtitleOverlay.setTextSize(25);
        nativeSubtitleOverlay.setGravity(android.view.Gravity.CENTER);
        nativeSubtitleOverlay.setMaxLines(SubtitleText.MAX_OVERLAY_LINES);
        nativeSubtitleOverlay.setIncludeFontPadding(false);
        nativeSubtitleOverlay.setTypeface(Typeface.DEFAULT_BOLD);
        nativeSubtitleOverlay.setShadowLayer(dp(2), 0, dp(1), Color.BLACK);
        boolean tvSub = isTvDevice();
        nativeSubtitleOverlay.setPadding(dp(tvSub ? 24 : 12), dp(8), dp(tvSub ? 24 : 12), dp(8));
        nativeSubtitleOverlay.setVisibility(View.GONE);
        FrameLayout.LayoutParams subLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                android.view.Gravity.BOTTOM | android.view.Gravity.CENTER_HORIZONTAL);
        subLp.setMargins(dp(tvSub ? 64 : 18), 0, dp(tvSub ? 64 : 18), dp(tvSub ? 46 : 24));
        nativePlayerLayer.addView(nativeSubtitleOverlay, subLp);
        applyNativeSubtitleSize();

        nativeMetaBar = new LinearLayout(this);
        nativeMetaBar.setOrientation(LinearLayout.HORIZONTAL);
        nativeMetaBar.setGravity(android.view.Gravity.CENTER_VERTICAL);
        nativeMetaBar.setPadding(dp(34), 0, dp(34), dp(10));
        nativeMetaBar.setVisibility(View.GONE);
        nativeMetaBar.setClipChildren(false);
        nativeMetaBar.setClipToPadding(false);

        LinearLayout chromeText = new LinearLayout(this);
        chromeText.setOrientation(LinearLayout.VERTICAL);
        chromeText.setGravity(android.view.Gravity.CENTER_VERTICAL);
        chromeText.setClipChildren(false);
        chromeText.setClipToPadding(false);

        nativeChromeTitle = new TextView(this);
        nativeChromeTitle.setTextColor(Color.WHITE);
        nativeChromeTitle.setTextSize(18);
        nativeChromeTitle.setTypeface(Typeface.DEFAULT_BOLD);
        nativeChromeTitle.setSingleLine(true);
        nativeChromeTitle.setShadowLayer(6, 0, 2, Color.BLACK);
        chromeText.addView(nativeChromeTitle, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        nativeChromeSubline = new TextView(this);
        nativeChromeSubline.setTextColor(0xB8F3EFF7);
        nativeChromeSubline.setTextSize(12);
        nativeChromeSubline.setTypeface(Typeface.DEFAULT_BOLD);
        nativeChromeSubline.setSingleLine(true);
        nativeChromeSubline.setShadowLayer(5, 0, 2, Color.BLACK);
        nativeChromeSubline.setPadding(0, dp(3), 0, 0);
        nativeChromeSubline.setVisibility(View.GONE);
        chromeText.addView(nativeChromeSubline, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        nativeMetaBar.addView(chromeText, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

        nativeChromeQuality = new TextView(this);
        nativeChromeQuality.setTextColor(0xFFF3EFF7);
        nativeChromeQuality.setTextSize(12);
        nativeChromeQuality.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        nativeChromeQuality.setGravity(android.view.Gravity.CENTER);
        nativeChromeQuality.setPadding(dp(11), dp(5), dp(11), dp(6));
        nativeChromeQuality.setBackground(nativePillBg(0x66050309, 0x3AF3EFF7, dp(14)));
        LinearLayout.LayoutParams qualityLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        qualityLp.setMargins(dp(18), 0, 0, 0);
        nativeMetaBar.addView(nativeChromeQuality, qualityLp);
        FrameLayout.LayoutParams metaLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                android.view.Gravity.BOTTOM);
        metaLp.setMargins(0, 0, 0, dp(150));
        nativePlayerLayer.addView(nativeMetaBar, metaLp);

        // Live EPG strip — the channel's "what's on" for ~2h, sitting directly ABOVE the seek bar
        // (matches the web overlay). Populated from the programmes the web pushes via setLiveEpg().
        nativeEpgStrip = new LinearLayout(this);
        nativeEpgStrip.setOrientation(LinearLayout.HORIZONTAL);
        nativeEpgStrip.setClipChildren(true);
        nativeEpgStrip.setClipToPadding(true);
        nativeEpgStrip.setVisibility(View.GONE);
        LinearLayout.LayoutParams epgLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        epgLp.setMargins(0, 0, 0, dp(10));
        nativeChrome.addView(nativeEpgStrip, epgLp);

        LinearLayout seekRow = new LinearLayout(this);
        seekRow.setOrientation(LinearLayout.HORIZONTAL);
        seekRow.setGravity(android.view.Gravity.CENTER_VERTICAL);
        seekRow.setClipChildren(false);

        nativeElapsed = new TextView(this);
        nativeElapsed.setTextColor(0xC8F3EFF7);
        nativeElapsed.setTextSize(11);
        nativeElapsed.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        nativeElapsed.setGravity(android.view.Gravity.START | android.view.Gravity.CENTER_VERTICAL);
        seekRow.addView(nativeElapsed, new LinearLayout.LayoutParams(dp(56), dp(28)));

        nativeSeek = new SeekBar(this);
        nativeSeek.setMax(NATIVE_SEEK_MAX);
        nativeSeek.setFocusable(true);
        nativeSeek.setOnKeyListener((v, code, e) -> handleNativeSurfaceKey(e));
        nativeSeek.setPadding(dp(4), 0, dp(4), 0);
        styleNativeSeekTrack();
        nativeSeek.setThumbTintList(ColorStateList.valueOf(0xFFF9F4FF));
        nativeSeek.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                if (!fromUser || nativePlayer == null) return;
                long d = nativeDurationMs();
                if (d <= 0 || d == C.TIME_UNSET) return;
                long targetMs = (d * progress) / NATIVE_SEEK_MAX;
                nativePendingTouchSeekMs = targetMs;
                if (nativeElapsed != null) nativeElapsed.setText(fmtNative(targetMs / 1000));
                if (nativeEndsAt != null && !"live".equals(nativeMode)) {
                    long remainMs = Math.max(0L, d - targetMs);
                    nativeEndsAt.setText(getString(R.string.ends_at, fmtNativeClock(System.currentTimeMillis() + remainMs)));
                }
            }
            @Override public void onStartTrackingTouch(SeekBar seekBar) {
                nativeUserSeeking = true;
                nativePendingTouchSeekMs = -1L;
                showNativeChrome(false);
            }
            @Override public void onStopTrackingTouch(SeekBar seekBar) {
                nativeUserSeeking = false;
                long targetMs = nativePendingTouchSeekMs;
                nativePendingTouchSeekMs = -1L;
                if (targetMs >= 0L && nativePlayer != null) {
                    nativePendingStartFraction = 0.0;
                    nativePendingStartMs = 0L;
                    nativePendingStartFromFraction = false;
                    nativeSeekToDisplayPosition(targetMs);
                }
                scheduleNativeChromeHide();
            }
        });
        seekRow.addView(nativeSeek, new LinearLayout.LayoutParams(0, dp(24), 1));

        nativeTime = new TextView(this);
        nativeTime.setTextColor(0xC8F3EFF7);
        nativeTime.setTextSize(11);
        nativeTime.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        nativeTime.setGravity(android.view.Gravity.END | android.view.Gravity.CENTER_VERTICAL);
        nativeTime.setMinWidth(dp(72));
        seekRow.addView(nativeTime, new LinearLayout.LayoutParams(dp(76), dp(28)));
        nativeChrome.addView(seekRow, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LinearLayout controls = new LinearLayout(this);
        controls.setOrientation(LinearLayout.HORIZONTAL);
        controls.setGravity(android.view.Gravity.CENTER_VERTICAL);
        controls.setPadding(0, dp(10), 0, 0);
        controls.setClipChildren(false);
        controls.setClipToPadding(false);

        LinearLayout leftControls = new LinearLayout(this);
        leftControls.setOrientation(LinearLayout.HORIZONTAL);
        leftControls.setGravity(android.view.Gravity.START | android.view.Gravity.CENTER_VERTICAL);
        leftControls.setClipChildren(false);
        leftControls.setClipToPadding(false);

        LinearLayout centerControls = new LinearLayout(this);
        centerControls.setOrientation(LinearLayout.HORIZONTAL);
        centerControls.setGravity(android.view.Gravity.CENTER);
        centerControls.setClipChildren(false);
        centerControls.setClipToPadding(false);

        LinearLayout rightControls = new LinearLayout(this);
        rightControls.setOrientation(LinearLayout.HORIZONTAL);
        rightControls.setGravity(android.view.Gravity.END | android.view.Gravity.CENTER_VERTICAL);
        rightControls.setClipChildren(false);
        rightControls.setClipToPadding(false);

        nativeGuideBtn = nativeButton(R.drawable.ic_player_guide, "TV guide", false);
        nativeGuideBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) openNativeLiveGuide(); });
        leftControls.addView(nativeGuideBtn);

        nativeAboutBtn = nativeButton(R.drawable.ic_player_about, "About this title", false);
        nativeAboutBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) showNativeTitleInfo(); });
        leftControls.addView(nativeAboutBtn);

        nativeRewBtn = nativeButton(R.drawable.ic_player_rewind, "Back 10 seconds", false);
        nativeRewBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) nativeSeekBy(-10000); }); // 3.5.1: the button says 10 s and matches web/Windows (it jumped back 30 s)
        centerControls.addView(nativeRewBtn);

        nativeChPrevBtn = nativeButton(R.drawable.ic_player_ch_prev, "Previous channel", false);
        nativeChPrevBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) zapNativeLiveChannel(-1); });
        nativeChPrevBtn.setVisibility(View.GONE);
        centerControls.addView(nativeChPrevBtn);

        nativePlayBtn = nativeButton(R.drawable.ic_player_pause, "Pause", true);
        nativePlayBtn.setOnClickListener(v -> {
            if (!consumeNativeControlClick(v)) return;
            nativeTogglePlayPause();
            updateNativeChrome();
        });
        centerControls.addView(nativePlayBtn);

        // Live broadcast icon (Lucide radio waves): signals live without looking like a red REC dot.
        // Tap to jump back to the live edge after a pause/rewind and resume.
        nativeLiveBtn = nativeButton(R.drawable.ic_player_live, "Go to live", false);
        nativeLiveBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) goNativeLive(); });
        centerControls.addView(nativeLiveBtn);

        nativeChNextBtn = nativeButton(R.drawable.ic_player_ch_next, "Next channel", false);
        nativeChNextBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) zapNativeLiveChannel(1); });
        nativeChNextBtn.setVisibility(View.GONE);
        centerControls.addView(nativeChNextBtn);

        nativeFwdBtn = nativeButton(R.drawable.ic_player_forward, "Forward 30 seconds", false);
        nativeFwdBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) nativeSeekBy(30000); });
        centerControls.addView(nativeFwdBtn);

        nativeNextBtn = nativeButton(R.drawable.ic_player_next, "Next episode", false);
        nativeNextBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) playNativeNextEpisode(); });
        centerControls.addView(nativeNextBtn);

        // Favorite toggle — only shown for live IPTV (the owner's "IPTV player should show
        // add/remove favorite"). The web layer owns the favorites store; this forwards the tap and
        // renders the on/off star from the state the web pushes back via setLiveFav().
        nativeFavBtn = nativeButton(R.drawable.ic_player_fav, "Favorite", false);
        nativeFavBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) toggleNativeLiveFavorite(); });
        rightControls.addView(nativeFavBtn);

        nativeCcBtn = nativeButton(R.drawable.ic_player_cc, "Subtitles", false);
        nativeCcBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) showNativeTrackMenu(C.TRACK_TYPE_TEXT); });
        rightControls.addView(nativeCcBtn);

        nativeAudioBtn = nativeButton(R.drawable.ic_player_audio, "Audio language", false);
        nativeAudioBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) showNativeTrackMenu(C.TRACK_TYPE_AUDIO); });
        rightControls.addView(nativeAudioBtn);

        nativeCastBtn = nativeButton(R.drawable.ic_player_cast, "Cast to TV", false);
        nativeCastBtn.setVisibility(View.GONE); // phone/tablet VOD only — Android TV hides this in updateNativeCastButton
        nativeCastBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) castCurrentNativeVideo(); });
        rightControls.addView(nativeCastBtn);

        nativeQualityBtn = nativeButton(R.drawable.ic_player_quality, "Quality", false);
        nativeQualityBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) showNativeQualityMenu(); });
        rightControls.addView(nativeQualityBtn);

        nativeAspectMode = getSharedPreferences("triboon_player", MODE_PRIVATE).getInt("aspect_mode", 0);
        nativeAspectBtn = nativeButton(R.drawable.ic_player_aspect, "Aspect ratio: " + nativeAspectLabel(nativeAspectMode), false);
        nativeAspectBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) cycleNativeAspectMode(); });
        rightControls.addView(nativeAspectBtn);
        applyNativeAspectMode(nativeAspectMode, true);

        nativeStatsBtn = nativeButton(R.drawable.ic_player_info, "Playback stats", false);
        nativeStatsBtn.setOnClickListener(v -> { if (consumeNativeControlClick(v)) showNativeStatsSheet(); });
        rightControls.addView(nativeStatsBtn);

        controls.addView(leftControls, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        controls.addView(centerControls, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        controls.addView(rightControls, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

        nativeChrome.addView(controls, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        nativeEpisodeStrip = new HorizontalScrollView(this);
        nativeEpisodeStrip.setHorizontalScrollBarEnabled(false);
        nativeEpisodeStrip.setFillViewport(false);
        nativeEpisodeStrip.setVisibility(View.GONE);
        nativeEpisodeStrip.setClipChildren(false);
        nativeEpisodeStrip.setClipToPadding(false);
        nativeEpisodeStrip.setPadding(0, dp(16), 0, 0);
        nativeEpisodeList = new LinearLayout(this);
        nativeEpisodeList.setOrientation(LinearLayout.HORIZONTAL);
        nativeEpisodeList.setClipChildren(false);
        nativeEpisodeList.setClipToPadding(false);
        nativeEpisodeStrip.addView(nativeEpisodeList, new HorizontalScrollView.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        nativeChrome.addView(nativeEpisodeStrip, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, nativeEpisodeStripHeightPx()));

        FrameLayout.LayoutParams chromeLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                android.view.Gravity.BOTTOM);
        chromeLp.setMargins(0, 0, 0, dp(10));
        nativePlayerLayer.addView(nativeChrome, chromeLp);

        nativeAboutOverlay = buildNativeAboutOverlay();
        nativePlayerLayer.addView(nativeAboutOverlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        nativeSheet = new LinearLayout(this);
        nativeSheet.setOrientation(LinearLayout.VERTICAL);
        nativeSheet.setPadding(dp(12), dp(10), dp(12), dp(12));
        nativeSheet.setBackground(nativePanelBg());
        nativeSheet.setFocusable(true);
        nativeSheet.setFocusableInTouchMode(true);
        nativeSheet.setClickable(true);
        nativeSheet.setDescendantFocusability(ViewGroup.FOCUS_AFTER_DESCENDANTS);
        nativeSheet.setVisibility(View.GONE);
        nativeSheet.setElevation(dp(8));
        FrameLayout.LayoutParams sheetLp = new FrameLayout.LayoutParams(
                nativeSheetWidthPx(), ViewGroup.LayoutParams.WRAP_CONTENT,
                android.view.Gravity.END | android.view.Gravity.BOTTOM);
        int sheetSide = nativeSheetSideMarginPx();
        sheetLp.setMargins(sheetSide, 0, sheetSide, nativeSheetBottomMarginPx());
        nativePlayerLayer.addView(nativeSheet, sheetLp);

        nativeUpNextCard = buildNativeUpNextCard();
        FrameLayout.LayoutParams upNextLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                android.view.Gravity.END | android.view.Gravity.BOTTOM);
        // Default LOW (chrome is normally hidden during credits, when this card appears) — it used
        // to sit at a fixed dp(120), which on a phone in landscape floats near mid-screen.
        // Match updateNativeUpNextPosition()'s resting dp(48) so first display never jumps vertically.
        upNextLp.setMargins(0, 0, dp(40), dp(48));
        nativePlayerLayer.addView(nativeUpNextCard, upNextLp);

        nativeSkipCard = buildNativeSkipCard();
        FrameLayout.LayoutParams skipLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                android.view.Gravity.END | android.view.Gravity.BOTTOM);
        skipLp.setMargins(0, 0, dp(40), dp(48));
        nativePlayerLayer.addView(nativeSkipCard, skipLp);

        nativeLoading = new FrameLayout(this);
        nativeLoading.setBackgroundColor(0xFF050309);
        nativeLoading.setVisibility(View.GONE);
        nativeLoading.setClickable(true);
        nativeLoading.setFocusable(false);

        nativeLoadingBackdrop = new ImageView(this);
        nativeLoadingBackdrop.setScaleType(ImageView.ScaleType.CENTER_CROP);
        nativeLoadingBackdrop.setAlpha(0.42f);
        nativeLoading.addView(nativeLoadingBackdrop, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        View loadingWash = new View(this);
        loadingWash.setBackground(nativeLoadingWash());
        nativeLoading.addView(loadingWash, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout loadingCenter = new LinearLayout(this);
        loadingCenter.setOrientation(LinearLayout.VERTICAL);
        loadingCenter.setGravity(android.view.Gravity.CENTER);
        loadingCenter.setPadding(dp(36), dp(36), dp(36), dp(36));

        ImageView loadingMark = new ImageView(this);
        loadingMark.setImageResource(R.drawable.native_loading_wordmark);
        loadingMark.setAdjustViewBounds(true);
        loadingMark.setScaleType(ImageView.ScaleType.FIT_CENTER);
        loadingMark.setAlpha(0.96f);
        LinearLayout.LayoutParams markLp = new LinearLayout.LayoutParams(dp(250), ViewGroup.LayoutParams.WRAP_CONTENT);
        loadingCenter.addView(loadingMark, markLp);

        nativeLoadingTitle = new TextView(this);
        nativeLoadingTitle.setTextColor(0xDDF3EFF7);
        nativeLoadingTitle.setTextSize(24);
        nativeLoadingTitle.setTypeface(Typeface.DEFAULT_BOLD);
        nativeLoadingTitle.setGravity(android.view.Gravity.CENTER);
        nativeLoadingTitle.setMaxLines(2);
        nativeLoadingTitle.setEllipsize(TextUtils.TruncateAt.END);
        nativeLoadingTitle.setPadding(0, dp(18), 0, 0);
        loadingCenter.addView(nativeLoadingTitle, new LinearLayout.LayoutParams(
                dp(620), ViewGroup.LayoutParams.WRAP_CONTENT));

        FrameLayout loadingLane = new FrameLayout(this);
        loadingLane.setBackground(nativeLoadingLaneBg());
        loadingLane.setClipChildren(true);
        nativeLoadingLaneGlow = new View(this);
        nativeLoadingLaneGlow.setBackground(nativeLoadingLaneGlowBg());
        FrameLayout.LayoutParams glowLp = new FrameLayout.LayoutParams(dp(92), dp(4));
        glowLp.leftMargin = -dp(92);
        loadingLane.addView(nativeLoadingLaneGlow, glowLp);
        LinearLayout.LayoutParams laneLp = new LinearLayout.LayoutParams(dp(300), dp(4));
        laneLp.setMargins(0, dp(16), 0, 0);
        loadingCenter.addView(loadingLane, laneLp);

        nativeLoadingStatus = new TextView(this);
        nativeLoadingStatus.setTextColor(0xAAF3EFF7);
        nativeLoadingStatus.setTextSize(12);
        nativeLoadingStatus.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        nativeLoadingStatus.setGravity(android.view.Gravity.CENTER);
        nativeLoadingStatus.setSingleLine(true);
        nativeLoadingStatus.setEllipsize(TextUtils.TruncateAt.END);
        nativeLoadingStatus.setText(R.string.preparing);
        LinearLayout.LayoutParams statusLp = new LinearLayout.LayoutParams(
                dp(360), ViewGroup.LayoutParams.WRAP_CONTENT);
        statusLp.setMargins(0, dp(10), 0, 0);
        loadingCenter.addView(nativeLoadingStatus, statusLp);

        nativeLoading.addView(loadingCenter, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                android.view.Gravity.CENTER));
        nativePlayerLayer.addView(nativeLoading, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        root.addView(nativePlayerLayer, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    private GradientDrawable nativeLoadingWash() {
        GradientDrawable d = new GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                new int[]{0xEE050309, 0xB80B0812, 0xD8110618});
        d.setShape(GradientDrawable.RECTANGLE);
        return d;
    }

    private GradientDrawable nativeLoadingLaneBg() {
        GradientDrawable d = new GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,
                new int[]{0x18FFFFFF, 0x2AF3EFF7, 0x18FFFFFF});
        d.setStroke(dp(1), 0x22FFFFFF);
        d.setCornerRadius(dp(999));
        return d;
    }

    private GradientDrawable nativeLoadingLaneGlowBg() {
        GradientDrawable d = new GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,
                new int[]{0x00FFFFFF, 0x99EDEFF3, 0xFFFFFFFF, 0x99EDEFF3, 0x00FFFFFF});
        d.setCornerRadius(dp(999));
        return d;
    }

    private String nativeLoadingLastTitle = "";
    private String nativeLoadingLastBackdrop = "";
    private boolean nativeLoadingLastHot = false;

    private void showNativeLoading(String title, String backdropUrl) {
        showNativeLoading(title, backdropUrl, false);
    }

    private void showNativeLoading(String title, String backdropUrl, boolean hot) {
        if (nativeLoading == null) return;
        hideNativeChromeNow();
        String normTitle = (title == null || title.isEmpty()) ? "Preparing stream" : title;
        String normArt = backdropUrl == null ? "" : backdropUrl.trim();
        // Deduplicate back-to-back showNativeLoading calls for the same title + backdrop (e.g.
        // web pre-loader → play handoff → player prepare) so we do not flash the backdrop blank,
        // re-download the JPEG 3 times, or reset the loading sweep animation.
        if (nativeLoading.getVisibility() == View.VISIBLE
                && normTitle.equals(nativeLoadingLastTitle)
                && normArt.equals(nativeLoadingLastBackdrop)) {
            if (hot && !nativeLoadingLastHot) {
                nativeLoadingLastHot = true;
                startNativeLoadingStatus(true);
            }
            nativeLoading.bringToFront();
            return;
        }
        nativeLoadingLastTitle = normTitle;
        nativeLoadingLastBackdrop = normArt;
        nativeLoadingLastHot = hot;
        int token = ++nativeLoadingToken;
        nativeLoadingTitle.setText(normTitle);
        startNativeLoadingStatus(hot);
        nativeLoadingBackdrop.setImageDrawable(null);
        nativeLoading.setVisibility(View.VISIBLE);
        nativeLoading.bringToFront();
        startNativeLoadingLane();
        if (normArt.isEmpty()) return;
        String art = normArt;
        new Thread(() -> {
            Bitmap bitmap = null;
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(art).openConnection();
                conn.setConnectTimeout(3500);
                conn.setReadTimeout(5000);
                conn.setInstanceFollowRedirects(true);
                bitmap = decodeNativeBackdrop(readLimitedBytes(conn.getInputStream(), NATIVE_BACKDROP_MAX_BYTES));
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
            Bitmap finalBitmap = bitmap;
            runOnUiThread(() -> {
                if (token != nativeLoadingToken || nativeLoading == null
                        || nativeLoading.getVisibility() != View.VISIBLE) return;
                if (finalBitmap != null) nativeLoadingBackdrop.setImageBitmap(finalBitmap);
            });
        }, "TriboonNativeBackdrop").start();
    }

    private byte[] readLimitedBytes(InputStream in, int maxBytes) throws IOException {
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(maxBytes, 256 * 1024));
            byte[] buf = new byte[16384];
            int total = 0;
            int n;
            while ((n = in.read(buf)) >= 0) {
                total += n;
                if (total > maxBytes) throw new IOException("image too large");
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        } finally {
            try { in.close(); } catch (Exception ignored) {}
        }
    }

    private Bitmap decodeNativeBackdrop(byte[] bytes) {
        return decodeSampledBitmap(bytes, NATIVE_BACKDROP_MAX_WIDTH, NATIVE_BACKDROP_MAX_HEIGHT);
    }

    private Bitmap decodeSampledBitmap(byte[] bytes, int maxWidth, int maxHeight) {
        if (bytes == null || bytes.length == 0) return null;
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = 1;
        while ((bounds.outWidth / opts.inSampleSize) > maxWidth
                || (bounds.outHeight / opts.inSampleSize) > maxHeight) {
            opts.inSampleSize *= 2;
        }
        opts.inPreferredConfig = Bitmap.Config.RGB_565;
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
    }

    // Play Next keeps the native layer so details do not flash, but the old remux
    // must stop immediately. Leaving it playing put credits audio under Preparing
    // and held NNTP slots so /api/play never finished.
    private void silenceNativeVideoForHandoff() {
        if (nativePlayer == null || !"video".equals(nativeMode)) return;
        try {
            nativePlayer.setVolume(0f);
        } catch (Throwable e) {
            Log.w(TAG, "Native handoff mute ignored: " + nativeThrowableMessage(e));
        }
        try {
            nativePauseCause = "the next title is starting";
            nativePlayer.pause();
        } catch (Throwable e) {
            Log.w(TAG, "Native handoff pause ignored: " + nativeThrowableMessage(e));
        }
        try {
            nativePlayer.stop();
        } catch (Throwable e) {
            Log.w(TAG, "Native handoff stop ignored: " + nativeThrowableMessage(e));
        }
    }

    private void hideNativeLoading() {
        nativeLoadingToken++;
        stopNativeLoadingStatus();
        if (nativeLoadingLaneAnimator != null) {
            nativeLoadingLaneAnimator.cancel();
            nativeLoadingLaneAnimator = null;
        }
        if (nativeLoadingLaneGlow != null) nativeLoadingLaneGlow.setTranslationX(-dp(92));
        if (nativeLoading != null) nativeLoading.setVisibility(View.GONE);
        if (nativeLoadingBackdrop != null) nativeLoadingBackdrop.setImageDrawable(null);
    }

    private void startNativeLoadingStatus() {
        startNativeLoadingStatus(false);
    }

    private void startNativeLoadingStatus(boolean hot) {
        if (nativeLoadingStatus == null) return;
        nativeProgress.removeCallbacks(nativeLoadingStatusTick);
        nativeLoadingStatusIndex = hot ? 2 : 0;
        nativeLoadingStatus.setText(nativeLoadingStatuses[nativeLoadingStatusIndex]);
        nativeProgress.postDelayed(nativeLoadingStatusTick, hot ? 500L : 850L);
    }

    private void stopNativeLoadingStatus() {
        nativeProgress.removeCallbacks(nativeLoadingStatusTick);
        nativeLoadingStatusIndex = 0;
        nativeLoadingStatuses = usenetLoadingStatuses;
        if (nativeLoadingStatus != null) nativeLoadingStatus.setText(nativeLoadingStatuses[nativeLoadingStatusIndex]);
    }

    private void startNativeLoadingLane() {
        if (nativeLoadingLaneGlow == null) return;
        if (nativeLoadingLaneAnimator != null) {
            nativeLoadingLaneAnimator.cancel();
            nativeLoadingLaneAnimator = null;
        }
        nativeLoadingLaneGlow.setTranslationX(-dp(92));
        nativeLoadingLaneAnimator = ObjectAnimator.ofFloat(nativeLoadingLaneGlow, "translationX", -dp(92), dp(320));
        nativeLoadingLaneAnimator.setDuration(1350L);
        nativeLoadingLaneAnimator.setRepeatCount(ValueAnimator.INFINITE);
        nativeLoadingLaneAnimator.setInterpolator(new LinearInterpolator());
        nativeLoadingLaneAnimator.start();
    }

    private GradientDrawable nativeAboutScrim() {
        return new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, new int[]{
                0xB8000000, 0x6B000000, 0x5C000000, 0xAD000000, 0xE6000000
        });
    }

    private void fadeNativeAboutOverlay(boolean show, Runnable afterHide) {
        if (nativeAboutOverlay == null) {
            if (!show && afterHide != null) afterHide.run();
            return;
        }
        nativeAboutOverlay.animate().cancel();
        if (show) {
            if (nativeAboutOverlay.getVisibility() != View.VISIBLE) nativeAboutOverlay.setAlpha(0f);
            nativeAboutOverlay.setVisibility(View.VISIBLE);
            nativeAboutOverlay.bringToFront();
            nativeAboutOverlay.animate().alpha(1f).setDuration(350).withEndAction(null).start();
            return;
        }
        nativeAboutOverlay.animate().alpha(0f).setDuration(350).withEndAction(() -> {
            if (nativeAboutOverlay == null) return;
            nativeAboutOverlay.setVisibility(View.GONE);
            nativeAboutOverlay.setAlpha(1f);
            if (afterHide != null) afterHide.run();
        }).start();
    }

    private void snapNativeAboutOverlayGone() {
        if (nativeAboutPoster != null) nativeAboutPoster.setImageDrawable(null);
        if (nativeAboutCast != null) nativeAboutCast.removeAllViews();
        if (nativeAboutOverlay == null) return;
        nativeAboutOverlay.animate().cancel();
        nativeAboutOverlay.setVisibility(View.GONE);
        nativeAboutOverlay.setAlpha(1f);
    }

    private GradientDrawable nativeFade(int start, int end) {
        return new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, new int[]{start, end});
    }

    private GradientDrawable nativePillBg(int fill, int stroke, float radius) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setCornerRadius(radius);
        d.setColor(fill);
        d.setStroke(dp(1), stroke);
        return d;
    }

    private GradientDrawable nativePanelBg() {
        GradientDrawable d = new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{0xC8181A1D, 0xC80D0F12}); // 3.5.0 owner: more see-through
        d.setShape(GradientDrawable.RECTANGLE);
        d.setCornerRadius(dp(6));
        d.setStroke(0, 0x00000000); // 3.5.0 owner: no border
        return d;
    }

    private View buildNativeAboutOverlay() {
        FrameLayout overlay = new FrameLayout(this);
        overlay.setVisibility(View.GONE);
        overlay.setClickable(true);
        overlay.setFocusable(true);
        overlay.setFocusableInTouchMode(true);
        overlay.setBackground(nativeAboutScrim());
        overlay.setOnKeyListener((v, code, e) -> handleNativeSurfaceKey(e));
        overlay.setOnClickListener(v -> hideNativeTitleInfo());

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.HORIZONTAL);
        card.setGravity(android.view.Gravity.BOTTOM);
        card.setPadding(dp(48), dp(28), dp(48), dp(44));
        card.setClickable(true);
        card.setOnClickListener(v -> { /* keep the card from closing itself */ });

        nativeAboutPoster = new ImageView(this);
        nativeAboutPoster.setScaleType(ImageView.ScaleType.CENTER_CROP);
        GradientDrawable posterBg = new GradientDrawable();
        posterBg.setColor(0xFF16101F);
        posterBg.setCornerRadius(dp(6));
        nativeAboutPoster.setBackground(posterBg);
        nativeAboutPoster.setClipToOutline(true);
        LinearLayout.LayoutParams posterLp = new LinearLayout.LayoutParams(dp(nativeAboutPosterDp()), Math.round(dp(nativeAboutPosterDp()) * 1.5f));
        posterLp.rightMargin = dp(22);
        card.addView(nativeAboutPoster, posterLp);

        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);

        nativeAboutKicker = new TextView(this);
        nativeAboutKicker.setText("About");
        nativeAboutKicker.setTextColor(0x99EDEFF3);
        nativeAboutKicker.setTextSize(12);
        nativeAboutKicker.setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL);
        nativeAboutKicker.setLetterSpacing(0.02f);
        body.addView(nativeAboutKicker);

        nativeAboutTitle = new TextView(this);
        nativeAboutTitle.setTextColor(0xFFEDEFF3);
        nativeAboutTitle.setTextSize(26);
        nativeAboutTitle.setTypeface(Typeface.SANS_SERIF, Typeface.BOLD);
        nativeAboutTitle.setLetterSpacing(-0.01f);
        nativeAboutTitle.setMaxLines(2);
        nativeAboutTitle.setPadding(0, dp(4), 0, 0);
        body.addView(nativeAboutTitle);

        nativeAboutSubline = new TextView(this);
        nativeAboutSubline.setTextColor(0xCCEDEFF3);
        nativeAboutSubline.setTextSize(14);
        nativeAboutSubline.setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL);
        nativeAboutSubline.setPadding(0, dp(4), 0, 0);
        nativeAboutSubline.setVisibility(View.GONE);
        body.addView(nativeAboutSubline);

        nativeAboutMeta = new TextView(this);
        nativeAboutMeta.setTextColor(0xB8EDEFF3);
        nativeAboutMeta.setTextSize(13);
        nativeAboutMeta.setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL);
        nativeAboutMeta.setPadding(0, dp(8), 0, dp(10));
        body.addView(nativeAboutMeta);

        nativeAboutPlot = new TextView(this);
        nativeAboutPlot.setTextColor(0xD4EDEFF3);
        nativeAboutPlot.setTextSize(14.5f);
        nativeAboutPlot.setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL);
        nativeAboutPlot.setLineSpacing(dp(3), 1.15f);
        nativeAboutPlot.setMaxLines(5);
        nativeAboutPlot.setEllipsize(android.text.TextUtils.TruncateAt.END);
        body.addView(nativeAboutPlot);

        HorizontalScrollView castScroll = new HorizontalScrollView(this);
        nativeAboutCastScroll = castScroll;
        castScroll.setHorizontalScrollBarEnabled(false);
        castScroll.setOverScrollMode(View.OVER_SCROLL_NEVER);
        castScroll.setClipToPadding(true);
        castScroll.setPadding(0, dp(16), 0, 0);
        nativeAboutCast = new LinearLayout(this);
        nativeAboutCast.setOrientation(LinearLayout.HORIZONTAL);
        castScroll.addView(nativeAboutCast);
        body.addView(castScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        card.addView(body, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        overlay.addView(card, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                android.view.Gravity.BOTTOM));
        return overlay;
    }

    private void updateNativeTitleInfo(String json) {
        try {
            Object parsed = new org.json.JSONTokener(json == null ? "{}" : json).nextValue();
            nativeAboutData = parsed instanceof org.json.JSONObject
                    ? (org.json.JSONObject) parsed
                    : new org.json.JSONObject();
            nativeAboutAvailable = nativeAboutData.optBoolean("hasPeople", false)
                    || (nativeAboutData.optJSONArray("cast") != null && nativeAboutData.optJSONArray("cast").length() > 0)
                    || (nativeAboutData.optJSONArray("crew") != null && nativeAboutData.optJSONArray("crew").length() > 0);
            if (nativeAboutBtn != null && "video".equals(nativeMode)) {
                nativeAboutBtn.setVisibility(nativeAboutAvailable ? View.VISIBLE : View.GONE);
            }
            if (!nativeAboutAvailable) hideNativeTitleInfo(false);
            else if (nativeAboutOpen) paintNativeAbout();
        } catch (Exception ignored) {
            nativeAboutData = new org.json.JSONObject();
            nativeAboutAvailable = false;
        }
    }

    private void paintNativeAbout() {
        if (nativeAboutTitle == null) return;
        org.json.JSONObject d = nativeAboutData != null ? nativeAboutData : new org.json.JSONObject();
        String title = d.optString("title", "");
        if (title.isEmpty() && nativePlayerTitle != null) title = String.valueOf(nativePlayerTitle.getText());
        nativeAboutTitle.setText(title);
        String subline = d.optString("subline", "");
        if (nativeAboutKicker != null) {
            nativeAboutKicker.setText(subline.isEmpty() ? "About" : "This episode");
        }
        if (nativeAboutSubline != null) {
            nativeAboutSubline.setText(subline);
            nativeAboutSubline.setVisibility(subline.isEmpty() ? View.GONE : View.VISIBLE);
        }
        java.util.ArrayList<String> bits = new java.util.ArrayList<>();
        String year = d.optString("year", "");
        String runtime = d.optString("runtime", "");
        String cert = d.optString("cert", "");
        String rating = d.optString("rating", "");
        if (!year.isEmpty()) bits.add(year);
        if (!runtime.isEmpty()) bits.add(runtime);
        if (!cert.isEmpty()) bits.add(cert);
        if (!rating.isEmpty()) bits.add("★ " + rating);
        if (nativeAboutMeta != null) {
            nativeAboutMeta.setText(android.text.TextUtils.join("  ·  ", bits));
            nativeAboutMeta.setVisibility(bits.isEmpty() ? View.GONE : View.VISIBLE);
        }
        if (nativeAboutPlot != null) nativeAboutPlot.setText(d.optString("overview", ""));
        if (nativeAboutPoster != null) {
            nativeAboutPoster.setImageDrawable(null);
            String poster = d.optString("poster", "");
            if (!poster.isEmpty()) loadNativeEpisodeStill(nativeAboutPoster, poster, 320, 480);
        }
        if (nativeAboutCast != null) {
            nativeAboutCast.removeAllViews();
            if (nativeAboutCastScroll != null) nativeAboutCastScroll.scrollTo(0, 0);
            org.json.JSONArray cast = d.optJSONArray("cast");
            int n = cast == null ? 0 : Math.min(40, cast.length());
            int face = nativeAboutCastFaceDp();
            for (int i = 0; i < n; i++) {
                org.json.JSONObject c = cast.optJSONObject(i);
                if (c == null) continue;
                LinearLayout item = new LinearLayout(this);
                item.setOrientation(LinearLayout.VERTICAL);
                item.setPadding(0, 0, i == n - 1 ? 0 : dp(8), 0);
                item.setGravity(android.view.Gravity.START);
                ImageView ph = new ImageView(this);
                ph.setScaleType(ImageView.ScaleType.CENTER_CROP);
                GradientDrawable phBg = new GradientDrawable();
                phBg.setColor(0xFF1A1422);
                phBg.setCornerRadius(dp(6));
                ph.setBackground(phBg);
                clipRoundRect(ph, dp(6));
                item.addView(ph, new LinearLayout.LayoutParams(dp(face), Math.round(dp(face) * 4f / 3f)));
                String photo = c.optString("photo", "");
                if (!photo.isEmpty()) loadNativeEpisodeStill(ph, photo, 180, 240);
                TextView nm = new TextView(this);
                nm.setText(formatNativeAboutCastName(c.optString("name", "")));
                nm.setTextColor(0xD9EDEFF3);
                nm.setTextSize(11.5f);
                nm.setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL);
                nm.setLineSpacing(dp(1), 1.08f);
                nm.setMaxLines(2);
                nm.setEllipsize(android.text.TextUtils.TruncateAt.END);
                nm.setGravity(android.view.Gravity.START);
                nm.setPadding(0, dp(6), 0, 0);
                item.addView(nm, new LinearLayout.LayoutParams(dp(face), ViewGroup.LayoutParams.WRAP_CONTENT));
                nativeAboutCast.addView(item);
            }
        }
    }

    private static String formatNativeAboutCastName(String name) {
        String raw = name == null ? "" : name.trim();
        if (raw.isEmpty()) return "";
        String[] parts = raw.split("\\s+");
        if (parts.length < 2) return raw;
        return parts[0] + "\n" + android.text.TextUtils.join(" ", java.util.Arrays.copyOfRange(parts, 1, parts.length));
    }

    private boolean showNativeTitleInfo() {
        if (!"video".equals(nativeMode) || nativeAboutOverlay == null || !nativeAboutAvailable) return false;
        if (nativeEpisodeStripOpen) closeNativeEpisodeStrip();
        if (nativeSheetOpen()) hideNativeSheet();
        nativeProgress.removeCallbacks(nativeHideChrome);
        hideNativeChromeNow();
        paintNativeAbout();
        nativeAboutOpen = true;
        fadeNativeAboutOverlay(true, null);
        nativeAboutOverlay.requestFocus();
        return true;
    }

    private boolean hideNativeTitleInfo() {
        return hideNativeTitleInfo(true);
    }

    private boolean hideNativeTitleInfo(boolean restoreFocus) {
        boolean was = nativeAboutOpen || (nativeAboutOverlay != null && nativeAboutOverlay.getVisibility() == View.VISIBLE);
        if (!was) {
            snapNativeAboutOverlayGone();
            nativeAboutOpen = false;
            return false;
        }
        if (!restoreFocus) {
            nativeAboutOpen = false;
            snapNativeAboutOverlayGone();
            return true;
        }
        nativeAboutOpen = true;
        fadeNativeAboutOverlay(false, () -> {
            nativeAboutOpen = false;
            if (nativeAboutPoster != null) nativeAboutPoster.setImageDrawable(null);
            if (nativeAboutCast != null) nativeAboutCast.removeAllViews();
            if (nativePlayerOpen()) focusNativeDefaultControl();
        });
        return true;
    }

    private boolean handleNativeAboutKey(KeyEvent e) {
        if (!nativeAboutOpen) return false;
        int code = e.getKeyCode();
        if (code != KeyEvent.KEYCODE_DPAD_UP && code != KeyEvent.KEYCODE_DPAD_DOWN
                && code != KeyEvent.KEYCODE_DPAD_LEFT && code != KeyEvent.KEYCODE_DPAD_RIGHT
                && code != KeyEvent.KEYCODE_DPAD_CENTER && code != KeyEvent.KEYCODE_ENTER
                && code != KeyEvent.KEYCODE_NUMPAD_ENTER && code != KeyEvent.KEYCODE_BUTTON_A
                && code != KeyEvent.KEYCODE_BACK) return false;
        if (e.getAction() != KeyEvent.ACTION_DOWN) return true;
        if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_DPAD_UP
                || code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER || code == KeyEvent.KEYCODE_BUTTON_A) {
            return hideNativeTitleInfo();
        }
        if ((code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT)
                && nativeAboutCastScroll != null) {
            int step = Math.max(dp(220), Math.round(nativeAboutCastScroll.getWidth() * 0.65f));
            nativeAboutCastScroll.smoothScrollBy(code == KeyEvent.KEYCODE_DPAD_RIGHT ? step : -step, 0);
            return true;
        }
        return true;
    }

    // Up Next — a small Next chip + X. Countdown + next-episode choice live in the
    // web layer; this just renders what web pushes via TriboonTV.upNext(...) and forwards
    // Play/Dismiss back. Kept tiny so credits stay readable.
    private View buildNativeUpNextCard() {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(android.view.Gravity.CENTER_VERTICAL);
        row.setVisibility(View.GONE);
        row.setClipChildren(false);
        row.setClipToPadding(false);
        row.setClipToOutline(false);
        row.setElevation(0);

        TextView play = new TextView(this);
        play.setText("Next Episode");
        play.setTextColor(0xFF0A0A0C);
        play.setTextSize(13);
        play.setTypeface(Typeface.DEFAULT_BOLD);
        play.setGravity(android.view.Gravity.CENTER);
        play.setPadding(dp(16), dp(8), dp(16), dp(8));
        play.setMinHeight(dp(36));
        play.setIncludeFontPadding(true);
        play.setClipToOutline(false);
        play.setBackground(nativeUpNextPlayBg(false));
        play.setFocusable(true);
        play.setFocusableInTouchMode(false);
        play.setClickable(true);
        play.setContentDescription(getString(R.string.up_next));
        play.setOnClickListener(v -> triggerNativeUpNextPlay());
        play.setOnFocusChangeListener((v, hasFocus) -> v.setBackground(nativeUpNextPlayBg(hasFocus)));
        play.setOnKeyListener((v, code, e) -> handleNativeUpNextKey(e));
        nativeUpNextPlay = play;
        nativeUpNextPlayIcon = null;
        nativeUpNextArt = play;
        nativeUpNextStill = new ImageView(this);
        nativeUpNextKicker = new TextView(this);
        nativeUpNextTitle = new TextView(this);
        nativeUpNextSub = new TextView(this);
        // A 4K/HDR title can switch the TV's display mode, and density is a handled config
        // change, so fixed pixel heights stay old while sp text grows. Wrap, never clip.
        LinearLayout.LayoutParams playLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        playLp.rightMargin = dp(8);
        row.addView(play, playLp);

        TextView dismiss = new TextView(this);
        dismiss.setText("✕");
        dismiss.setTextColor(0xFF9B8FAD);
        dismiss.setTextSize(13);
        dismiss.setTypeface(Typeface.DEFAULT_BOLD);
        dismiss.setGravity(android.view.Gravity.CENTER);
        dismiss.setBackground(nativeUpNextDismissBg(false));
        dismiss.setFocusable(true);
        dismiss.setFocusableInTouchMode(false);
        dismiss.setClickable(true);
        dismiss.setOnClickListener(v -> dismissNativeUpNext(true));
        dismiss.setOnFocusChangeListener((v, hasFocus) -> {
            ((TextView) v).setTextColor(hasFocus ? Color.WHITE : 0xFF9B8FAD);
            v.setBackground(nativeUpNextDismissBg(hasFocus));
        });
        dismiss.setOnKeyListener((v, code, e) -> handleNativeUpNextKey(e));
        dismiss.setMinWidth(dp(36));
        dismiss.setMinHeight(dp(36));
        dismiss.setPadding(dp(8), dp(8), dp(8), dp(8));
        dismiss.setClipToOutline(false);
        nativeUpNextDismiss = dismiss;
        row.addView(dismiss, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        return row;
    }

    private GradientDrawable nativeUpNextPlayBg(boolean focused) {
        int stroke = focused ? 0xF0FFFFFF : 0x24FFFFFF;
        return nativePillBg(0xFFFFFFFF, stroke, dp(18));
    }

    private GradientDrawable nativeUpNextPillBg(boolean focused) {
        return nativeUpNextPlayBg(focused);
    }

    private GradientDrawable nativeUpNextDismissBg(boolean focused) {
        int fill = focused ? 0xF208060C : 0xEB08060C;
        int stroke = focused ? 0xF0FFFFFF : 0x24FFFFFF;
        return nativePillBg(fill, stroke, dp(23));
    }

    // The card docks near the bottom edge (like YouTube) while the transport chrome is hidden —
    // the normal state during credits — and lifts above the seek bar when the chrome comes up.
    private void updateNativeUpNextPosition() {
        if (nativeUpNextCard == null) return;
        boolean chromeUp = nativeChrome != null && nativeChrome.getVisibility() == View.VISIBLE;
        ViewGroup.LayoutParams raw = nativeUpNextCard.getLayoutParams();
        if (!(raw instanceof FrameLayout.LayoutParams)) return;
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) raw;
        int want = dp(chromeUp ? 168 : 48);
        if (lp.bottomMargin != want) { lp.bottomMargin = want; nativeUpNextCard.setLayoutParams(lp); }
        updateNativeSkipPosition();
    }

    private LinearLayout buildNativeSkipCard() {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(android.view.Gravity.CENTER_VERTICAL);
        row.setVisibility(View.GONE);
        row.setClipChildren(false);
        row.setClipToPadding(false);
        row.setClipToOutline(false);
        row.setElevation(0);

        TextView btn = new TextView(this);
        btn.setText("Skip Intro");
        btn.setTextColor(0xFF0A0A0C);
        btn.setTextSize(13);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setGravity(android.view.Gravity.CENTER);
        btn.setPadding(dp(18), dp(9), dp(18), dp(9));
        btn.setMinHeight(dp(38));
        btn.setIncludeFontPadding(true);
        btn.setClipToOutline(false);
        btn.setBackground(nativeUpNextPlayBg(false));
        btn.setFocusable(true);
        btn.setFocusableInTouchMode(false);
        btn.setClickable(true);
        btn.setOnClickListener(v -> triggerNativeSkipSegment());
        btn.setOnFocusChangeListener((v, hasFocus) -> {
            ((TextView) v).setTextColor(hasFocus ? 0xFF0A0A0C : 0xFFEDEFF3);
            v.setBackground(nativePillBg(hasFocus ? 0xFFFFFFFF : 0xEB1A1D24, hasFocus ? 0xFFFFFFFF : 0x30FFFFFF, dp(19)));
        });
        btn.setOnKeyListener((v, code, e) -> handleNativeSkipKey(e));
        nativeSkipBtn = btn;
        LinearLayout.LayoutParams skipBtnLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        skipBtnLp.rightMargin = dp(8);
        row.addView(btn, skipBtnLp);

        TextView dismiss = new TextView(this);
        dismiss.setText("✕");
        dismiss.setTextColor(0xFF9B8FAD);
        dismiss.setTextSize(13);
        dismiss.setTypeface(Typeface.DEFAULT_BOLD);
        dismiss.setGravity(android.view.Gravity.CENTER);
        dismiss.setContentDescription("Dismiss skip");
        dismiss.setBackground(nativeUpNextDismissBg(false));
        dismiss.setFocusable(true);
        dismiss.setFocusableInTouchMode(false);
        dismiss.setClickable(true);
        dismiss.setOnClickListener(v -> dismissNativeSkipSegment());
        dismiss.setOnFocusChangeListener((v, hasFocus) -> {
            ((TextView) v).setTextColor(hasFocus ? 0xFF0A0A0C : 0xCCEDEFF3);
            v.setBackground(nativePillBg(hasFocus ? 0xFFFFFFFF : 0xE612141A, hasFocus ? 0xFFFFFFFF : 0x30FFFFFF, dp(19)));
        });
        dismiss.setOnKeyListener((v, code, e) -> handleNativeSkipKey(e));
        dismiss.setMinWidth(dp(38));
        dismiss.setMinHeight(dp(38));
        dismiss.setPadding(dp(8), dp(8), dp(8), dp(8));
        dismiss.setClipToOutline(false);
        nativeSkipDismissBtn = dismiss;
        row.addView(dismiss, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        return row;
    }

    private void updateNativeSkipPosition() {
        if (nativeSkipCard == null) return;
        boolean chromeUp = nativeChrome != null && nativeChrome.getVisibility() == View.VISIBLE;
        ViewGroup.LayoutParams raw = nativeSkipCard.getLayoutParams();
        if (!(raw instanceof FrameLayout.LayoutParams)) return;
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) raw;
        int want = dp(chromeUp ? 136 : 48);
        if (lp.bottomMargin != want) { lp.bottomMargin = want; nativeSkipCard.setLayoutParams(lp); }
    }

    private void clearNativeSkipSegments() {
        nativeSkipSegments.clear();
        nativeSkipUsedKeys.clear();
        nativeActiveSkipSegment = null;
        nativeSkipVisible = false;
        if (nativeSkipCard != null) {
            nativeSkipCard.animate().cancel();
            nativeSkipCard.setAlpha(1f);
            nativeSkipCard.setVisibility(View.GONE);
        }
    }

    private void applyNativeSkipSegments(String json) {
        nativeSkipSegments.clear();
        nativeSkipUsedKeys.clear();
        nativeActiveSkipSegment = null;
        if (json != null && !json.isEmpty()) {
            try {
                org.json.JSONObject obj = new org.json.JSONObject(json);
                org.json.JSONArray arr = obj.optJSONArray("segments");
                if (arr != null) {
                    int n = Math.min(arr.length(), 12);
                    for (int i = 0; i < n; i++) {
                        org.json.JSONObject s = arr.optJSONObject(i);
                        if (s == null) continue;
                        double start = s.optDouble("startSec", Double.NaN);
                        double end = s.optDouble("endSec", Double.NaN);
                        if (!Double.isFinite(start) || !Double.isFinite(end) || start < 0 || end <= start) continue;
                        nativeSkipSegments.add(new NativeSkipSegment(s.optString("kind", "intro"), start, end));
                    }
                }
            } catch (Exception ignored) { }
        }
        updateNativeSkipBtn();
    }

    private void updateNativeSkipBtn() {
        if (nativeSkipBtn == null) return;
        boolean eligible = "video".equals(nativeMode) && nativePlayerOpen() && nativePlayer != null
                && !nativeSkipSegments.isEmpty() && !nativeUpNextVisible && !nativeSheetOpen()
                && !nativeAboutOpen && !nativeEpisodeStripOpen
                && (nativeLoading == null || nativeLoading.getVisibility() != View.VISIBLE);
        NativeSkipSegment match = null;
        if (eligible) {
            double posSec = nativeDisplayPositionMs() / 1000.0;
            for (int i = 0; i < nativeSkipSegments.size(); i++) {
                NativeSkipSegment seg = nativeSkipSegments.get(i);
                if (posSec >= seg.startSec && posSec < seg.endSec - 1.0 && !nativeSkipUsedKeys.contains(seg.key())) {
                    match = seg;
                    break;
                }
            }
        }
        if (match == null) {
            nativeActiveSkipSegment = null;
            if (nativeSkipVisible) {
                nativeSkipVisible = false;
                if (nativeSkipCard != null) {
                    nativeSkipCard.animate().cancel();
                    nativeSkipCard.setAlpha(1f);
                    nativeSkipCard.setVisibility(View.GONE);
                }
            }
            return;
        }
        boolean wasVisible = nativeSkipVisible;
        boolean segChanged = nativeActiveSkipSegment == null || !nativeActiveSkipSegment.key().equals(match.key());
        nativeActiveSkipSegment = match;
        if (!wasVisible || segChanged) {
            nativeSkipBtn.setText(match.label());
            nativeSkipBtn.setContentDescription(match.label());
        }
        updateNativeSkipPosition();
        if (!wasVisible && nativeSkipCard != null) {
            nativeSkipCard.bringToFront();
            nativeSkipCard.setVisibility(View.VISIBLE);
            nativeSkipVisible = true;
            nativeSkipBtn.setPadding(dp(18), dp(9), dp(18), dp(9));
            nativeSkipBtn.setMinHeight(dp(38));
            boolean btnFoc = nativeSkipBtn.hasFocus();
            nativeSkipBtn.setTextColor(btnFoc ? 0xFF0A0A0C : 0xFFEDEFF3);
            nativeSkipBtn.setBackground(nativePillBg(btnFoc ? 0xFFFFFFFF : 0xEB1A1D24, btnFoc ? 0xFFFFFFFF : 0x30FFFFFF, dp(19)));
            if (nativeSkipDismissBtn != null) {
                boolean disFoc = nativeSkipDismissBtn.hasFocus();
                nativeSkipDismissBtn.setTextColor(disFoc ? 0xFF0A0A0C : 0xCCEDEFF3);
                nativeSkipDismissBtn.setBackground(nativePillBg(disFoc ? 0xFFFFFFFF : 0xE612141A, disFoc ? 0xFFFFFFFF : 0x30FFFFFF, dp(19)));
            }
            nativeSkipCard.animate().cancel();
            nativeSkipCard.setAlpha(0f);
            nativeSkipCard.animate().alpha(1f).setDuration(180).start();
            if (nativeChrome == null || nativeChrome.getVisibility() != View.VISIBLE) {
                nativeSkipBtn.requestFocus();
            }
        }
    }

    private void dismissNativeSkipSegment() {
        if (nativeActiveSkipSegment != null) nativeSkipUsedKeys.add(nativeActiveSkipSegment.key());
        nativeActiveSkipSegment = null;
        nativeSkipVisible = false;
        if (nativeSkipCard != null) {
            nativeSkipCard.animate().cancel();
            nativeSkipCard.setAlpha(1f);
            nativeSkipCard.setVisibility(View.GONE);
        }
        if (nativeChrome == null || nativeChrome.getVisibility() != View.VISIBLE) {
            parkNativeHiddenFocusOnSeek();
        } else {
            focusNativeDefaultControl();
        }
    }

    private void triggerNativeSkipSegment() {
        NativeSkipSegment seg = nativeActiveSkipSegment;
        if (seg == null) { dismissNativeSkipSegment(); return; }
        nativeSkipUsedKeys.add(seg.key());
        dismissNativeSkipSegment();
        if ("credits".equals(seg.kind) && nativeHasNext) {
            playNativeNextEpisode();
            return;
        }
        long durMs = nativeDurationMs();
        long targetMs = (long) Math.round(seg.endSec * 1000.0);
        if (durMs > 2000L && durMs != C.TIME_UNSET) {
            targetMs = Math.min(durMs - 2000L, targetMs);
        }
        nativeSeekToDisplayPosition(Math.max(0L, targetMs));
    }

    private boolean isNativeSkipFocused() {
        View cur = getCurrentFocus();
        return cur != null && (cur == nativeSkipBtn || cur == nativeSkipDismissBtn);
    }

    private boolean handleNativeSkipKey(KeyEvent e) {
        if (e == null || !nativeSkipVisible) return false;
        int code = e.getKeyCode();
        boolean ok = code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER || code == KeyEvent.KEYCODE_BUTTON_A;
        boolean nav = ok || code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT
                || code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN
                || code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_ESCAPE;
        if (!nav) return false;
        // Swallow matching ACTION_UP so Skip/Close can never double-fire or fall through into chrome/seek.
        if (e.getAction() != KeyEvent.ACTION_DOWN) return true;
        if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_ESCAPE) {
            dismissNativeSkipSegment();
            return true;
        }
        if (ok) {
            if (nativeSkipDismissBtn != null && nativeSkipDismissBtn.hasFocus()) dismissNativeSkipSegment();
            else triggerNativeSkipSegment();
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_LEFT) {
            if (nativeSkipBtn != null) nativeSkipBtn.requestFocus();
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_RIGHT) {
            if (nativeSkipDismissBtn != null) nativeSkipDismissBtn.requestFocus();
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_DOWN) {
            if (nativeChrome == null || nativeChrome.getVisibility() != View.VISIBLE) {
                showNativeChrome(true);
            } else {
                focusNativeSeekControl();
            }
            return true;
        }
        return true; // DPAD_UP while already on skip card stays focused on skip card
    }

    private void applyNativeUpNextStill(String url) {
        // Compact Play/X circles do not show a still.
    }

    // Refresh pixel metrics from current display density before showing — a 4K/HDR display-mode
    // switch between episodes changes density without recreating the activity.
    private void refreshNativeUpNextMetrics() {
        if (nativeUpNextPlay instanceof TextView) {
            TextView play = (TextView) nativeUpNextPlay;
            play.setPadding(dp(16), dp(8), dp(16), dp(8));
            play.setMinHeight(dp(36));
            play.setBackground(nativeUpNextPlayBg(play.hasFocus()));
            ViewGroup.LayoutParams plp = play.getLayoutParams();
            if (plp instanceof LinearLayout.LayoutParams) ((LinearLayout.LayoutParams) plp).rightMargin = dp(8);
        }
        if (nativeUpNextDismiss instanceof TextView) {
            TextView dismiss = (TextView) nativeUpNextDismiss;
            dismiss.setMinWidth(dp(36));
            dismiss.setMinHeight(dp(36));
            dismiss.setPadding(dp(8), dp(8), dp(8), dp(8));
            dismiss.setBackground(nativeUpNextDismissBg(dismiss.hasFocus()));
        }
        if (nativeUpNextCard != null) {
            ViewGroup.LayoutParams raw = nativeUpNextCard.getLayoutParams();
            if (raw instanceof FrameLayout.LayoutParams) {
                ((FrameLayout.LayoutParams) raw).rightMargin = dp(40);
            }
            nativeUpNextCard.requestLayout();
        }
    }

    private void showNativeUpNext(String json) {
        if (nativeUpNextCard == null || !"video".equals(nativeMode) || !nativePlayerOpen()) return;
        boolean wasVisible = nativeUpNextVisible;
        if (!wasVisible) refreshNativeUpNextMetrics();
        updateNativeUpNextPosition();
        nativeUpNextCard.bringToFront();
        nativeUpNextCard.setVisibility(View.VISIBLE);
        nativeUpNextVisible = true;
        if (!wasVisible) {
            // Pure alpha fade with zero translationY: sliding upward over a SurfaceView during
            // layout/display-mode switches on Android TV clipped the top ~10dp of both pills.
            nativeUpNextCard.animate().cancel();
            nativeUpNextCard.setTranslationY(0f);
            nativeUpNextCard.setAlpha(0f);
            nativeUpNextCard.animate().alpha(1f).setDuration(200).withEndAction(() -> {
                if (nativeUpNextCard != null) nativeUpNextCard.invalidate();
                if (nativePlayerLayer != null) nativePlayerLayer.invalidate();
            }).start();
            nativeUpNextPlay.requestFocus();
        }
    }

    private void hideNativeUpNextCard() {
        if (nativeUpNextCard == null) return;
        nativeUpNextCard.animate().cancel();
        nativeUpNextCard.setAlpha(1f);
        nativeUpNextCard.setTranslationY(0);
        nativeUpNextCard.setVisibility(View.GONE);
        applyNativeUpNextStill("");
    }

    private void dismissNativeUpNext(boolean notifyWeb) {
        boolean was = nativeUpNextVisible;
        nativeUpNextVisible = false;
        hideNativeUpNextCard();
        if (was && nativePlayerLayer != null) nativePlayerLayer.requestFocus();
        if (notifyWeb && web != null) {
            web.evaluateJavascript("window.__upNextDismissNative && __upNextDismissNative()", null);
        }
    }

    private void triggerNativeUpNextPlay() {
        nativeNextHandoffStartSeq = nativePlaybackStartSeq;
        nativeUpNextVisible = false;
        hideNativeUpNextCard();
        // Cover the ended 00:00 surface now. Waiting on JS would flash the next episode
        // chrome at 0:00 before /api/play has a stream. Kill the old file first so
        // credits audio cannot keep playing under Preparing.
        silenceNativeVideoForHandoff();
        if (nativeLoading != null) {
            showNativeLoading(
                    nativePlaybackTitle == null || nativePlaybackTitle.isEmpty() ? "Next episode" : nativePlaybackTitle,
                    nativePlaybackBackdropUrl,
                    true);
            armUpNextStuckLoaderNet();
        }
        if (web != null) web.evaluateJavascript("window.__upNextPlayNative && __upNextPlayNative()", null);
    }

    // Review R5: the web had no playable next episode (a finale, or not aired yet). Drop the handoff
    // loader, give the episode its sound back, show the reason on the TV, and let the web restart
    // the same source where it was (it knows how for direct, remux and transcode). A refusal with
    // nothing silenced (web autoplay) only shows the reason.
    private void onNativeNextRefused(String message, String token) {
        boolean videoOpen = nativePlayer != null && nativePlayerOpen() && "video".equals(nativeMode);
        if (!videoOpen) return;
        long refusedToken = UpNextHandoff.parseToken(token);
        if (UpNextHandoff.shouldResumeAfterRefusal(videoOpen, refusedToken, nativePlaybackToken,
                nativeNextHandoffStartSeq, nativePlaybackStartSeq)) {
            nativeNextHandoffStartSeq = -1;
            hideNativeLoading();
            try {
                nativePlayer.setVolume(1f);
            } catch (Throwable e) {
                Log.w(TAG, "Next refused: unmute ignored: " + nativeThrowableMessage(e));
            }
            Log.i(TAG, "Next refused by the web; resuming the same episode");
            if (web != null) {
                web.evaluateJavascript("window.__tvNativeNextResume && __tvNativeNextResume(" + nativePlaybackToken + ")", null);
            }
        }
        Toast.makeText(this, UpNextHandoff.refusalText(message), Toast.LENGTH_LONG).show();
    }

    // Owner decision D-04 (b): a refused next episode must not leave this loader up for good.
    private void armUpNextStuckLoaderNet() {
        final int loaderToken = nativeLoadingToken;
        final int startSeq = nativePlaybackStartSeq;
        nativeProgress.postDelayed(() -> {
            boolean visible = nativeLoading != null && nativeLoading.getVisibility() == View.VISIBLE;
            if (!UpNextHandoff.shouldCloseStuckLoader(loaderToken, nativeLoadingToken, startSeq, nativePlaybackStartSeq, visible)) return;
            Log.w(TAG, "Up Next handoff: nothing started within " + UpNextHandoff.STUCK_LOADER_TIMEOUT_MS
                    + "ms; closing the stuck loader like Back");
            closeNativePlayback(true);
        }, UpNextHandoff.STUCK_LOADER_TIMEOUT_MS);
    }

    private boolean handleNativeUpNextKey(KeyEvent e) {
        if (e == null) return false;
        int code = e.getKeyCode();
        boolean ok = code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER || code == KeyEvent.KEYCODE_BUTTON_A;
        boolean nav = ok || code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT
                || code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN;
        // Swallow the matching key-up for anything we act on below so it can't double-fire or leak
        // into the seek/chrome path once the card hides.
        if (e.getAction() != KeyEvent.ACTION_DOWN) return nav;
        if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_ESCAPE) {
            dismissNativeUpNext(true);
            return true;
        }
        if (ok) {
            // OK activates whichever button holds focus; default to Play Next.
            if (nativeUpNextDismiss != null && nativeUpNextDismiss.hasFocus()) dismissNativeUpNext(true);
            else triggerNativeUpNextPlay();
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_LEFT) {
            if (nativeUpNextPlay != null) nativeUpNextPlay.requestFocus();
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_RIGHT) {
            if (nativeUpNextDismiss != null) nativeUpNextDismiss.requestFocus();
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN) return true; // single-row card: trap, no-op
        return false;
    }

    private ImageButton nativeButton(int iconRes, String label, boolean primary) {
        ImageButton b = new ImageButton(this);
        b.setContentDescription(label);
        b.setFocusable(true);
        b.setClickable(true);
        b.setOnKeyListener((v, code, e) -> handleNativeSurfaceKey(e));
        b.setTag(iconRes);
        // Quiet Monochrome cinema bar: keep crisp 22dp/24dp icons readable while tightening the focus background around the glyph (32dp tile / 40dp circular Play).
        b.setPadding(dp(primary ? 8 : 5), dp(primary ? 8 : 5), dp(primary ? 8 : 5), dp(primary ? 8 : 5));
        b.setScaleType(ImageButton.ScaleType.CENTER_INSIDE);
        b.setCropToPadding(false);
        b.setClipToOutline(false);
        b.setBackground(nativeButtonBg(false, primary));
        setNativeButtonIcon(b, iconRes, primary, false);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                dp(primary ? 40 : 32), dp(primary ? 40 : 32));
        lp.rightMargin = dp(8);
        b.setLayoutParams(lp);
        b.setOnFocusChangeListener((v, hasFocus) -> {
            v.setBackground(nativeButtonBg(hasFocus, primary));
            Object tag = v.getTag();
            if (tag instanceof Integer) setNativeButtonIcon((ImageButton) v, (Integer) tag, primary, hasFocus);
            v.setElevation(hasFocus ? dp(4) : 0);
            if (hasFocus) showNativeChrome(false);
        });
        return b;
    }

    private View nativeControlSpacer(int widthDp) {
        View spacer = new View(this);
        spacer.setFocusable(false);
        spacer.setClickable(false);
        spacer.setLayoutParams(new LinearLayout.LayoutParams(dp(widthDp), dp(1)));
        return spacer;
    }

    private void setNativeButtonIcon(ImageButton b, int iconRes, boolean primary, boolean focused) {
        b.setImageResource(iconRes);
        int tint = !b.isEnabled() ? 0x88EDEFF3 : (focused ? 0xFF14161A : 0xFFEDEFF3);
        b.setImageTintList(ColorStateList.valueOf(tint));
    }

    private void setNativeButtonEnabled(ImageButton b, boolean enabled) {
        if (b == null) return;
        // No-op when the state is unchanged: updateNativeChrome ticks every second, and
        // rebuilding the background drawable + icon per tick per button caused visible repaint
        // churn on some devices (part of the "buttons keep flashing" report).
        if (b.isEnabled() == enabled && b.isFocusable() == enabled) return;
        b.setEnabled(enabled);
        b.setClickable(enabled);
        b.setFocusable(enabled);
        b.setAlpha(enabled ? 1f : 0.45f);
        boolean primary = b == nativePlayBtn;
        b.setBackground(nativeButtonBg(b.hasFocus() && enabled, primary));
        Object tag = b.getTag();
        if (tag instanceof Integer) setNativeButtonIcon(b, (Integer) tag, primary, b.hasFocus() && enabled);
        if (!enabled && getCurrentFocus() == b) focusNativeDefaultControl();
    }

    // Live IPTV favorite: forward the tap to the web layer (which owns the favorites store); the
    // web pushes the resulting on/off state back via setLiveFav() so the star reflects reality.
    private void toggleNativeLiveFavorite() {
        if (web != null) web.evaluateJavascript("window.__tvLiveFavToggle && __tvLiveFavToggle()", null);
    }

    private void applyNativeFavIcon() {
        if (nativeFavBtn == null) return;
        int icon = nativeLiveFav ? R.drawable.ic_player_fav_on : R.drawable.ic_player_fav;
        nativeFavBtn.setTag(icon);
        nativeFavBtn.setContentDescription(nativeLiveFav ? "Remove from favorites" : "Add to favorites");
        setNativeButtonIcon(nativeFavBtn, icon, false, nativeFavBtn.hasFocus());
    }

    private GradientDrawable nativeButtonBg(boolean focused, boolean primary) {
        int fill = focused ? 0xFFEDEFF3 : 0x00000000;
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        if (primary) {
            d.setShape(GradientDrawable.OVAL);
        } else {
            d.setShape(GradientDrawable.RECTANGLE);
            d.setCornerRadius(dp(6));
        }
        d.setStroke(0, 0x00000000);
        return d;
    }

    private void startNativeLive(String json) { startNativePlayback(json, "live"); }

    private void startNativeVideo(String json) { startNativePlayback(json, "video"); }

    private void showNativeVideoLoading(String json) {
        String title = "Triboon";
        String backdropUrl = "";
        long playbackToken = 0L;
        boolean hot = false;
        boolean local = false;
        try {
            org.json.JSONObject j = new org.json.JSONObject(json == null ? "{}" : json);
            title = j.optString("title", title);
            backdropUrl = j.optString("backdropUrl", "");
            playbackToken = Math.max(0L, j.optLong("playbackToken", 0L));
            hot = j.optBoolean("hot", false);
            local = j.optBoolean("local", false);
        } catch (Exception ignored) {
        }
        try {
            setPhonePlaybackOrientation(true);
            buildNativePlayerLayer();
            nativeMode = "video";
            nativePlaybackToken = playbackToken;
            nativeBadDataToken = -1L; // the token survives a release switch, the bad bytes do not
            nativeHandoffAtMs = SystemClock.elapsedRealtime();
            enterNativeFullscreenMode();
            silenceNativeVideoForHandoff();
            nativeLoadingStatuses = local ? localLoadingStatuses : usenetLoadingStatuses;
            if (local) hot = false; // the local wording starts at its first line
            showNativeLoading(title, backdropUrl, hot);
        } catch (Throwable e) {
            handleNativePlaybackStartFailure(e, "video", title, backdropUrl, "direct", "", "", 0L);
        }
    }

    private void startNativePlayback(String json, String mode) {
        nativePlaybackStartSeq++; // disarms the Up Next stuck-loader net (UpNextHandoff)
        nativeNextHandoffStartSeq = -1; // a new start ends any silenced Next handoff
        nativeEpgData = null; // never flash previous channel's EPG across zaps
        renderNativeEpgStrip();
        String title = "video".equals(mode) ? "Triboon" : "Live TV";
        String backdropUrl = "";
        String loadingKind = "direct";
        String loadingQuality = "";
        String loadingSource = "";
        long loadingStartOffsetMs = 0L;
        try {
            org.json.JSONObject j = new org.json.JSONObject(json == null ? "{}" : json);
            ValidatedNativeUrl primaryUrl = validateNativePlaybackUrl(j.optString("url", ""));
            String url = primaryUrl.connectUrl;
            if (url.isEmpty()) throw new IllegalArgumentException("missing stream url");
            title = j.optString("title", title);
            String mime = j.optString("mime", "");
            String fallbackRaw = j.optString("fallbackUrl", "");
            ValidatedNativeUrl fallbackPin = optionalNativeFallbackUrl(fallbackRaw, "primary fallback");
            String fallbackUrl = fallbackPin == null ? "" : fallbackPin.connectUrl;
            String fallbackMime = j.optString("fallbackMime", "");
            backdropUrl = j.optString("backdropUrl", "");
            long startMs = Math.max(0, Math.round(j.optDouble("start", 0) * 1000));
            long startOffsetMs = Math.max(0, Math.round(j.optDouble("startOffset", 0) * 1000));
            double rawStartFraction = j.optDouble("startFraction", 0);
            double startFraction = Double.isFinite(rawStartFraction)
                    ? Math.max(0.0, Math.min(0.96, rawStartFraction)) : 0.0;
            String episodeLabel = j.optString("episodeLabel", "");
            String subtitleUrl = j.optString("subtitleUrl", "");
            String subtitleLang = j.optString("subtitleLang", "");
            String subtitleLabel = j.optString("subtitleLabel", "");
            String subtitleRel = j.optString("subtitleRel", "");
            String subtitleSize = j.optString("subtitleSize", "M");
            String qualityLabel = j.optString("qualityLabel", "");
            loadingQuality = qualityLabel;
            loadingSource = j.optString("source", "");
            boolean hasNext = j.optBoolean("hasNext", false);
            boolean hasQualityChoices = j.optBoolean("qualityChoices", false);
            String preferredAudioLang = j.optString("preferredAudioLanguage", "");
            org.json.JSONArray audioChoices = j.optJSONArray("audioChoices");
            boolean guide = j.optBoolean("guide", false);
            boolean quietSeek = j.optBoolean("quietSeek", false);
            boolean percentResume = j.optBoolean("percentResume", false);
            long knownDurationMs = Math.max(0L, Math.round(j.optDouble("duration", 0) * 1000));
            long playbackSizeBytes = Math.max(0L, j.optLong("size", 0L));
            long playbackToken = Math.max(0L, j.optLong("playbackToken", 0L));
            int bufferGoalSec = Math.max(0, j.optInt("bufferGoalSec", 0));
            double playbackDurationSec = Math.max(0, j.optDouble("duration", 0));
            loadingStartOffsetMs = startOffsetMs;
            if (!guide) setPhonePlaybackOrientation(true);
            buildNativePlayerLayer();
            boolean keepVideoLoader = !guide && "video".equals(mode) && !quietSeek;
            if (keepVideoLoader) showNativeLoading(title, backdropUrl);
            try {
                StreamPrecache existingPrecache = STREAM_PRECACHE.peek();
                if (existingPrecache != null) existingPrecache.cancel();
            } catch (Throwable ignored) {}
            String nextKind = j.optString("kind", "direct");
            String nextQuality = qualityLabel.isEmpty() ? ("live".equals(mode) ? "LIVE" : "1080p") : qualityLabel;
            boolean sameLoadProfile = nextKind.equals(nativeKind)
                    && (nextQuality.toUpperCase(java.util.Locale.US).contains("4K")
                        == (nativeQualityLabel != null && nativeQualityLabel.toUpperCase(java.util.Locale.US).contains("4K")));
            // quietSeek reuses the surface when the ExoPlayer LoadControl profile still matches.
            // Same-token + same-URL also reuses, so a pause/resume recovery cannot Release+Init a healthy ExoPlayer.
            boolean reuseQuietVideo = "video".equals(mode) && "video".equals(nativeMode) && nativePlayer != null
                    && nativePlayerView != null && nativePlayerOpen() && !guide && sameLoadProfile
                    && (quietSeek || (playbackToken > 0L && playbackToken == nativePlaybackToken && url.equals(nativeUrl)));
            boolean reuseLivePlayer = "live".equals(mode) && "live".equals(nativeMode) && nativePlayer != null
                    && nativePlayerView != null && nativePlayerOpen() && !guide;
            if (!reuseQuietVideo && !reuseLivePlayer) {
                releaseNativePlayer(false, guide, keepVideoLoader);
            } else {
                nativeProgress.removeCallbacks(nativeHideChrome);
                if (!percentResume) hideNativeLoading();
                if (nativeSheet != null) {
                    nativeSheet.setVisibility(View.GONE);
                    nativeSheet.removeAllViews();
                }
            }
            nativeMode = mode;
            showNativeAspect();
            boolean isLiveMode = "live".equals(mode);
            nativeKind = j.optString("kind", "direct");
            loadingKind = nativeKind;
            nativeQualityLabel = qualityLabel.isEmpty() ? (isLiveMode ? "LIVE" : "1080p") : qualityLabel;
            nativeTranscodeHeight = 0;
            if ("transcode".equals(nativeKind)) {
                nativeTranscodeHeight = j.optInt("transcodeHeight", 0);
                if (nativeTranscodeHeight <= 0) {
                    // Older servers specify the selected height only in the stream URL.
                    String height = Uri.parse(url).getQueryParameter("height");
                    if (height != null) {
                        try { nativeTranscodeHeight = Integer.parseInt(height); }
                        catch (NumberFormatException ignored) { }
                    }
                }
            }
            loadingQuality = nativeQualityLabel;
            nativeUrl = url;
            nativeHostHeader = primaryUrl.hostHeader;
            nativeMime = mime;
            nativeFallbackUrl = fallbackUrl;
            nativeRemuxLink = j.optString("remuxUrl", "");
            nativeTranscodeLink = j.optString("transcodeUrl", "");
            nativeFallbackMime = fallbackMime;
            nativeFallbackUrls.clear();
            nativeFallbackMimes.clear();
            nativeFallbackHostHeaders.clear();
            nativeFallbackIndex = 0;
            addNativeFallback(fallbackUrl, fallbackMime, nativeUrl, fallbackPin == null ? "" : fallbackPin.hostHeader);
            org.json.JSONArray fallbacks = j.optJSONArray("fallbacks");
            if (fallbacks != null) {
                for (int i = 0; i < fallbacks.length(); i++) {
                    org.json.JSONObject fb = fallbacks.optJSONObject(i);
                    if (fb == null) continue;
                    String fbUrl = fb.optString("url", "");
                    if (!fbUrl.trim().isEmpty()) {
                        ValidatedNativeUrl fbPin = optionalNativeFallbackUrl(fbUrl, "fallback " + i);
                        if (fbPin != null) {
                            addNativeFallback(fbPin.connectUrl, fb.optString("mime", ""), nativeUrl, fbPin.hostHeader);
                        }
                    }
                }
            }
            nativePlaybackTitle = title == null || title.isEmpty() ? "Triboon" : title;
            nativePlaybackSubline = episodeLabel == null ? "" : episodeLabel;
            nativePlaybackDelivery = j.optString("delivery", "").trim();
            nativePlaybackBackdropUrl = backdropUrl == null ? "" : backdropUrl;
            nativePlaybackSizeBytes = playbackSizeBytes;
            nativePlaybackToken = playbackToken;
            nativeBufferGoalSec = bufferGoalSec;
            nativePlaybackDurationSec = playbackDurationSec;
            nativeTriedFallback = false;
            nativeLiveUnhealthySinceMs = 0L;
            nativeLiveLastRecoveryMs = 0L;
            nativeLiveStarted = false;
            nativeVideoUnhealthySinceMs = 0L;
            // Quiet remux +30 while playing used to zero grace. playWhenReady was already
            // true, so the 30s rebuffer watchdog started immediately and remounted again.
            if (reuseQuietVideo && "video".equals(mode)) {
                nativeResumeGraceUntilMs = SystemClock.elapsedRealtime()
                        + (nativeServerSeekMode() ? NATIVE_VIDEO_REMUX_RESUME_GRACE_MS : NATIVE_VIDEO_RESUME_GRACE_MS);
            } else {
                nativeResumeGraceUntilMs = 0L;
            }
            // A new movie may start. A quiet rebuild of the one already on screen must
            // keep a pause, or the picture presses Play by itself a couple of minutes later.
            if (!AutoResume.keepPauseOnQuietRemount(nativeUserPausedAtMs, reuseQuietVideo)) {
                nativeUserPausedAtMs = 0L;
            }
            nativeVideoMemoryTrimmedDuringBuffer = false;
            nativeVideoErrorNotified = false;
            // Reset the reconnect budget only for a genuinely NEW mount. A quiet-seek reuse re-mount IS
            // the reconnect-recovery path (requestNativeVideoSeek -> __tvNativeVideoSeek -> quietSeek),
            // so resetting it here would zero the count every recovery and let a FLAPPING source
            // (reaches READY, plays briefly, drops, repeats) loop forever. Preserving the rolling window
            // across recovery re-mounts is what makes the 6/90s cap actually bound it.
            if (!reuseQuietVideo && !reuseLivePlayer) {
                nativeReconnectWindowStartMs = 0L;
                nativeReconnectCount = 0;
            }
            nativeKnownDurationMs = knownDurationMs;
            nativePendingStartMs = "video".equals(mode) ? startMs : 0L;
            nativePendingStartFraction = "video".equals(mode) && startMs <= 0L && startOffsetMs <= 0L
                    ? startFraction : 0.0;
            nativePendingStartFromFraction = false;
            nativePercentResumePending = "video".equals(mode)
                    && ((nativePendingStartFraction > 0.0) || (percentResume && startOffsetMs > 0L));
            nativePercentResumeArmedAtMs = nativePercentResumePending ? SystemClock.elapsedRealtime() : 0L;
            if ("live".equals(mode)) {
                nativeLiveIsCatchup = j.optBoolean("catchup", false)
                        || (url != null && url.contains("/api/iptv/catchup-"));
                nativeLivePlayingSinceMs = 0L;
                nativeLiveRecoveryCount = 0;
            } else {
                nativeLiveIsCatchup = false;
            }
            nativeStartSeekIssuedAtMs = 0L;
            // Capture the old clock BEFORE swapping startOffset. Otherwise +30 from 10:00
            // briefly reports 20:30 (newOffset + leftover raw) and can save that as resume.
            if (reuseQuietVideo && "video".equals(mode) && nativePlayer != null) {
                nativeSeekHoldDisplayMs = Math.max(nativeStartOffsetMs + nativeRawPositionMs(), startOffsetMs);
            } else {
                nativeSeekHoldDisplayMs = 0L;
            }
            nativeStartOffsetMs = "video".equals(mode) ? startOffsetMs : 0L;
            if (!reuseQuietVideo) {
                nativeSubtitleSlipMs = 0L;
                nativeSubtitleShownMs = nativeStartOffsetMs;
                nativeSubtitleShownWallMs = SystemClock.elapsedRealtime();
            }
            // Quiet remount of an already-playing title is a rebuffer, not a cold start.
            // Resetting this made 4K remux Play use the 12s startup watchdog and recover-loop.
            if (!(reuseQuietVideo && nativeVideoStarted)) nativeVideoStarted = false;
            nativeAudioOutputText = "";
            nativeOutputEncoding = C.ENCODING_INVALID;
            nativeWaitingForClockAdvance = "video".equals(mode);
            nativeStuckClockPosMs = -1L;
            nativeStuckClockSinceMs = 0L;
            nativeStuckClockAttempts = 0;
            if (!reuseQuietVideo) nativeStuckClockFixedAtMs = 0L;
            nativeLastVideoDisplayMs = "video".equals(mode) ? Math.max(startMs, startOffsetMs) : 0L;
            if (!quietSeek) {
                nativeUserSeekTargetMs = -1L;
                nativeUserSeekUntilMs = 0L;
            } else if ("video".equals(mode)) {
                armNativeUserSeek(nativeLastVideoDisplayMs);
            }
            nativeLastAutoResumeSeekMs = 0L;
            nativeHasNext = hasNext;
            nativeHasQualityChoices = hasQualityChoices;
            nativePreferredAudioLang = preferredAudioLang == null ? "" : preferredAudioLang.trim();
            // A fresh playback adopts the saved preference; a quiet-seek respawn of the SAME
            // playback keeps the manual in-player pick (it used to silently reset to English).
            if (!quietSeek) nativeManualAudioLang = "";
            if (!quietSeek) nativeManualAudioIsDescription = false;
            if (!quietSeek) nativeAudioRescueUrl = "";
            if (!quietSeek) applyNativeOtherVersions(null);
            applyNativeAudioRows(j.optJSONArray("audioTrackRows"));
            applyNativeAudioChoices(audioChoices);
            nativeAudioDescriptionRels.clear();
            org.json.JSONArray adRels = j.optJSONArray("audioDescriptionRels");
            if (adRels != null) for (int i = 0; i < adRels.length(); i++) {
                int rel = adRels.optInt(i, -1);
                if (rel >= 0) nativeAudioDescriptionRels.add(rel);
            }
            nativeAudioDescriptionChecked = false;
            String previousSubtitleUrl = nativeSubtitleUrl == null ? "" : nativeSubtitleUrl;
            boolean keepSubtitleCues = reuseQuietVideo && !nativeSubtitleCues.isEmpty();
            nativeSubtitleShift = (float) j.optDouble("subtitleShift", nativeShiftFromUrl(subtitleUrl));
            String cleanSubtitleUrl = stripNativeQueryParam(subtitleUrl, "shift");
            ValidatedNativeUrl subtitlePin = cleanSubtitleUrl.isEmpty() ? null : validateNativePlaybackUrl(cleanSubtitleUrl);
            nativeSubtitleUrl = subtitlePin == null ? "" : subtitlePin.connectUrl;
            nativeSubtitleHostHeader = subtitlePin == null ? "" : subtitlePin.hostHeader;
            nativeSubtitleLang = subtitleLang;
            nativeSubtitleRel = subtitleRel;
            nativeSubtitleSize = subtitleSize;
            applyNativeSubtitleSize();
            nativeSubtitleLabel = subtitleLabel.isEmpty()
                    ? (!subtitleLang.isEmpty() ? nativeLangName(subtitleLang) : "Subtitles")
                    : subtitleLabel;
            nativeHasWyzieSubtitle = subtitlePin != null;
            nativeFileSubtitlesActive = j.optBoolean("fileSubtitlesActive", false);
            org.json.JSONObject subtitleFile = j.optJSONObject("subtitleFile");
            nativeFileSubtitle = subtitleFile != null && !subtitleRel.isEmpty() ? subtitleFile : null;
            nativeFileSubtitleApplied = false;
            if (nativeFileSubtitle != null) {
                nativeHasWyzieSubtitle = false;
                nativeSubtitleUrl = "";
                clearNativeSubtitleOverlay();
            }
            applyNativeSubtitleChoices(j.optJSONArray("subtitleChoices"));
            updateNativeEpisodeChoices(new org.json.JSONObject()
                    .put("episodes", j.optJSONArray("episodeChoices"))
                    .toString());

            if (!reuseQuietVideo && !reuseLivePlayer) {
                nativePlayer = new ExoPlayer.Builder(this, nativeRenderersFactory())
                        .setMediaSourceFactory(nativeMediaSourceFactory())
                        .setLoadControl(nativeLoadControlForMode(mode))
                        .setBandwidthMeter(nativeBandwidthMeterForMode(mode))
                        // Exact, not the nearest earlier frame. The nearest frame is about a
                        // second behind, so a hiccup made the picture play that second again.
                        .setSeekParameters(SeekParameters.EXACT)
                        .build();
                try {
                    nativeAutoFrameRate = getSharedPreferences("triboon_player", MODE_PRIVATE)
                            .getBoolean("auto_frame_rate", true);
                } catch (Throwable ignored) {}
                applyNativeAutoFrameRate();
                nativePlayer.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(C.USAGE_MEDIA)
                        .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
                        .build(), true);
                nativePlayer.setHandleAudioBecomingNoisy(true);
                // Hold a network (+ partial CPU) wake lock during playback so Wi-Fi power-save on
                // onn/Fire-class boxes can't idle the radio mid-stream — that stall is indistinguishable
                // from usenet source rot and is a real cause of the "buffering" the owner has chased.
                // Media3 acquires it only while playing and releases on stop/release. Needs WAKE_LOCK.
                nativePlayer.setWakeMode(C.WAKE_MODE_NETWORK);
                // Bind callbacks to the exact ExoPlayer + web playback token that created this
                // listener. A released player's final callback can arrive after the next episode has
                // installed a new player/token; letting that callback read mutable globals can end or
                // release the replacement episode as if it belonged to the old one.
                final ExoPlayer listenerPlayer = nativePlayer;
                final long listenerPlaybackToken = nativePlaybackToken;
                // Audio problems never reached the server log: a dead audio sink, an underrun,
                // or a codec the box could not open all showed up as "silent movie" with
                // nothing written anywhere. Report each with the codec and channel count.
                nativePlayer.addAnalyticsListener(new AnalyticsListener() {
                    @Override public void onAudioSinkError(EventTime eventTime, Exception audioSinkError) {
                        if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                        reportNativePlaybackIssue("audio", "audio output failed — "
                                + (audioSinkError == null ? "audio sink error" : String.valueOf(audioSinkError.getMessage())), 0L);
                    }
                    @Override public void onAudioUnderrun(EventTime eventTime, int bufferSize, long bufferSizeMs, long elapsedSinceLastFeedMs) {
                        if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                        if (elapsedSinceLastFeedMs < 250L) return;
                        reportNativePlaybackIssue("audio", "audio ran dry for " + elapsedSinceLastFeedMs + "ms (sink buffer " + bufferSizeMs + "ms)", 0L);
                    }
                    @Override public void onAudioCodecError(EventTime eventTime, Exception audioCodecError) {
                        if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                        reportNativePlaybackIssue("audio", "audio decoder error — "
                                + (audioCodecError == null ? "codec error" : String.valueOf(audioCodecError.getMessage())), 0L);
                    }
                    @Override public void onAudioTrackInitialized(EventTime eventTime, AudioSink.AudioTrackConfig config) {
                        if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken || config == null) return;
                        nativeOutputEncoding = config.encoding;
                        nativeAudioOutputText = NativeAudioRescue.describeOutput(config.encoding, config.channelConfig);
                        reportNativePlaybackIssue("trace", "audio output " + nativeAudioOutputText, 0L);
                    }
                    @Override public void onAudioInputFormatChanged(EventTime eventTime, Format format, androidx.media3.exoplayer.DecoderReuseEvaluation reuse) {
                        if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken || format == null) return;
                        reportNativePlaybackIssue("trace", "audio track " + String.valueOf(format.sampleMimeType)
                                + " " + format.channelCount + "ch " + format.sampleRate + "Hz"
                                + (format.language == null ? "" : " " + format.language), 0L);
                    }
                    @Override public void onVideoCodecError(EventTime eventTime, Exception videoCodecError) {
                        if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                        reportNativePlaybackIssue("crash", "video decoder error — "
                                + (videoCodecError == null ? "codec error" : String.valueOf(videoCodecError.getMessage())), 0L);
                    }
                    @Override public void onDroppedVideoFrames(EventTime eventTime, int droppedFrames, long elapsedMs) {
                        if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                        // A few dropped frames a minute is normal. A burst is a decoder that cannot keep up.
                        if (droppedFrames < 30) return;
                        reportNativePlaybackIssue("trace", "dropped " + droppedFrames + " video frames in " + elapsedMs + "ms — the decoder is behind", 0L);
                    }
                });
                nativePlayer.addListener(new Player.Listener() {
                @Override public void onPlayerError(PlaybackException error) {
                    if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                    String msg = nativePlaybackErrorMessage(error);
                    long pos = nativePosSeconds();
                    long dur = nativeDurSeconds();
                    String m = nativeMode;
                    if ("video".equals(m)) {
                        if (NativeAudioRescue.audioPipelineFailed(error)
                                && requestNativeAudioRescue("audio output failed — " + msg, true)) return;
                        boolean userPaused = nativePlayer != null && !nativePlayer.getPlayWhenReady();
                        if (userPaused && isNativeRecoverableIoError(error)) {
                            Log.w(TAG, "Native VOD IO while paused (code " + error.errorCode
                                    + "); keeping player, no remount");
                            reportNativePlaybackIssue("drop", "stream dropped while paused (code " + error.errorCode + ", " + msg
                                    + ") — keeping the player, it reconnects on resume", 0L);
                            return;
                        }
                        // Remux/transcode reconnect: the load-error policy suppressed the replay-retry, so
                        // recover by re-mounting at the CURRENT position — resume forward, no 3-min rewind.
                        // Direct play retries the same ExoPlayer in place. Bounded so a truly dead
                        // source still surfaces an error and auto-advances.
                        // A server restart/update 404s the old mount. Seeking that dead URL
                        // just spins, then gives up. Hand it to JS remount of the same title.
                        if (nativeVideoStarted && isNativeMountGoneError(error)) {
                            notifyNativeVideoError(msg, pos, dur);
                            return;
                        }
                        if (nativeVideoStarted && nativeLastVideoDisplayMs > 0L
                                && isNativeRecoverableIoError(error)
                                && !AutoResume.mayReconnectWhilePaused(nativeUserPausedAtMs)) {
                            noteStayedPaused("a dropped line wanted to start the picture");
                            return;
                        }
                        if (nativeVideoStarted && nativeLastVideoDisplayMs > 0L
                                && isNativeRecoverableIoError(error) && nativeAllowReconnectResume()) {
                            // Resume at the FRESH live position (not the up-to-1s-stale sample) so the
                            // reconnect lands on the true drop point, not ~1s behind it.
                            long resumeAt = nativeResumePositionMs();
                            nativeLastAutoResumeSeekMs = SystemClock.elapsedRealtime();
                            nativeBackwardTicks = 0;
                            // The server sees a closed socket and nothing else. Say what the
                            // player saw and where it is picking the film back up.
                            String cause = nativeIoCause(error);
                            reportNativePlaybackIssue("drop", "stream dropped (code " + error.errorCode + ", " + msg
                                    + (cause.isEmpty() ? "" : ", " + cause)
                                    + ") — resuming at " + (resumeAt / 1000L) + "s via "
                                    + (nativeServerSeekMode() ? "a fresh server seek" : "the same direct stream"), 0L);
                            boolean badData = NativeStreamDrop.badData(error);
                            if (nativeServerSeekMode()) {
                                reportNativeStreamDrop(resumeAt, badData, null);
                                Log.w(TAG, "Native VOD remux stream dropped (code " + error.errorCode + ", " + msg
                                        + "); resuming at " + resumeAt + "ms (no replay)");
                                requestNativeVideoSeek(resumeAt, true);
                            } else {
                                reportNativeStreamDrop(resumeAt, badData, () -> retryNativeDirectInPlace(resumeAt));
                            }
                            return;
                        }
                        notifyNativeVideoError(msg, pos, dur);
                    } else if (tryNativeLiveFallback()) {
                        return;
                    } else {
                        closeNativePlayback(false);
                        web.evaluateJavascript("window.__tvNativeLiveError && __tvNativeLiveError("
                                + org.json.JSONObject.quote(msg) + ")", null);
                    }
                }

                @Override public void onPlaybackStateChanged(int state) {
                    if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                    updateNativeChrome();
                    syncNativePipAutoEnter();
                    if ("video".equals(nativeMode) && nativeVideoStarted && state == Player.STATE_BUFFERING
                            && nativePlayer != null && nativePlayer.getPlayWhenReady() && nativeIssuePauseAtMs == 0L) {
                        nativeIssuePauseAtMs = SystemClock.elapsedRealtime();
                        nativeIssuePauseNoted = false;
                    }
                    if (state == Player.STATE_READY) {
                        if ("video".equals(nativeMode)) {
                            // READY only proves that ExoPlayer can begin; it can still be waiting on
                            // the resumed byte window with no rendered/advancing frame. PLAYING below
                            // owns the established boundary used by stall recovery.
                            applyNativeStartSeekIfReady();
                            if (nativeQuietSeekHoldPlay && nativePlayer != null) {
                                nativeQuietSeekHoldPlay = false;
                                if (!nativePlayer.getPlayWhenReady()
                                        && AutoResume.shouldStartHeldPlayback(nativeUserPausedAtMs)) {
                                    nativePlayer.play();
                                }
                            }
                            if (!nativePercentResumePending) {
                                rememberNativeVideoPosition();
                                web.evaluateJavascript("window.__tvNativeVideoReady && __tvNativeVideoReady("
                                        + nativePosSecondsPrecise() + "," + nativeDurSeconds() + "," + listenerPlaybackToken + ")", null);
                            }
                        } else if ("live".equals(nativeMode)) {
                            nativeLiveStarted = true;
                            hideNativeGuidePipReveal();
                            web.evaluateJavascript("window.__tvNativeLiveReady && __tvNativeLiveReady()", null);
                        }
                    }
                    if (state == Player.STATE_READY && nativeLoading != null
                            && nativeLoading.getVisibility() == View.VISIBLE && !nativePercentResumePending
                            && !"video".equals(nativeMode)) {
                        nativeVideoUnhealthySinceMs = 0L;
                        hideNativeLoading();
                        if (!nativeGuideMode) showNativeChrome(true);
                    }
                    if (state == Player.STATE_ENDED && "video".equals(nativeMode)) {
                        if (nativePercentResumePending) return;
                        if (nativePlayer != null && (!nativePlayer.getPlayWhenReady()
                                || !AutoResume.mayReconnectWhilePaused(nativeUserPausedAtMs))) {
                            if (!AutoResume.mayReconnectWhilePaused(nativeUserPausedAtMs)) {
                                noteStayedPaused("the pipe ended and wanted to start the picture");
                            }
                            Log.w(TAG, "Native VOD ENDED while paused; keeping player, no remount");
                            return;
                        }
                        long dur = nativeDurSeconds();
                        // Always report the real clock. Forcing pos=duration after PLAYING made a
                        // mid-title remux ENDED (pause/resume) look like the movie was finished.
                        long pos = nativePosSeconds();
                        boolean midTitle = nativeVideoStarted
                                && (dur <= 0 || pos + 20 < Math.max(20L, (long) (dur * 0.85)));
                        if (midTitle && nativeAllowReconnectResume()) {
                            long resumeAt = nativeResumePositionMs();
                            Log.w(TAG, "Native VOD ENDED mid-title at " + pos + "s/" + dur
                                    + "s; remounting the same source at " + resumeAt + "ms");
                            nativeLastAutoResumeSeekMs = SystemClock.elapsedRealtime();
                            nativeBackwardTicks = 0;
                            reportNativeStreamDrop(resumeAt, false, null);
                            requestNativeVideoSeek(resumeAt, true);
                            return;
                        }
                        // Keep the final frame/native Up Next layer visible until JS either starts the
                        // next episode or closes a truly-finished title. Closing first exposes the
                        // show-details WebView and used to restart a second 10-second countdown there.
                        // Mixed-version update compatibility: a freshly-updated APK can briefly run
                        // against an older server shell that only knows __tvNativeVideoClosed.
                        String legacyNextShell = nativeHasNext
                                ? "var upNext=document.getElementById('upNext');"
                                  + "if(upNext&&upNext.classList.contains('show')){"
                                  + "var shell=document.getElementById('player');if(shell)shell.classList.add('open');"
                                  + "var loader=document.getElementById('playerLoader');if(loader)loader.classList.remove('show');}"
                                : "";
                        evalJs("window.__tvNativeVideoEnded ? __tvNativeVideoEnded("
                                + nativePosSecondsPrecise() + "," + dur + "," + listenerPlaybackToken + ") : "
                                + "(function(){"
                                + "if(window.TriboonTV&&window.TriboonTV.closeVideo)window.TriboonTV.closeVideo();"
                                + "var result=window.__tvNativeVideoClosed&&__tvNativeVideoClosed("
                                + nativePosSecondsPrecise() + "," + dur + ",true," + listenerPlaybackToken + ");"
                                + legacyNextShell
                                + "return result;})()", null);
                    } else if (state == Player.STATE_ENDED && "live".equals(nativeMode)) {
                        if (nativeLiveIsCatchup || (nativeUrl != null && nativeUrl.contains("/api/iptv/catchup-"))) {
                            closeNativePlayback(true);
                        } else if (nativePlayer != null && nativePlayer.getPlayWhenReady()) {
                            recoverNativeLivePlayback("ended");
                        }
                    }
                }

                @Override public void onTracksChanged(Tracks tracks) {
                    if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                    updateNativeChrome();
                    applyNativeFileSubtitle();
                    maybeLeaveNativeAudioDescription(tracks);
                    if (NativeAudioRescue.noPlayableAudio(tracks)) {
                        onNativeNoPlayableAudio(listenerPlayer, listenerPlaybackToken, NativeAudioRescue.unplayableAudioNames(tracks));
                    }
                }

                @Override public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
                    if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                    nativeLastPlayWhenReadyReason = reason;
                    syncNativePipAutoEnter(); // headphones pulled while loading: no other event follows
                    if ("video".equals(nativeMode) && playWhenReady && nativeVideoStarted) {
                        nativeVideoUnhealthySinceMs = 0L;
                        nativeResumeGraceUntilMs = SystemClock.elapsedRealtime() + NATIVE_VIDEO_RESUME_GRACE_MS;
                    }
                }

                // "Playing" only means READY. This is the moment the viewer sees a picture.
                @Override public void onRenderedFirstFrame() {
                    if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                    if (!"video".equals(nativeMode) || nativeHandoffAtMs <= 0L) return; // a skip renders one too
                    reportNativePlaybackIssue("trace", "first frame " + (SystemClock.elapsedRealtime() - nativeHandoffAtMs) + "ms after handoff", 0L);
                    nativeHandoffAtMs = 0L;
                }

                @Override public void onIsPlayingChanged(boolean isPlaying) {
                    if (listenerPlayer != nativePlayer || listenerPlaybackToken != nativePlaybackToken) return;
                    updateNativeChrome();
                    if ("live".equals(nativeMode)) {
                        if (isPlaying) {
                            nativeLiveUnhealthySinceMs = 0L;
                            if (nativeLivePlayingSinceMs <= 0L) nativeLivePlayingSinceMs = SystemClock.elapsedRealtime();
                            nativeLiveStarted = true;
                            scheduleNativeLiveSilentTrackCheck(listenerPlayer, listenerPlaybackToken, nativeUrl);
                        } else {
                            nativeLivePlayingSinceMs = 0L;
                        }
                    }
                    if ("video".equals(nativeMode) && isPlaying) {
                        if (nativeIssuePauseAtMs > 0L) {
                            long waited = (SystemClock.elapsedRealtime() - nativeIssuePauseAtMs) / 1000L;
                            nativeIssuePauseAtMs = 0L;
                            nativeIssuePauseNoted = false;
                            if (waited >= 2L) reportNativePlaybackIssue("buffer", "the picture waited for bytes", waited);
                        }
                        nativeSeekHoldDisplayMs = 0L;
                        nativeVideoStarted = true;
                        widenNativeReadTimeoutAfterFirstFrame();
                        nativeVideoUnhealthySinceMs = 0L;
                        nativeVideoMemoryTrimmedDuringBuffer = false;
                        if (nativeLoading != null && nativeLoading.getVisibility() == View.VISIBLE
                                && !nativePercentResumePending) {
                            hideNativeLoading();
                            if (!nativeGuideMode) showNativeChrome(true);
                        }
                        if (!nativePercentResumePending) {
                            rememberNativeVideoPosition();
                            web.evaluateJavascript("window.__tvNativeVideoPlaying && __tvNativeVideoPlaying("
                                    + nativePosSecondsPrecise() + "," + nativeDurSeconds() + "," + listenerPlaybackToken
                                    + "," + jsQuote(playStartWhy(nativeLastPlayWhenReadyReason)) + ")", null);
                        }
                    } else if ("video".equals(nativeMode) && nativeVideoStarted
                            && nativePlayer != null
                            && nativePlayer.getPlaybackState() == Player.STATE_READY
                            && !nativePlayer.getPlayWhenReady()
                            && (!nativePercentResumePending || nativeUserPausedAtMs > 0L)) {
                        markNativeUserPaused();
                        rememberNativeVideoPosition();
                        web.evaluateJavascript("window.__tvNativeVideoPaused && __tvNativeVideoPaused("
                                + nativePosSecondsPrecise() + "," + nativeDurSeconds() + "," + listenerPlaybackToken
                                + "," + jsQuote(takePauseCause()) + ")", null);
                    }
                    syncNativePipAutoEnter(); // after the "started" flags above are set
                    scheduleNativeChromeHide();
                }
            });
            }

            nativePlayerView.setPlayer(nativePlayer);
            applyNativeTrackSelectionDefaults(isLiveMode);
            nativePlayerTitle.setText(title);
            nativePlayerTitle.setVisibility(View.VISIBLE);
            if (nativeChromeTitle != null) nativeChromeTitle.setText("");
            String subline = isLiveMode ? "" : nativePlaybackSubline;
            if (nativeChromeSubline != null) {
                nativeChromeSubline.setText("");
                nativeChromeSubline.setVisibility(View.GONE);
            }
            String chromeQuality = isLiveMode ? "LIVE" : "";
            nativePlayerSubline.setText(subline);
            nativePlayerSubline.setVisibility(subline.isEmpty() ? View.GONE : View.VISIBLE);
            nativePlayerBadge.setText(chromeQuality);
            nativePlayerBadge.setVisibility(chromeQuality.isEmpty() ? View.GONE : View.VISIBLE);
            if (nativeChromeQuality != null) nativeChromeQuality.setText("");
            if (nativeGuideBtn != null) nativeGuideBtn.setVisibility(View.VISIBLE);
        if (nativeAspectBtn != null) {
            nativeAspectBtn.setVisibility("live".equals(nativeMode) ? View.VISIBLE : View.GONE);
            nativeAspectBtn.setContentDescription("Aspect ratio: " + nativeAspectLabel(nativeAspectMode));
        }
            if (nativeAboutBtn != null) nativeAboutBtn.setVisibility(isLiveMode || !nativeAboutAvailable ? View.GONE : View.VISIBLE);
            if (isLiveMode) hideNativeTitleInfo(false);
            nativeNextBtn.setVisibility(hasNext ? View.VISIBLE : View.GONE);
            nativePlayerLayer.setVisibility(View.VISIBLE);
            if (!guide && isLiveMode) {
                enterNativeFullscreenMode();
            }
            if (!guide && "video".equals(mode) && !quietSeek) {
                enterNativeFullscreenMode();
                showNativeLoading(title, backdropUrl);
            }
            if (reuseLivePlayer || reuseQuietVideo) {
                // A quiet remount (release switch, same-source recover, server restart) rebuilt the
                // player with no log at all; a "jump back" on the Shield could not be traced.
                if (reuseQuietVideo) {
                    Log.i(TAG, "Native quiet remount to " + startMs + "ms (player was at "
                            + nativePlayer.getCurrentPosition() + "ms)");
                }
                nativePlayer.stop();
                nativePlayer.clearMediaItems();
            }
            if (isLiveMode && nativePlayer != null) {
                try { nativePlayer.setVolume(1f); } catch (Throwable ignored) {}
            }
            applyNativeHttpHostHeader();
            if (startMs > 0) nativePlayer.setMediaItem(buildNativeMediaItem(), startMs);
            else nativePlayer.setMediaItem(buildNativeMediaItem());
            nativePlayer.prepare();
            // Percent-only Trakt resume must not audibly play from 0 while duration is being
            // resolved. Direct play begins after its seek; server-seek modes begin after remount.
            nativeQuietSeekHoldPlay = reuseQuietVideo && "video".equals(mode)
                    && nativeServerSeekMode() && !nativePercentResumePending;
            if (nativePercentResumePending || nativeQuietSeekHoldPlay
                    || AutoResume.keepPauseOnQuietRemount(nativeUserPausedAtMs, true)) {
                if (nativePauseCause == null) nativePauseCause = "playback is held until the picture is ready";
                nativePlayer.setPlayWhenReady(false);
            }
            else nativePlayer.play();
            if (reuseQuietVideo && "video".equals(mode) && web != null
                    && AutoResume.mayReconnectWhilePaused(nativeUserPausedAtMs)) {
                web.evaluateJavascript("window.__tvNativeVideoResuming && __tvNativeVideoResuming("
                        + nativePosSecondsPrecise() + "," + nativeDurSeconds() + "," + nativePlaybackToken
                        + "," + jsQuote("a quiet remount sent play") + ")", null);
            }
            if ("video".equals(mode) && nativeHasWyzieSubtitle && !nativeSubtitleUrl.isEmpty()) {
                disableNativeTextTracks();
                // Pause/seek remounts the same file. Clearing + refetching CC here blanks the
                // overlay and then paints the wrong cue against the new startOffset.
                if (reuseQuietVideo && keepSubtitleCues && previousSubtitleUrl.equals(nativeSubtitleUrl)) {
                    nativeSubtitleHandler.removeCallbacks(nativeSubtitleTick);
                    updateNativeSubtitleOverlay();
                    if (!nativeSubtitleCues.isEmpty()) nativeSubtitleHandler.postDelayed(nativeSubtitleTick, 250);
                } else {
                    loadNativeSubtitleOverlay(nativeSubtitleUrl);
                }
            } else {
                clearNativeSubtitleOverlay();
            }
            startNativeProgress();
            if (guide) {
                enterNativeGuideMode();
                web.evaluateJavascript("window.__tvNativeGuideEpoch && window.__tvNativeGuideEpoch("
                        + nativeGuideEpoch + ")", null);
            }
            else if (!"video".equals(mode)) showNativeChrome(true);
        } catch (Throwable e) {
            handleNativePlaybackStartFailure(e, mode, title, backdropUrl, loadingKind,
                    loadingQuality, loadingSource, loadingStartOffsetMs);
        }
    }

    private void handleNativePlaybackStartFailure(Throwable e, String mode, String title, String backdropUrl,
                                                  String loadingKind, String loadingQuality,
                                                  String loadingSource, long loadingStartOffsetMs) {
        String msg = nativeThrowableMessage(e);
        long playbackToken = nativePlaybackToken;
        Log.e(TAG, "Native playback startup failed (" + mode + "): " + msg, e);
        try {
            trimAndroidMemoryCaches(true);
        } catch (Throwable ignored) {
        }
        if ("video".equals(mode)) {
            try {
                releaseNativePlayer(false);
                buildNativePlayerLayer();
                nativeMode = "video";
                enterNativeFullscreenMode();
                showNativeLoading(title, backdropUrl);
            } catch (Throwable overlayError) {
                Log.w(TAG, "Native retry overlay failed: " + nativeThrowableMessage(overlayError));
            }
            try {
                web.evaluateJavascript("window.__tvNativeVideoError && __tvNativeVideoError("
                        + org.json.JSONObject.quote(msg) + ",0,0," + playbackToken + ")", null);
            } catch (Throwable ignored) {
            }
        } else {
            try {
                closeNativePlayback(false);
            } catch (Throwable closeError) {
                Log.w(TAG, "Native live close after startup failure ignored: " + nativeThrowableMessage(closeError));
            }
            try {
                web.evaluateJavascript("window.__tvNativeLiveError && __tvNativeLiveError("
                        + org.json.JSONObject.quote(msg) + ")", null);
            } catch (Throwable ignored) {
            }
        }
    }

    private boolean nativePlayerOpen() {
        return nativePlayerLayer != null && nativePlayerLayer.getVisibility() == View.VISIBLE;
    }

    private void showNativeChrome(boolean focusPlay) {
        if (nativeChrome == null) return;
        hideNativeLiveBannerNow();
        if (nativeTopShade != null) nativeTopShade.setVisibility(View.VISIBLE);
        if (nativeControlShade != null) nativeControlShade.setVisibility(View.VISIBLE);
        if (nativeMetaBar != null) nativeMetaBar.setVisibility(View.GONE);
        nativeChrome.setVisibility(View.VISIBLE);
        nativeTop.setVisibility(View.VISIBLE);
        // Sync seekbar, times, and play state immediately on reveal — updateNativeChrome skips
        // hidden ticks, so without this the bar opened stale until the next tick or seekbar focus.
        updateNativeChrome();
        if (nativeSeek != null && nativeSeek.getVisibility() == View.VISIBLE) {
            if (nativeSeek.getWidth() == 0) {
                nativeSeek.post(() -> {
                    if (nativeChrome != null && nativeChrome.getVisibility() == View.VISIBLE) {
                        updateNativeChrome();
                        nativeSeek.invalidate();
                    }
                });
            } else {
                nativeSeek.invalidate();
            }
        }
        setNativeSubtitleLift(true);
        updateNativeUpNextPosition();
        if (focusPlay && nativePlayBtn != null && !nativeSheetOpen()) nativePlayBtn.requestFocus();
        scheduleNativeChromeHide();
    }

    private void toggleNativeChromeByTouch() {
        if (!nativePlayerOpen()) return;
        // Tapping the PiP video while browsing the Live TV guide returns to fullscreen.
        if (nativeGuideMode) { closeNativeGuideMode(); return; }
        // A tap on the picture puts the info, subtitles, and episode sheets away.
        if (nativeSheetOpen()) { hideNativeSheet(); return; }
        if (nativeAboutOpen) { hideNativeTitleInfo(); return; }
        if (nativeEpisodeStripOpen) { closeNativeEpisodeStrip(); return; }
        if (nativeRecentBarOpen) { closeNativeRecentBar(); return; }
        if (nativeChromeShowingForBack()) hideNativeChromeNow();
        else showNativeChrome(false);
    }

    private void scheduleNativeChromeHide() {
        nativeProgress.removeCallbacks(nativeHideChrome);
        if (nativePlayer != null && nativePlayer.isPlaying()) {
            nativeProgress.postDelayed(nativeHideChrome, 4200);
        }
    }

    private final Runnable nativeHideChrome = new Runnable() {
        @Override public void run() {
            if (!nativePlayerOpen() || nativeChrome == null) return;
            if (nativeUserSeeking || nativeSheetOpen() || nativeEpisodeStripOpen || nativeAboutOpen) return;
            hideNativeChromeNow();
        }
    };

    private void hideNativeChromeNow() {
        if (nativeTopShade != null) nativeTopShade.setVisibility(View.GONE);
        if (nativeControlShade != null) nativeControlShade.setVisibility(View.GONE);
        if (nativeMetaBar != null) nativeMetaBar.setVisibility(View.GONE);
        if (nativeChrome != null) nativeChrome.setVisibility(View.GONE);
        if (nativeTop != null) nativeTop.setVisibility(View.GONE);
        parkNativeHiddenFocusOnSeek();
        setNativeSubtitleLift(false);
        updateNativeUpNextPosition();
        if (nativeSkipVisible && nativeSkipBtn != null) {
            nativeSkipBtn.requestFocus();
        }
    }

    private boolean nativeChromeShowingForBack() {
        return (nativeChrome != null && nativeChrome.getVisibility() == View.VISIBLE)
                || (nativeControlShade != null && nativeControlShade.getVisibility() == View.VISIBLE)
                || (nativeMetaBar != null && nativeMetaBar.getVisibility() == View.VISIBLE)
                || (nativeTop != null && nativeTop.getVisibility() == View.VISIBLE);
    }

    private boolean dismissNativeChromeForBack() {
        if (!nativeChromeShowingForBack()) return false;
        nativeProgress.removeCallbacks(nativeHideChrome);
        hideNativeChromeNow();
        return true;
    }

    private boolean handleNativeBackKey(KeyEvent e) {
        if (e.getAction() == KeyEvent.ACTION_DOWN) {
            if (e.getRepeatCount() == 0) nativeBackConsumedChromeDown = false;
            if (!nativeGuideMode && !nativeUpNextVisible && !nativeSheetOpen() && !nativeEpisodeStripOpen
                    && !nativeAboutOpen && !nativeSkipVisible && !nativeRecentBarOpen
                    && dismissNativeChromeForBack()) {
                nativeBackConsumedChromeDown = true;
                lastSystemBackAt = SystemClock.uptimeMillis();
            }
            return true;
        }
        if (e.getAction() == KeyEvent.ACTION_UP) {
            if (nativeBackConsumedChromeDown) {
                nativeBackConsumedChromeDown = false;
                return true;
            }
            handleSystemBack();
            return true;
        }
        return true;
    }

    private void parkNativeHiddenFocusOnSeek() {
        nativeSeekDpadMode = nativeCanSeekVod();
        nativeControlIndex = -1;
        if (nativePlayerLayer != null) nativePlayerLayer.requestFocus();
    }

    private void setNativeSubtitleLift(boolean lift) {
        if (nativePlayerView != null && nativePlayerView.getSubtitleView() != null) {
            // Keep bottomPaddingFraction fixed and adjust only bottom padding so embedded tracks
            // never double-stack fraction + dp padding into the middle of the screen.
            if (isTvDevice()) {
                nativePlayerView.getSubtitleView().setBottomPaddingFraction(0.06f);
                nativePlayerView.getSubtitleView().setPadding(0, 0, 0, lift ? dp(124) : dp(22));
            } else {
                nativePlayerView.getSubtitleView().setBottomPaddingFraction(0.04f);
                nativePlayerView.getSubtitleView().setPadding(0, 0, 0, lift ? dp(104) : dp(12));
            }
        }
        if (nativeSubtitleOverlay != null) {
            FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) nativeSubtitleOverlay.getLayoutParams();
            if (isTvDevice()) {
                lp.bottomMargin = lift ? dp(132) : dp(46);
            } else {
                lp.bottomMargin = lift ? dp(108) : dp(24);
            }
            nativeSubtitleOverlay.setLayoutParams(lp);
        }
    }

    private long nativePosSeconds() {
        return nativeDisplayPositionMs() / 1000;
    }

    // Whole seconds hide a twitch. 60:13.04 and 60:12.98 must not look like a one-second replay.
    private String nativePosSecondsPrecise() {
        return String.format(java.util.Locale.US, "%.3f", Math.max(0L, nativeDisplayPositionMs()) / 1000.0);
    }

    // A report of 0 while the movie is already deep in is a lie. Keep the last real minute.
    private String nativeSafePosPrecise() {
        long ms = nativeDisplayPositionMs();
        if (ms <= 1000L && nativeLastVideoDisplayMs > 30000L) {
            return String.format(java.util.Locale.US, "%.3f", nativeLastVideoDisplayMs / 1000.0);
        }
        return nativePosSecondsPrecise();
    }

    private long nativeDurSeconds() {
        if (nativePlayer == null) return 0;
        long d = nativeDurationMs();
        return d > 0 && d != C.TIME_UNSET ? d / 1000 : 0;
    }

    private long nativeDurationMs() {
        if (nativePlayer == null) return nativeKnownDurationMs;
        long d = nativePlayer.getDuration();
        if (nativeStartOffsetMs > 0L && nativeKnownDurationMs > 0L) return nativeKnownDurationMs;
        boolean serverSeek = nativeServerSeekMode()
                || (nativeUrl != null && nativeUrl.contains("/api/hls/"));
        long resolved = NativeDuration.resolveDurationMs(d, nativeKnownDurationMs, nativeStartOffsetMs, serverSeek, C.TIME_UNSET);
        if (resolved > 0L && resolved != d) return resolved;
        if (d > 0 && d != C.TIME_UNSET) return d;
        return nativeKnownDurationMs;
    }

    private long nativeRawPositionMs() {
        return nativePlayer == null ? 0L : Math.max(0L, nativePlayer.getCurrentPosition());
    }

    private long nativeDisplayPositionMs() {
        if (nativePlayer == null) return 0L;
        if (nativePendingServerSeekMs >= 0L && nativeServerSeekMode()) {
            return nativePendingServerSeekMs;
        }
        if (nativeSeekHoldDisplayMs > 0L && (nativeQuietSeekHoldPlay || nativePlayer.getPlaybackState() != Player.STATE_READY)) {
            return nativeSeekHoldDisplayMs;
        }
        return Math.max(0L, nativeStartOffsetMs + nativeRawPositionMs());
    }

    private void armNativeUserSeek(long targetMs) {
        nativeUserSeekTargetMs = Math.max(0L, targetMs);
        nativeUserSeekUntilMs = SystemClock.elapsedRealtime() + 20000L;
        nativeLastVideoDisplayMs = nativeUserSeekTargetMs;
        nativeBackwardTicks = 0;
    }

    private boolean nativeUserSeekLanding() {
        if (nativeUserSeekTargetMs < 0L) return false;
        boolean holdingOldClock = nativeSeekHoldDisplayMs > 0L
                && (nativeQuietSeekHoldPlay || nativePlayer == null
                || nativePlayer.getPlaybackState() != Player.STATE_READY);
        boolean arrived = !holdingOldClock
                && nativePlayer != null
                && nativePlayer.getPlaybackState() == Player.STATE_READY
                && nativePlayer.isPlaying();
        long reported = holdingOldClock ? nativeSeekHoldDisplayMs : nativeDisplayPositionMs();
        boolean ignore = SeekLanding.ignoreStaleClock(
                nativeUserSeekTargetMs, reported, SystemClock.elapsedRealtime(), nativeUserSeekUntilMs, arrived);
        if (!ignore) {
            if (arrived) nativeLastVideoDisplayMs = nativeDisplayPositionMs();
            nativeUserSeekTargetMs = -1L;
            nativeBackwardTicks = 0;
        }
        return ignore;
    }

    private void rememberNativeVideoPosition() {
        if (!"video".equals(nativeMode) || nativePlayer == null) return;
        if (nativeUserSeekLanding()) return;
        long pos = nativeDisplayPositionMs();
        if (nativeServerSeekMode() && nativeVideoStarted && nativeLastVideoDisplayMs > 0L) {
            long backwardsBy = nativeLastVideoDisplayMs - pos;
            if (backwardsBy > 5000L) {
                // A benign PTS/GOP wobble in a server-seek (remux/transcode) stream dips the reported
                // position for a SINGLE ~1s tick then recovers; a genuine segment restart stays
                // backward. Require a SMALL regression to persist across 2 consecutive ticks before
                // re-mounting, so a one-tick wobble no longer causes a visible dip-then-snap. But a
                // LARGE jump (>60s) is unambiguously a stream restart — ExoPlayer reconnected the
                // non-resumable piped stream and the server replayed from the start — so recover it on
                // the first tick, with no dwell in the previous section.
                boolean bigRestart = backwardsBy > 60000L;
                if (!bigRestart && ++nativeBackwardTicks < 2) return; // small regression — wait one more tick
                long now = SystemClock.elapsedRealtime();
                if (!AutoResume.mayReconnectWhilePaused(nativeUserPausedAtMs)) {
                    noteStayedPaused("the picture jumped and wanted to start again");
                    nativeBackwardTicks = 0;
                    return;
                }
                if ((nativeLastAutoResumeSeekMs <= 0L || now - nativeLastAutoResumeSeekMs >= 1500L)
                        && nativeAllowReconnectResume()) {
                    nativeLastAutoResumeSeekMs = now;
                    nativeBackwardTicks = 0;
                    Log.w(TAG, "Native VOD segment jumped back by " + backwardsBy + "ms"
                            + (bigRestart ? " (stream restart)" : "") + "; resuming same source at "
                            + nativeLastVideoDisplayMs + "ms");
                    requestNativeVideoSeek(nativeLastVideoDisplayMs);
                }
                return;
            }
            nativeBackwardTicks = 0; // forward / normal reading — reset the confirmation counter
        }
        if (pos > 0L) nativeLastVideoDisplayMs = pos;
    }

    private long safeNativeVideoPosSeconds(long reportedSeconds) {
        long reportedMs = Math.max(0L, reportedSeconds * 1000L);
        if (reportedMs <= 1000L && nativeLastVideoDisplayMs > 30000L) {
            return nativeLastVideoDisplayMs / 1000L;
        }
        return Math.max(0L, reportedSeconds);
    }

    private boolean nativeVodSeekable() {
        if (nativePlayer == null || "live".equals(nativeMode)) return false;
        long d = nativeDurationMs();
        return nativePlayer.isCurrentMediaItemSeekable() || (d > 0 && d != C.TIME_UNSET);
    }

    private boolean nativeServerSeekMode() {
        return "remux".equals(nativeKind) || "transcode".equals(nativeKind);
    }

    private boolean nativeCanSeekVod() {
        return nativePlayer != null && "video".equals(nativeMode)
                && (nativeVodSeekable() || nativeServerSeekMode());
    }

    private final ProgressiveSeek nativeSeekAccel = new ProgressiveSeek();

    private void nativeSeekBy(long deltaMs) {
        if (nativePlayer == null) return;
        long d = nativeDurationMs();
        if ("live".equals(nativeMode) || (!nativeVodSeekable() && !nativeServerSeekMode())) {
            showNativeChrome(false);
            return;
        }
        // Progressive seek, same curve as the web player: rapid same-direction presses grow the
        // step x1 x1 x2 x3 ... capped x8; a pause or direction flip resets to the base step.
        deltaMs = nativeSeekAccel.step(deltaMs, android.os.SystemClock.uptimeMillis());
        long target = Math.max(0, nativeDisplayPositionMs() + deltaMs);
        if (d > 0 && d != C.TIME_UNSET) target = Math.min(d, target);
        nativePendingStartFraction = 0.0;
        nativePendingStartMs = 0L;
        nativePendingStartFromFraction = false;
        nativeSeekToDisplayPosition(target);
        showNativeChrome(false);
        updateNativeChrome();
    }

    private void nativeSeekToDisplayPosition(long displayMs) {
        if (nativePlayer == null) return;
        nativeBadDataToken = -1L; // a seek clears the loader's error; it reports again if it lands on them
        long target = Math.max(0L, displayMs);
        long d = nativeDurationMs();
        if (d > 0 && d != C.TIME_UNSET) target = Math.min(d, target);
        armNativeUserSeek(target);
        if (nativeServerSeekMode()) {
            nativePendingServerSeekMs = target;
            nativeSeekHandler.removeCallbacks(nativeServerSeekFlush);
            nativeSeekHandler.postDelayed(nativeServerSeekFlush, NATIVE_SERVER_SEEK_DEBOUNCE_MS);
            return;
        }
        nativePlayer.seekTo(Math.max(0L, target - nativeStartOffsetMs));
    }

    // Freshest resume position at a drop: the LIVE displayed position (current to the millisecond)
    // beats the 1s-sampled nativeLastVideoDisplayMs, cutting up to ~1s of backward hop on a reconnect.
    // Guarded by the last confirmed sample so a transient 0/dip can never resume BEHIND where we were.
    private long nativeResumePositionMs() {
        if (nativeUserSeekTargetMs >= 0L && SystemClock.elapsedRealtime() <= nativeUserSeekUntilMs) {
            return nativeUserSeekTargetMs;
        }
        long live = nativeDisplayPositionMs();
        return live > 0L ? Math.max(live, nativeLastVideoDisplayMs) : nativeLastVideoDisplayMs;
    }

    private void markNativeUserPaused() {
        nativeUserPausedAtMs = SystemClock.elapsedRealtime();
        nativeStayedPausedNoted = false;
    }

    // One line per pause. A dropped line must not fill the log while the picture stays still.
    private void noteStayedPaused(String why) {
        if (nativeStayedPausedNoted || web == null) return;
        nativeStayedPausedNoted = true;
        reportNativePlaybackIssue("trace", "stayed paused — " + (why == null ? "the player wanted to start" : why),
                Math.max(0L, nativePosSeconds()));
    }

    // A quiet remount and a percent resume hold play off, then press Play when ready.
    // The on-screen button still says Pause during that wait. Honor it.
    private boolean nativeHoldWillAutoPlay() {
        return AutoResume.shouldStartHeldPlayback(nativeUserPausedAtMs)
                && (nativeQuietSeekHoldPlay || nativePercentResumePending);
    }

    private void nativeUserPause() { nativeUserPause("the pause button"); }

    private void nativeUserPause(String cause) {
        nativePauseCause = cause;
        markNativeUserPaused();
        nativeQuietSeekHoldPlay = false;
        clearNativePipAutoEnter();
        if (nativePlayer != null) nativePlayer.pause();
    }

    private static String jsQuote(String s) {
        if (s == null || s.isEmpty()) return "''";
        return org.json.JSONObject.quote(s)
                .replace("\u2028", "\\u2028")
                .replace("\u2029", "\\u2029");
    }

    // Our own pause calls set nativePauseCause. Anything else uses ExoPlayer's reason,
    // so a notification is not written down as the pause button.
    private String takePauseCause() {
        String cause = nativePauseCause;
        nativePauseCause = null;
        if (cause != null && !cause.isEmpty()) return cause;
        switch (nativeLastPlayWhenReadyReason) {
            case Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS:
                return "another sound took the audio";
            case Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY:
                return "the headphones came unplugged";
            case Player.PLAY_WHEN_READY_CHANGE_REASON_REMOTE:
                return "a remote command stopped the picture";
            case Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM:
                return "the file ended";
            case Player.PLAY_WHEN_READY_CHANGE_REASON_SUPPRESSED_TOO_LONG:
                return "playback was held too long";
            case Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST:
                return "the player was told to stop";
            default:
                return "the player stopped";
        }
    }

    private static String playStartWhy(int reason) {
        switch (reason) {
            case Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS:
                return "the sound came back";
            case Player.PLAY_WHEN_READY_CHANGE_REASON_REMOTE:
                return "a remote command started the picture";
            case Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST:
                return "play was requested";
            default:
                return "the picture started";
        }
    }

    // playWhenReady, not isPlaying(): a remux remount has playWhenReady=false and isPlaying=false.
    // Treating that as "paused" turns the next Play into a second remount (two 4K pipes).
    private boolean nativeWantsPause() {
        return nativePlayer != null
                && nativePlayer.getPlayWhenReady()
                && nativePlayer.getPlaybackState() != Player.STATE_IDLE
                && nativePlayer.getPlaybackState() != Player.STATE_ENDED;
    }

    private void nativeTogglePlayPause() {
        if (nativePlayer == null) return;
        if (nativeWantsPause() || nativeHoldWillAutoPlay()) nativeUserPause();
        else resumeNativeVideoInPlace();
    }

    private void resumeNativeVideoInPlace() {
        if (nativePlayer == null) return;
        String resumeWhy = nativeResumeCause != null && !nativeResumeCause.isEmpty()
                ? nativeResumeCause : "the play button";
        nativeResumeCause = null;
        boolean remux = nativeServerSeekMode();
        // Dedicated Play / lock-screen Play (not toggle) used to remount again while the first
        // remux pipe was still coming up — two 4K buffers, spinner or a dead app.
        if ("video".equals(nativeMode) && remux && !nativePlayer.getPlayWhenReady()
                && nativeUserPausedAtMs <= 0L
                && (nativeQuietSeekHoldPlay || nativeResumeGraceUntilMs > SystemClock.elapsedRealtime())) {
            return;
        }
        hideNativeLoading();
        if (nativePlayerOpen() && !nativeProgressRunning) startNativeProgress();
        nativeVideoErrorNotified = false;
        nativeVideoUnhealthySinceMs = 0L;
        long now = SystemClock.elapsedRealtime();
        int state = nativePlayer.getPlaybackState();
        long pausedForMs = nativeUserPausedAtMs > 0L ? now - nativeUserPausedAtMs : 0L;
        boolean remuxNeedsRebuild = remux && "video".equals(nativeMode)
                && (state == Player.STATE_IDLE || state == Player.STATE_ENDED
                || pausedForMs >= NATIVE_LONG_PAUSE_REMOUNT_MS
                || !nativeRemuxBufferLooksLive());
        // A remount needs the 20s ffmpeg grace. In-place remux Play must not — that long
        // grace is what froze Pause → Play on a leftover that never started.
        nativeResumeGraceUntilMs = now + (remuxNeedsRebuild
                ? NATIVE_VIDEO_REMUX_RESUME_GRACE_MS
                : NATIVE_VIDEO_RESUME_GRACE_MS);
        // User hit Play — recovery must be allowed even if PLAYING never fires on a dead pipe.
        if (web != null) {
            web.evaluateJavascript("window.__tvNativeVideoResuming && __tvNativeVideoResuming("
                    + nativePosSecondsPrecise() + "," + nativeDurSeconds() + "," + nativePlaybackToken
                    + "," + jsQuote(resumeWhy) + ")", null);
        }
        if ("video".equals(nativeMode) && (state == Player.STATE_IDLE || state == Player.STATE_ENDED)) {
            long at = nativeResumePositionMs();
            nativeUserPausedAtMs = 0L;
            if (nativeServerSeekMode()) {
                remountNativeRemuxAtResume();
                return;
            }
            retryNativeDirectInPlace(at);
            nativePlayer.play();
            return;
        }
        if ("video".equals(nativeMode) && remux) {
            if (remuxNeedsRebuild) {
                remountNativeRemuxAtResume();
                return;
            }
            long inPlaceResumeMs = nativeLikelyHeavyVod()
                    ? NATIVE_HEAVY_REMUX_INPLACE_RESUME_MS
                    : NATIVE_REMUX_INPLACE_RESUME_MS;
            nativeUserPausedAtMs = 0L;
            nativeResumeGraceUntilMs = now + inPlaceResumeMs;
            nativeSeekHandler.removeCallbacks(nativeRemuxInPlaceResumeCheck);
        if (nativeAudioResetRunnable != null) {
            nativeSeekHandler.removeCallbacks(nativeAudioResetRunnable);
            nativeAudioResetRunnable = null;
        }
        nativeStuckClockAttempts = 0;
            nativePlayer.play();
            nativeSeekHandler.postDelayed(nativeRemuxInPlaceResumeCheck, inPlaceResumeMs);
            return;
        }
        nativeUserPausedAtMs = 0L;
        nativePlayer.play();
    }

    private boolean nativeRemuxBufferLooksLive() {
        if (nativePlayer == null) return false;
        int state = nativePlayer.getPlaybackState();
        if (state == Player.STATE_IDLE || state == Player.STATE_ENDED) return false;
        long pos = nativePlayer.getCurrentPosition();
        long buf = nativePlayer.getBufferedPosition();
        if (pos == C.TIME_UNSET) return false;
        if (buf == C.TIME_UNSET) return state == Player.STATE_READY || state == Player.STATE_BUFFERING;
        return buf > pos + 400L;
    }

    private void remountNativeRemuxAtResume() {
        if (nativePlayer == null) return;
        nativeSeekHandler.removeCallbacks(nativeRemuxInPlaceResumeCheck);
        if (nativeAudioResetRunnable != null) {
            nativeSeekHandler.removeCallbacks(nativeAudioResetRunnable);
            nativeAudioResetRunnable = null;
        }
        nativeStuckClockAttempts = 0;
        nativeUserPausedAtMs = 0L;
        nativePauseCause = "a reconnect is rebuilding the picture";
        nativePlayer.setPlayWhenReady(false);
        requestNativeVideoSeek(nativeResumePositionMs(), true);
    }

    private void checkNativeRemuxInPlaceResume() {
        if (nativePlayer == null || !"video".equals(nativeMode) || !nativeServerSeekMode()) return;
        if (!nativePlayer.getPlayWhenReady()) return;
        if (nativePlayer.isPlaying()) return;
        remountNativeRemuxAtResume();
    }

    // Counted by web toward switching release. A reconnect after the viewer's own pause is not a
    // failure of this file, so it never gets here.
    // retry runs unless web answers that a switch is under way: reopening the file then only took the
    // lines the replacement release needed. No answer in time means retry, as a stuck page always did.
    // 750ms was too short for a busy box: S08E17 reopened the bad file and the switch took 17s.
    private void reportNativeStreamDrop(long displayMs, boolean badData, Runnable retry) {
        if (web == null || !AutoResume.mayReconnectWhilePaused(nativeUserPausedAtMs)) {
            if (retry != null) retry.run();
            return;
        }
        String pos = String.format(java.util.Locale.US, "%.3f", Math.max(0L, displayMs) / 1000.0);
        long token = nativePlaybackToken;
        boolean[] answered = { false };
        ValueCallback<String> carryOn = (value) -> {
            if (answered[0]) return;
            answered[0] = true;
            if (retry == null || "true".equals(value) || token != nativePlaybackToken) return;
            retry.run();
        };
        web.evaluateJavascript("window.__tvNativeStreamDropped && __tvNativeStreamDropped("
                + pos + "," + token + "," + badData + ")", carryOn);
        if (retry != null) web.postDelayed(() -> {
            if (!answered[0]) reportNativePlaybackIssue("drop", "the page gave no answer for 2.5s; reopening this file", 0L);
            carryOn.onReceiveValue(null);
        }, 2500L);
    }

    private void retryNativeDirectInPlace(long displayMs) {
        if (nativePlayer == null || !"video".equals(nativeMode)) return;
        hideNativeLoading();
        nativeVideoUnhealthySinceMs = 0L;
        nativeBadDataToken = -1L;
        nativeResumeGraceUntilMs = SystemClock.elapsedRealtime() + NATIVE_VIDEO_RESUME_GRACE_MS;
        Log.w(TAG, "Native VOD direct stream dropped; retrying in place at " + displayMs + "ms");
        androidx.media3.common.MediaItem item = nativePlayer.getCurrentMediaItem();
        long at = Math.max(0L, displayMs - nativeStartOffsetMs);
        nativePlayer.stop();
        nativePlayer.clearMediaItems();
        if (item != null) nativePlayer.setMediaItem(item, at);
        nativePlayer.prepare();
        if (nativePlayer.getPlayWhenReady()) nativePlayer.play();
    }

    private void requestNativeVideoSeek(long displayMs) { requestNativeVideoSeek(displayMs, false, false); }
    private void requestNativeVideoSeek(long displayMs, boolean resume) { requestNativeVideoSeek(displayMs, resume, false); }
    private void requestNativeVideoSeek(long displayMs, boolean resume, boolean percentResume) {
        if (web == null || !"video".equals(nativeMode)) return;
        nativeVideoUnhealthySinceMs = 0L;
        nativeVideoErrorNotified = false;
        nativeSubtitleSlipMs = 0L;
        nativeSubtitleShownMs = Math.max(0L, displayMs);
        nativeSubtitleShownWallMs = SystemClock.elapsedRealtime();
        nativeResumeGraceUntilMs = SystemClock.elapsedRealtime()
                + (nativeServerSeekMode() ? NATIVE_VIDEO_REMUX_RESUME_GRACE_MS : NATIVE_VIDEO_RESUME_GRACE_MS);
        String resumeWhy = resume ? "a reconnect moved the picture" : "a skip moved the picture";
        web.evaluateJavascript("window.__tvNativeVideoResuming && __tvNativeVideoResuming("
                + nativePosSecondsPrecise() + "," + nativeDurSeconds() + "," + nativePlaybackToken
                + "," + jsQuote(resumeWhy) + ")", null);
        // Pass FRACTIONAL seconds (ms precision): the server -ss and the &start= URL both accept a
        // fractional start, so a resume no longer floors to the whole second (was up to ~1s backward).
        // Transcode (accurate -ss) becomes frame-exact; `resume` (a reconnect, not a user seek) tells the
        // web layer to keyframe-align the remux + forward-skip so the drop never shows a backward replay.
        String pos = String.format(java.util.Locale.US, "%.3f", Math.max(0L, displayMs) / 1000.0);
        long playbackToken = nativePlaybackToken;
        web.evaluateJavascript("window.__tvNativeVideoSeek && window.__tvNativeVideoSeek("
                + pos + "," + nativeDurSeconds() + "," + (resume ? "true" : "false")
                + "," + playbackToken + "," + (percentResume ? "true" : "false") + ")", null);
    }

    private void resolveNativePercentStartIfKnown() {
        if (nativePendingStartFraction <= 0.0 || nativePendingStartMs > 0L
                || nativePlayer == null || !"video".equals(nativeMode)) return;
        if (nativeDisplayPositionMs() > 30_000L) {
            nativePendingStartFraction = 0.0;
            return;
        }
        boolean serverSeek = nativeServerSeekMode()
                || (nativeUrl != null && nativeUrl.contains("/api/hls/"));
        long d = serverSeek ? nativeKnownDurationMs : nativeDurationMs();
        if (d < 30_000L || d == C.TIME_UNSET) return;
        long target = Math.max(0L, Math.round(d * nativePendingStartFraction));
        if (target <= 0L) return;
        nativePendingStartFraction = 0.0;
        nativePendingStartMs = target;
        nativePendingStartFromFraction = true;
        nativePercentResumePending = true;
    }

    private void completeNativePercentResume() {
        if (!nativePercentResumePending) return;
        nativePercentResumePending = false;
        nativePercentResumeArmedAtMs = 0L;
        if (nativePlayer != null && nativePlayer.isPlaying()) {
            // Direct percent-resume may already be playing at the resolved target when the 1s
            // progress tick clears the pending flag. onIsPlayingChanged(true) will not fire twice,
            // so commit that real-playing boundary here instead of leaving the loader/JS state stuck.
            nativeVideoStarted = true;
            widenNativeReadTimeoutAfterFirstFrame();
            nativeVideoUnhealthySinceMs = 0L;
            nativeVideoMemoryTrimmedDuringBuffer = false;
            hideNativeLoading();
            if (!nativeGuideMode) showNativeChrome(true);
            rememberNativeVideoPosition();
            web.evaluateJavascript("window.__tvNativeVideoPlaying && __tvNativeVideoPlaying("
                    + nativePosSecondsPrecise() + "," + nativeDurSeconds() + "," + nativePlaybackToken + ")", null);
        } else if (nativePlayer != null && !nativePlayer.getPlayWhenReady()
                && AutoResume.shouldStartHeldPlayback(nativeUserPausedAtMs)) {
            // The eventual onIsPlayingChanged(true) callback owns the boundary in this path.
            nativePlayer.play();
        }
    }

    private void applyNativeStartSeekIfReady() {
        if (nativePlayer == null || !"video".equals(nativeMode)) return;
        resolveNativePercentStartIfKnown();
        if (nativePendingStartMs <= 0L) {
            // A percent-resume remux/transcode has already been replaced with a server-seek URL.
            // Keep startup progress hidden until that replacement itself reaches READY.
            if (nativePercentResumePending && nativePendingStartFraction <= 0.0
                    && nativeStartOffsetMs > 0L && nativePlayer.getPlaybackState() == Player.STATE_READY) {
                completeNativePercentResume();
            } else if (nativePercentResumePending && nativePendingStartFraction > 0.0
                    && nativePercentResumeArmedAtMs > 0L
                    && nativePlayer.getPlaybackState() == Player.STATE_READY
                    && SystemClock.elapsedRealtime() - nativePercentResumeArmedAtMs >= 6000L) {
                // Bounded 6s veil fallback when container/stream reports C.TIME_UNSET so playback is
                // never hidden forever — keep nativePendingStartFraction armed so a late duration
                // probe (updateNativeVideoDuration) can still seek to the resume point.
                completeNativePercentResume();
            }
            return;
        }
        if (nativePlayer.getPlaybackState() != Player.STATE_READY || !nativeVodSeekable()) return;
        long target = nativePendingStartMs;
        boolean serverSeek = nativeServerSeekMode()
                || (nativeUrl != null && nativeUrl.contains("/api/hls/"));
        long d = nativeDurationMs();
        if (NativeDuration.shouldWaitForRealDuration(d, target, serverSeek, C.TIME_UNSET)) return;
        if (!serverSeek && d > 0 && d != C.TIME_UNSET) target = Math.min(d, target);
        long current = nativeDisplayPositionMs();
        if (current >= Math.max(0L, target - 3000L)) {
            nativePendingStartMs = 0L;
            nativePendingStartFromFraction = false;
            nativeStartSeekIssuedAtMs = 0L;
            completeNativePercentResume();
            return;
        }
        long now = SystemClock.elapsedRealtime();
        if (nativeStartSeekIssuedAtMs > 0L && now - nativeStartSeekIssuedAtMs < 1200L) return;
        nativeStartSeekIssuedAtMs = now;
        if (nativeServerSeekMode() && nativePercentResumePending) {
            // Piped remux/transcode media cannot seek inside the current stream. Consume the
            // percentage exactly once, then ask the token-guarded web bridge to remount at seconds.
            nativePendingStartMs = 0L;
            nativePendingStartFromFraction = false;
            requestNativeVideoSeek(target, false, true);
            return;
        }
        nativePendingStartFromFraction = false;
        nativeSeekToDisplayPosition(target);
        if (nativePercentResumePending && nativePlayer != null && !nativePlayer.getPlayWhenReady()
                && AutoResume.shouldStartHeldPlayback(nativeUserPausedAtMs)) nativePlayer.play();
        updateNativeChrome();
    }

    private String lastNativeToastText = "";
    private long lastNativeToastAtMs = 0L;

    private String cleanNativeToastText(String raw) {
        if (raw == null) return "";
        String s = raw.replaceAll("\\s+", " ").trim();
        if (s.isEmpty()) return "";
        if (s.matches("(?i)^(AbortError\\b|The (user )?(aborted|operation was aborted)|cancel+ed\\b).*")) return "";
        s = s.replaceAll("(?i)https?://\\S+", "").replaceAll("\\s+", " ").trim();
        s = s.replaceAll("(?i)^(?:java\\.lang\\.|androidx\\.media3\\.|com\\.google\\.android\\.exoplayer2\\.)\\S+:\\s*", "").trim();
        if (s.matches("(?i).*(?:failed to fetch|econnrefused|enotfound|etimedout|unknownhostexception|sockettimeoutexception).*")) {
            return "Could not reach the server. Check your connection.";
        }
        if (s.matches("(?i).*(?:exoplaybackexception|mediacodec|error_code_).*")) {
            return "Playback could not start — try another source.";
        }
        if (s.length() > 140) s = s.substring(0, 137).trim() + "…";
        return s;
    }

    private void showNativePlayerToast(String message) {
        if (nativePlayerLayer == null) return;
        String clean = cleanNativeToastText(message);
        if (clean.isEmpty()) return;
        long now = android.os.SystemClock.elapsedRealtime();
        if (clean.equals(lastNativeToastText) && (now - lastNativeToastAtMs) < 2500L) return;
        lastNativeToastText = clean;
        lastNativeToastAtMs = now;
        if (nativeToastView == null) {
            nativeToastView = new TextView(this);
            nativeToastView.setTextColor(0xFFF3EFF7);
            nativeToastView.setTextSize(14);
            nativeToastView.setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL);
            nativeToastView.setMaxLines(2);
            nativeToastView.setEllipsize(android.text.TextUtils.TruncateAt.END);
            nativeToastView.setMaxWidth(dp(480));
            nativeToastView.setPadding(dp(18), dp(11), dp(18), dp(11));
            android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
            bg.setColor(0xEB14161B);
            bg.setCornerRadius(dp(8));
            bg.setStroke(dp(1), 0x26FFFFFF);
            nativeToastView.setBackground(bg);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                    android.view.Gravity.BOTTOM | android.view.Gravity.CENTER_HORIZONTAL);
            lp.bottomMargin = dp(40);
            nativePlayerLayer.addView(nativeToastView, lp);
        }
        boolean isErr = clean.toLowerCase(java.util.Locale.US).matches(".*\\b(failed|error|could not|couldn't|blocked|lost|expired)\\b.*");
        android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setColor(0xEB14161B);
        bg.setCornerRadius(dp(8));
        bg.setStroke(dp(1), isErr ? 0x55E86B74 : 0x26FFFFFF);
        nativeToastView.setBackground(bg);
        nativeToastView.setText(clean);
        nativeToastView.setVisibility(View.VISIBLE);
        nativeToastView.bringToFront();
        nativeToastHandler.removeCallbacks(nativeHideToast);
        nativeToastHandler.postDelayed(nativeHideToast, isErr ? 3600L : 2400L);
    }

    private void zapNativeLiveChannel(int dir) {
        if (!"live".equals(nativeMode) || nativeGuideMode || nativeSheetOpen() || web == null) return;
        cancelNativeRightHold();
        closeNativeRecentBar();
        showNativeChrome(false);
        web.evaluateJavascript("window.__tvNativeLiveZap && window.__tvNativeLiveZap("
                + (dir >= 0 ? 1 : -1) + ")", null);
    }

    private void cancelNativeRightHold() {
        nativeToastHandler.removeCallbacks(nativeRightHoldRunnable);
        nativeRightDown = false;
        nativeRightHoldTriggered = false;
    }

    private void switchNativePreviousLiveChannel() {
        if (!"live".equals(nativeMode) || nativeGuideMode || nativeSheetOpen() || web == null) return;
        closeNativeRecentBar();
        showNativeChrome(false);
        web.evaluateJavascript("window.__tvNativeLivePrev && window.__tvNativeLivePrev()", null);
    }

    private void closeNativeRecentBar() {
        nativeRecentBarOpen = false;
        nativeRecentChannelIdxs.clear();
        nativeRecentChannelChids.clear();
        if (nativeRecentRow != null) nativeRecentRow.removeAllViews();
        if (nativeRecentBar != null) nativeRecentBar.setVisibility(View.GONE);
    }

    private void styleNativeRecentTree(View node, boolean focused) {
        if (node == null) return;
        Object tag = node.getTag();
        if ("logoBox".equals(tag)) {
            GradientDrawable lbg = new GradientDrawable();
            lbg.setColor(focused ? 0x1A14161A : 0x16EDEFF3);
            lbg.setCornerRadius(dp(6));
            node.setBackground(lbg);
        } else if (node instanceof TextView) {
            TextView tv = (TextView) node;
            if ("sub".equals(tag)) {
                tv.setTextColor(focused ? 0xB314161A : 0x99EDEFF3);
            } else if ("mono".equals(tag)) {
                tv.setTextColor(focused ? 0xFF14161A : 0xCCEDEFF3);
            } else {
                tv.setTextColor(focused ? 0xFF14161A : 0xFFEDEFF3);
            }
        }
        if (node instanceof ViewGroup) {
            ViewGroup vg = (ViewGroup) node;
            for (int c = 0; c < vg.getChildCount(); c++) {
                styleNativeRecentTree(vg.getChildAt(c), focused);
            }
        }
    }

    private void focusNativeRecentCard(int idx) {
        if (nativeRecentRow == null || nativeRecentRow.getChildCount() == 0) return;
        int count = nativeRecentRow.getChildCount();
        nativeRecentFocusIdx = Math.max(0, Math.min(count - 1, idx));
        for (int i = 0; i < count; i++) {
            View card = nativeRecentRow.getChildAt(i);
            boolean focused = i == nativeRecentFocusIdx;
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(focused ? 0xFFEDEFF3 : 0xEB14161C);
            bg.setCornerRadius(dp(8));
            card.setBackground(bg);
            styleNativeRecentTree(card, focused);
        }
    }

    private void selectNativeRecentChannel(int idx) {
        if (idx < 0 || idx >= nativeRecentChannelIdxs.size() || web == null) {
            closeNativeRecentBar();
            return;
        }
        int chIdx = nativeRecentChannelIdxs.get(idx);
        String chId = idx < nativeRecentChannelChids.size() ? nativeRecentChannelChids.get(idx) : "";
        closeNativeRecentBar();
        evalJs("window.__tvNativeLiveSelect && window.__tvNativeLiveSelect(" + chIdx + ", " + org.json.JSONObject.quote(chId != null ? chId : "") + ")", null);
    }

    private void openNativeRecentChannels() {
        if (!"live".equals(nativeMode) || nativeGuideMode || nativeSheetOpen() || web == null || nativePlayerLayer == null) return;
        web.evaluateJavascript("window.__tvNativeLiveRecentList ? window.__tvNativeLiveRecentList() : '[]'", raw -> {
            if (!"live".equals(nativeMode) || nativeGuideMode || nativePlayerLayer == null) return;
            try {
                if (raw == null || "null".equals(raw)) {
                    showNativePlayerToast("No recent channels yet");
                    return;
                }
                Object decoded = new org.json.JSONTokener(raw).nextValue();
                String jsonStr = decoded instanceof String ? (String) decoded : raw;
                org.json.JSONArray arr = new org.json.JSONArray(jsonStr);
                if (arr.length() == 0) {
                    showNativePlayerToast("No recent channels yet");
                    return;
                }
                if (nativeRecentBar == null) {
                    nativeRecentBar = new LinearLayout(this);
                    nativeRecentBar.setOrientation(LinearLayout.VERTICAL);
                    nativeRecentBar.setPadding(dp(34), dp(18), dp(34), dp(22));
                    GradientDrawable shade = new GradientDrawable(
                            GradientDrawable.Orientation.TOP_BOTTOM,
                            new int[]{0x000A0C10, 0xEB0A0C10, 0xFA0A0C10});
                    nativeRecentBar.setBackground(shade);
                    TextView header = new TextView(this);
                    header.setText("Recent channels");
                    header.setTextColor(0xB8EDEFF3);
                    header.setTextSize(13);
                    header.setTypeface(Typeface.SANS_SERIF, Typeface.BOLD);
                    header.setPadding(dp(2), 0, dp(2), dp(10));
                    nativeRecentBar.addView(header);
                    nativeRecentRow = new LinearLayout(this);
                    nativeRecentRow.setOrientation(LinearLayout.HORIZONTAL);
                    nativeRecentBar.addView(nativeRecentRow, new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
                    FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                            Gravity.BOTTOM);
                    nativePlayerLayer.addView(nativeRecentBar, lp);
                }
                nativeRecentRow.removeAllViews();
                nativeRecentChannelIdxs.clear();
                nativeRecentChannelChids.clear();
                int limit = Math.min(4, arr.length());
                for (int i = 0; i < limit; i++) {
                    org.json.JSONObject obj = arr.optJSONObject(i);
                    if (obj == null || !obj.has("idx")) continue;
                    int chIdx = obj.optInt("idx", -1);
                    if (chIdx < 0) continue;
                    String chId = obj.optString("chid", "");
                    String chName = obj.optString("name", "Live TV");
                    String chLogo = obj.optString("logo", "");
                    String chEpg = obj.optString("epg", "");
                    String chGroup = obj.optString("group", "Live TV");
                    String subText = !chEpg.isEmpty() ? chEpg : chGroup;
                    int cardIndex = nativeRecentChannelIdxs.size();
                    nativeRecentChannelIdxs.add(chIdx);
                    nativeRecentChannelChids.add(chId);

                    LinearLayout card = new LinearLayout(this);
                    card.setOrientation(LinearLayout.HORIZONTAL);
                    card.setGravity(Gravity.CENTER_VERTICAL);
                    card.setClipChildren(true);
                    card.setClipToPadding(true);
                    card.setPadding(dp(12), dp(10), dp(14), dp(10));
                    card.setClickable(true);
                    card.setOnClickListener(v -> selectNativeRecentChannel(cardIndex));

                    FrameLayout logoBox = new FrameLayout(this);
                    logoBox.setTag("logoBox");
                    TextView mono = new TextView(this);
                    mono.setTag("mono");
                    String cleanName = chName.trim();
                    mono.setText(cleanName.length() >= 2 ? cleanName.substring(0, 2).toUpperCase(Locale.US) : (cleanName.isEmpty() ? "TV" : cleanName.toUpperCase(Locale.US)));
                    mono.setTextSize(12);
                    mono.setTypeface(Typeface.SANS_SERIF, Typeface.BOLD);
                    mono.setGravity(Gravity.CENTER);
                    logoBox.addView(mono, new FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

                    ImageView logoImg = new ImageView(this);
                    logoImg.setScaleType(ImageView.ScaleType.FIT_CENTER);
                    logoImg.setPadding(dp(4), dp(4), dp(4), dp(4));
                    logoBox.addView(logoImg, new FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                    if (!chLogo.isEmpty()) loadNativeLogo(logoImg, chLogo, mono);
                    card.addView(logoBox, new LinearLayout.LayoutParams(dp(40), dp(40)));

                    LinearLayout textCol = new LinearLayout(this);
                    textCol.setOrientation(LinearLayout.VERTICAL);
                    textCol.setClipChildren(true);
                    textCol.setClipToPadding(true);
                    textCol.setPadding(dp(12), 0, 0, 0);

                    TextView title = new TextView(this);
                    title.setTag("title");
                    title.setText(chName);
                    title.setSingleLine(true);
                    title.setMaxLines(1);
                    title.setEllipsize(android.text.TextUtils.TruncateAt.END);
                    title.setTextSize(14);
                    title.setTypeface(Typeface.SANS_SERIF, Typeface.BOLD);
                    textCol.addView(title, new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

                    TextView sub = new TextView(this);
                    sub.setTag("sub");
                    sub.setText(subText);
                    sub.setSingleLine(true);
                    sub.setMaxLines(1);
                    sub.setEllipsize(android.text.TextUtils.TruncateAt.END);
                    sub.setTextSize(12);
                    sub.setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL);
                    sub.setPadding(0, dp(2), 0, 0);
                    textCol.addView(sub, new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

                    card.addView(textCol, new LinearLayout.LayoutParams(
                            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                    LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
                            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
                    if (cardIndex > 0) clp.leftMargin = dp(10);
                    nativeRecentRow.addView(card, clp);
                }
                if (nativeRecentChannelIdxs.isEmpty()) {
                    showNativePlayerToast("No recent channels yet");
                    return;
                }
                hideNativeLiveBannerNow();
                showNativeChrome(false);
                nativeRecentBarOpen = true;
                nativeRecentBar.setVisibility(View.VISIBLE);
                nativeRecentBar.bringToFront();
                focusNativeRecentCard(0);
            } catch (Exception ignored) {
                showNativePlayerToast("No recent channels yet");
            }
        });
    }

    private boolean handleNativeRecentKey(KeyEvent e) {
        if (!nativeRecentBarOpen) return false;
        int code = e.getKeyCode();
        if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_ESCAPE || code == KeyEvent.KEYCODE_DPAD_UP) {
            if (e.getAction() == KeyEvent.ACTION_UP) closeNativeRecentBar();
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT) {
            if (e.getAction() == KeyEvent.ACTION_DOWN) {
                focusNativeRecentCard(nativeRecentFocusIdx + (code == KeyEvent.KEYCODE_DPAD_RIGHT ? 1 : -1));
            }
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER || code == KeyEvent.KEYCODE_BUTTON_A) {
            if (e.getAction() == KeyEvent.ACTION_UP) selectNativeRecentChannel(nativeRecentFocusIdx);
            return true;
        }
        return code == KeyEvent.KEYCODE_DPAD_DOWN;
    }

    private String nativeAspectLabel(int mode) {
        switch (mode) {
            case 1: return "FILL";
            case 2: return "16:9";
            case 3: return "4:3";
            default: return "FIT";
        }
    }

    private void applyNativeAspectMode(int mode, boolean silent) {
        nativeAspectMode = ((mode % 4) + 4) % 4;
        showNativeAspect();
        if (nativeAspectBtn != null) {
            nativeAspectBtn.setContentDescription("Aspect ratio: " + nativeAspectLabel(nativeAspectMode));
        }
        try {
            getSharedPreferences("triboon_player", MODE_PRIVATE).edit().putInt("aspect_mode", nativeAspectMode).apply();
        } catch (Exception ignored) {}
        if (!silent) showNativePlayerToast("Aspect: " + nativeAspectLabel(nativeAspectMode));
    }

    // The saved picture size belongs to Live TV, the only place with a button for it. Movies and
    // episodes always keep their own shape: a channel set to 16:9 must not stretch a wide film.
    private void showNativeAspect() {
        int mode = "live".equals(nativeMode) ? nativeAspectMode : 0;
        if (nativePlayerView != null) {
            View frame = nativePlayerView.findViewById(androidx.media3.ui.R.id.exo_content_frame);
            if (mode == 1) {
                nativePlayerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_ZOOM);
            } else if (mode == 2) {
                nativePlayerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FILL);
            } else if (mode == 3) {
                nativePlayerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
                if (frame instanceof AspectRatioFrameLayout) {
                    ((AspectRatioFrameLayout) frame).setAspectRatio(4f / 3f);
                }
            } else {
                nativePlayerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
                if (frame instanceof AspectRatioFrameLayout && nativePlayer != null) {
                    androidx.media3.common.VideoSize vs = nativePlayer.getVideoSize();
                    if (vs.width > 0 && vs.height > 0) {
                        ((AspectRatioFrameLayout) frame).setAspectRatio((vs.width * vs.pixelWidthHeightRatio) / (float) vs.height);
                    }
                }
            }
        }
    }

    private void cycleNativeAspectMode() {
        applyNativeAspectMode((nativeAspectMode + 1) % 4, false);
        scheduleNativeChromeHide();
    }

    private void applyNativeAutoFrameRate() {
        if (nativePlayer == null) return;
        try {
            nativePlayer.setVideoChangeFrameRateStrategy(
                    nativeAutoFrameRate
                            ? C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_ONLY_IF_SEAMLESS
                            : C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_OFF
            );
        } catch (Throwable ignored) {}
    }

    private void hideNativeLiveBannerNow() {
        nativeToastHandler.removeCallbacks(nativeHideLiveBanner);
        if (nativeLiveBanner != null) nativeLiveBanner.setVisibility(View.GONE);
    }

    private void hideNativeLiveDigitsNow() {
        nativeToastHandler.removeCallbacks(nativeHideDigitOverlay);
        if (nativeDigitOverlay != null) nativeDigitOverlay.setVisibility(View.GONE);
    }

    private String currentNativeTechBadge() {
        if (nativePlayer == null) return "";
        try {
            androidx.media3.common.Format vf = nativePlayer.getVideoFormat();
            androidx.media3.common.Format af = nativePlayer.getAudioFormat();
            java.util.ArrayList<String> parts = new java.util.ArrayList<>();
            if (vf != null && vf.height > 0) {
                parts.add(vf.height >= 2000 ? "4K" : (vf.height >= 1000 ? "1080p" : (vf.height >= 680 ? "720p" : (vf.height + "p"))));
                if (vf.frameRate > 1f && vf.frameRate < 240f) parts.add(Math.round(vf.frameRate) + "fps");
            }
            if (af != null && af.channelCount >= 6) parts.add("5.1");
            return android.text.TextUtils.join(" · ", parts);
        } catch (Exception ignored) { return ""; }
    }

    private void showNativeLiveBannerFromJson(String raw) {
        if (nativeRecentBarOpen) return;
        if (!nativePlayerOpen() || !"live".equals(nativeMode) || nativeGuideMode || nativeRecentBarOpen
                || nativePlayerLayer == null || (nativeChrome != null && nativeChrome.getVisibility() == View.VISIBLE)) {
            return;
        }
        try {
            org.json.JSONObject obj = new org.json.JSONObject(raw);
            int num = obj.optInt("num", 0);
            String name = obj.optString("name", "Live TV");
            String group = obj.optString("group", "Live TV");
            String nowTitle = obj.optString("nowTitle", "");
            String nextTitle = obj.optString("nextTitle", "");
            String timeRange = obj.optString("timeRange", "");
            int progress = Math.max(0, Math.min(100, obj.optInt("progress", 0)));
            String tech = currentNativeTechBadge();
            if (tech.isEmpty()) tech = obj.optString("tech", "");

            if (nativeLiveBanner == null) {
                nativeLiveBanner = new LinearLayout(this);
                nativeLiveBanner.setOrientation(LinearLayout.HORIZONTAL);
                nativeLiveBanner.setGravity(Gravity.CENTER_VERTICAL);
                nativeLiveBanner.setPadding(dp(18), dp(14), dp(18), dp(14));
                GradientDrawable bg = new GradientDrawable();
                bg.setColor(0xF0101216);
                bg.setCornerRadius(dp(8));
                bg.setStroke(0, 0x00000000);
                nativeLiveBanner.setBackground(bg);

                LinearLayout left = new LinearLayout(this);
                left.setOrientation(LinearLayout.VERTICAL);
                LinearLayout topRow = new LinearLayout(this);
                topRow.setOrientation(LinearLayout.HORIZONTAL);
                topRow.setGravity(Gravity.CENTER_VERTICAL);

                nativeBannerNum = new TextView(this);
                nativeBannerNum.setTextColor(0xFFEDEFF3);
                nativeBannerNum.setTextSize(11);
                nativeBannerNum.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
                nativeBannerNum.setPadding(dp(8), dp(2), dp(8), dp(2));
                GradientDrawable numBg = new GradientDrawable();
                numBg.setColor(0x24EDEFF3);
                numBg.setCornerRadius(dp(5));
                nativeBannerNum.setBackground(numBg);
                LinearLayout.LayoutParams nlp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                nlp.rightMargin = dp(10);
                topRow.addView(nativeBannerNum, nlp);

                nativeBannerTitle = new TextView(this);
                nativeBannerTitle.setTextColor(0xFFEDEFF3);
                nativeBannerTitle.setTextSize(17);
                nativeBannerTitle.setTypeface(Typeface.SANS_SERIF, Typeface.BOLD);
                nativeBannerTitle.setSingleLine(true);
                nativeBannerTitle.setEllipsize(android.text.TextUtils.TruncateAt.END);
                topRow.addView(nativeBannerTitle, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
                left.addView(topRow, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

                nativeBannerNow = new TextView(this);
                nativeBannerNow.setTextColor(0xEBEDEFF3);
                nativeBannerNow.setTextSize(13);
                nativeBannerNow.setSingleLine(true);
                nativeBannerNow.setEllipsize(android.text.TextUtils.TruncateAt.END);
                nativeBannerNow.setPadding(0, dp(4), 0, dp(3));
                left.addView(nativeBannerNow);

                FrameLayout track = new FrameLayout(this);
                GradientDrawable trBg = new GradientDrawable();
                trBg.setColor(0x24FFFFFF);
                trBg.setCornerRadius(dp(2));
                track.setBackground(trBg);
                nativeBannerProgFill = new View(this);
                GradientDrawable fillBg = new GradientDrawable();
                fillBg.setColor(0xFFEDEFF3);
                fillBg.setCornerRadius(dp(2));
                nativeBannerProgFill.setBackground(fillBg);
                track.addView(nativeBannerProgFill, new FrameLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT));
                nativeBannerProgTrack = track;
                LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(dp(420), dp(3));
                plp.topMargin = dp(2);
                plp.bottomMargin = dp(4);
                left.addView(track, plp);

                nativeBannerNext = new TextView(this);
                nativeBannerNext.setTextColor(0x99EDEFF3);
                nativeBannerNext.setTextSize(12);
                nativeBannerNext.setSingleLine(true);
                nativeBannerNext.setEllipsize(android.text.TextUtils.TruncateAt.END);
                left.addView(nativeBannerNext);

                nativeLiveBanner.addView(left, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                LinearLayout right = new LinearLayout(this);
                right.setOrientation(LinearLayout.VERTICAL);
                right.setGravity(Gravity.END);
                TextView livePill = new TextView(this);
                android.text.SpannableString banLive = new android.text.SpannableString("● LIVE");
                banLive.setSpan(new android.text.style.ForegroundColorSpan(0xFFE55353), 0, 1, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                livePill.setText(banLive);
                livePill.setTextColor(0xFFEDEFF3);
                livePill.setTextSize(10);
                livePill.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
                livePill.setPadding(dp(8), dp(3), dp(8), dp(3));
                GradientDrawable lpBg = new GradientDrawable();
                lpBg.setColor(0x1AEDEEF3);
                lpBg.setCornerRadius(dp(4));
                lpBg.setStroke(0, 0x00000000);
                livePill.setBackground(lpBg);
                right.addView(livePill);

                nativeBannerTech = new TextView(this);
                nativeBannerTech.setTextColor(0xB3EDEFF3);
                nativeBannerTech.setTextSize(10);
                nativeBannerTech.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
                nativeBannerTech.setPadding(dp(7), dp(2), dp(7), dp(2));
                GradientDrawable tBg = new GradientDrawable();
                tBg.setColor(0x14EDEFF3);
                tBg.setCornerRadius(dp(4));
                tBg.setStroke(0, 0x00000000);
                nativeBannerTech.setBackground(tBg);
                LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                tlp.topMargin = dp(6);
                right.addView(nativeBannerTech, tlp);

                LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                rlp.leftMargin = dp(16);
                nativeLiveBanner.addView(right, rlp);

                FrameLayout.LayoutParams blp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
                blp.setMargins(dp(28), 0, dp(28), dp(26));
                nativePlayerLayer.addView(nativeLiveBanner, blp);
            }

            if (num > 0) {
                nativeBannerNum.setText("#" + num);
                nativeBannerNum.setVisibility(View.VISIBLE);
            } else {
                nativeBannerNum.setVisibility(View.GONE);
            }
            nativeBannerTitle.setText(name);
            String nowLine = !nowTitle.isEmpty()
                    ? (nowTitle + (timeRange.isEmpty() ? "" : (" · " + timeRange)))
                    : group;
            nativeBannerNow.setText(nowLine);
            if (!nowTitle.isEmpty() && progress > 0) {
                nativeBannerProgTrack.setVisibility(View.VISIBLE);
                ViewGroup.LayoutParams flp = nativeBannerProgFill.getLayoutParams();
                flp.width = Math.max(dp(6), Math.round(dp(420) * (progress / 100f)));
                nativeBannerProgFill.setLayoutParams(flp);
            } else {
                nativeBannerProgTrack.setVisibility(View.GONE);
            }
            if (!nextTitle.isEmpty()) {
                nativeBannerNext.setText("Next · " + nextTitle);
                nativeBannerNext.setVisibility(View.VISIBLE);
            } else {
                nativeBannerNext.setVisibility(View.GONE);
            }
            if (!tech.isEmpty()) {
                nativeBannerTech.setText(tech);
                nativeBannerTech.setVisibility(View.VISIBLE);
            } else {
                nativeBannerTech.setVisibility(View.GONE);
            }
            nativeLiveBanner.setVisibility(View.VISIBLE);
            nativeLiveBanner.bringToFront();
            nativeToastHandler.removeCallbacks(nativeHideLiveBanner);
            nativeToastHandler.postDelayed(nativeHideLiveBanner, 3200L);
        } catch (Exception ignored) {}
    }

    private void showNativeLiveDigitsOverlay(String digits, String matchName) {
        if (!nativePlayerOpen() || !"live".equals(nativeMode) || nativePlayerLayer == null) return;
        if (digits.isEmpty()) { hideNativeLiveDigitsNow(); return; }
        if (nativeDigitOverlay == null) {
            nativeDigitOverlay = new LinearLayout(this);
            nativeDigitOverlay.setOrientation(LinearLayout.VERTICAL);
            nativeDigitOverlay.setGravity(Gravity.END);
            nativeDigitOverlay.setPadding(dp(18), dp(12), dp(18), dp(12));
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(0xF2101218);
            bg.setCornerRadius(dp(10));
            bg.setStroke(dp(1), 0x47EDEFF3);
            nativeDigitOverlay.setBackground(bg);

            nativeDigitText = new TextView(this);
            nativeDigitText.setTextColor(0xFFEDEFF3);
            nativeDigitText.setTextSize(28);
            nativeDigitText.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
            nativeDigitOverlay.addView(nativeDigitText);

            nativeDigitMatch = new TextView(this);
            nativeDigitMatch.setTextColor(0xCCEDEFF3);
            nativeDigitMatch.setTextSize(13);
            nativeDigitMatch.setSingleLine(true);
            nativeDigitMatch.setEllipsize(android.text.TextUtils.TruncateAt.END);
            nativeDigitMatch.setMaxWidth(dp(260));
            nativeDigitOverlay.addView(nativeDigitMatch);

            FrameLayout.LayoutParams dlp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                    Gravity.TOP | Gravity.END);
            dlp.setMargins(0, dp(26), dp(28), 0);
            nativePlayerLayer.addView(nativeDigitOverlay, dlp);
        }
        nativeDigitText.setText(digits);
        nativeDigitMatch.setText(matchName);
        nativeDigitOverlay.setVisibility(View.VISIBLE);
        nativeDigitOverlay.bringToFront();
        nativeToastHandler.removeCallbacks(nativeHideDigitOverlay);
        nativeToastHandler.postDelayed(nativeHideDigitOverlay, 1500L);
    }

    private void openNativeLiveGuide() {
        cancelNativeRightHold();
        closeNativeRecentBar();
        hideNativeLiveBannerNow();
        hideNativeLiveDigitsNow();
        if (nativePlayer != null && "video".equals(nativeMode) && !nativePercentResumePending) {
            web.evaluateJavascript("window.__tvNativeVideoProgress && __tvNativeVideoProgress("
                    + nativePosSecondsPrecise() + "," + nativeDurSeconds() + "," + nativePlaybackToken + ")", null);
        }
        enterNativeGuideMode();
        web.evaluateJavascript("window.__tvNativeLiveGuide && window.__tvNativeLiveGuide("
                + nativeGuideEpoch + ")", null);
    }

    private void syncNativeGuidePipRevealScrim(FrameLayout.LayoutParams pipLp) {
        if (nativeGuidePipRevealScrim == null || pipLp == null) return;
        FrameLayout.LayoutParams scrimLp = new FrameLayout.LayoutParams(
                pipLp.width, pipLp.height, pipLp.gravity);
        scrimLp.setMargins(pipLp.leftMargin, pipLp.topMargin, pipLp.rightMargin, pipLp.bottomMargin);
        nativeGuidePipRevealScrim.setLayoutParams(scrimLp);
    }

    private void revealNativeGuidePip(FrameLayout.LayoutParams pipLp) {
        revealNativeGuidePip(pipLp, false);
    }

    private void revealNativeGuidePip(FrameLayout.LayoutParams pipLp, boolean holdUntilReady) {
        if (nativeGuidePipRevealScrim == null || pipLp == null) return;
        syncNativeGuidePipRevealScrim(pipLp);
        nativeGuidePipRevealScrim.animate().cancel();
        nativeGuidePipRevealScrim.setText(R.string.tuning_channel);
        nativeGuidePipRevealScrim.setAlpha(1f);
        nativeGuidePipRevealScrim.setVisibility(View.VISIBLE);
        nativeGuidePipRevealScrim.bringToFront();
        if (holdUntilReady) return;
        nativeGuidePipRevealScrim.animate()
                .alpha(0f)
                .setDuration(180)
                .setStartDelay(220)
                .withEndAction(() -> {
                    if (nativeGuidePipRevealScrim != null) nativeGuidePipRevealScrim.setVisibility(View.GONE);
                })
                .start();
    }

    private void hideNativeGuidePipReveal() {
        if (nativeGuidePipRevealScrim == null) return;
        nativeGuidePipRevealScrim.animate().cancel();
        nativeGuidePipRevealScrim.setVisibility(View.GONE);
        nativeGuidePipRevealScrim.setAlpha(1f);
    }

    private void enterNativeGuideMode() {
        if (nativePlayerLayer == null || nativePlayerView == null) return;
        boolean alreadyGuideMode = nativeGuideMode
                && web != null && web.getVisibility() == View.VISIBLE
                && nativePlayerLayer.getVisibility() == View.VISIBLE;
        nativeGuideEpoch++;
        nativeGuideMode = true;
        clearNativePipAutoEnter();
        nativeProgress.removeCallbacks(nativeHideChrome);
        if (nativeSheet != null) nativeSheet.setVisibility(View.GONE);
        if (nativeTopShade != null) nativeTopShade.setVisibility(View.GONE);
        if (nativeTop != null) nativeTop.setVisibility(View.GONE);
        if (nativeMetaBar != null) nativeMetaBar.setVisibility(View.GONE);
        if (nativeChrome != null) nativeChrome.setVisibility(View.GONE);
        if (nativeControlShade != null) nativeControlShade.setVisibility(View.GONE);
        if (nativeMetaBar != null) nativeMetaBar.setVisibility(View.GONE);
        nativePlayerLayer.setBackgroundColor(Color.TRANSPARENT);
        nativePlayerLayer.setFocusable(false);
        nativePlayerLayer.setFocusableInTouchMode(false);
        // The full-screen player layer is brought to front over the web EPG in guide mode so the PiP
        // video renders on top — but it also carries a tap-to-toggle-chrome click listener, which
        // makes it CLICKABLE across the whole screen and swallows taps meant for the web guide rows
        // (a phone/touch bug; TV is fine because D-pad routes to the focused WebView, not touch).
        // Drop click-consumption here so guide-area taps fall through to the WebView; the PiP
        // PlayerView keeps its own listener. Restored in closeNativeGuideMode().
        nativePlayerLayer.setOnClickListener(null);
        nativePlayerLayer.setClickable(false);
        if (!alreadyGuideMode) {
            int screenW = getResources().getDisplayMetrics().widthPixels;
            int pipW = Math.max(dp(260), Math.min(dp(430), Math.round(screenW * 0.27f)));
            int pipH = Math.round(pipW * 9f / 16f);
            FrameLayout.LayoutParams pipLp = new FrameLayout.LayoutParams(
                    pipW, pipH, android.view.Gravity.TOP | android.view.Gravity.START);
            pipLp.setMargins(dp(38), dp(30), 0, 0);
            nativePlayerView.setLayoutParams(pipLp);
            revealNativeGuidePip(pipLp);
        } else if ("live".equals(nativeMode)) {
            try {
                revealNativeGuidePip((FrameLayout.LayoutParams) nativePlayerView.getLayoutParams(), true);
            } catch (Throwable ignored) {
            }
        }
        nativePlayerView.setAlpha(1f);
        nativePlayerView.setVisibility(View.VISIBLE);
        setNativeSubtitleLift(false);
        if (nativeSubtitleOverlay != null) nativeSubtitleOverlay.setVisibility(View.GONE);
        if (web != null) {
            web.setVisibility(View.VISIBLE);
            if (!alreadyGuideMode) web.requestFocus();
            else web.postDelayed(() -> {
                if (nativeGuideMode && web != null) web.requestFocus();
            }, 40);
            web.bringToFront();
        }
        nativePlayerLayer.setVisibility(View.VISIBLE);
        nativePlayerLayer.bringToFront();
    }

    private void applyNativeGuidePipRect(String json) {
        if (!nativeGuideMode || nativePlayerView == null || web == null) return;
        try {
            org.json.JSONObject j = new org.json.JSONObject(json == null ? "{}" : json);
            if (web.getWidth() <= 0 || web.getHeight() <= 0) return;
            float vw = Math.max(1f, (float) j.optDouble("vw", web.getWidth()));
            float vh = Math.max(1f, (float) j.optDouble("vh", web.getHeight()));
            float rawW = (float) j.optDouble("width", 0);
            float rawH = (float) j.optDouble("height", 0);
            if (rawW <= 1f || rawH <= 1f) return;
            float scaleX = web.getWidth() / vw;
            float scaleY = web.getHeight() / vh;
            int screenW = getResources().getDisplayMetrics().widthPixels;
            int screenH = getResources().getDisplayMetrics().heightPixels;
            int width = Math.max(dp(120), Math.round(rawW * scaleX));
            int height = Math.max(dp(68), Math.round(rawH * scaleY));
            width = Math.min(width, Math.max(dp(120), screenW));
            height = Math.min(height, Math.max(dp(68), screenH));
            int left = Math.round((float) j.optDouble("x", 0) * scaleX);
            int top = Math.round((float) j.optDouble("y", 0) * scaleY);
            left = Math.max(0, Math.min(left, Math.max(0, screenW - width)));
            top = Math.max(0, Math.min(top, Math.max(0, screenH - height)));
            FrameLayout.LayoutParams pipLp = new FrameLayout.LayoutParams(
                    width, height, android.view.Gravity.TOP | android.view.Gravity.START);
            pipLp.setMargins(left, top, 0, 0);
            nativePlayerView.setLayoutParams(pipLp);
            nativePlayerView.setAlpha(1f);
            syncNativeGuidePipRevealScrim(pipLp);
        } catch (Exception ignored) {
            // The fixed fallback from enterNativeGuideMode stays in place.
        }
    }

    private void enterNativeFullscreenMode() {
        if (nativePlayerLayer == null || nativePlayerView == null) return;
        nativeGuideMode = false;
        nativePlayerLayer.setBackgroundColor(Color.BLACK);
        nativePlayerLayer.setFocusable(true);
        nativePlayerLayer.setFocusableInTouchMode(true);
        // Restore full-screen tap-to-toggle-chrome (guide mode had dropped it so guide taps could
        // reach the web EPG). setOnClickListener re-marks the layer clickable.
        nativePlayerLayer.setOnClickListener(v -> toggleNativeChromeByTouch());
        nativePlayerView.setVisibility(View.VISIBLE);
        nativePlayerView.animate().cancel();
        nativePlayerView.setAlpha(1f);
        hideNativeGuidePipReveal();
        nativePlayerView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        nativePlayerLayer.setVisibility(View.VISIBLE);
        nativePlayerLayer.bringToFront();
        if (web != null) web.setVisibility(View.GONE);
        nativePlayerLayer.requestFocus();
        updateNativeSubtitleOverlay();
        syncNativePipAutoEnter();
    }

    private void closeNativeGuideMode() {
        if (!nativeGuideMode) return;
        int closingEpoch = nativeGuideEpoch;
        evalJs("window.__tvNativeGuideClosed && window.__tvNativeGuideClosed("
                + closingEpoch + ")", null);
        enterNativeFullscreenMode();
        showNativeChrome(true);
    }

    private void renderNativeEpgStrip() {
        if (nativeEpgStrip == null) return;
        org.json.JSONArray data = nativeEpgData;
        if (!"live".equals(nativeMode) || data == null || data.length() == 0) {
            if (!"".equals(nativeLastEpgKey) || nativeEpgStrip.getVisibility() != View.GONE) {
                nativeLastEpgKey = "";
                nativeEpgStrip.removeAllViews();
                nativeEpgStrip.setVisibility(View.GONE);
            }
            return;
        }
        long now = System.currentTimeMillis();
        long horizon = now + 2L * 3600000L;
        // Fewer cells on a narrow phone (4 across a phone width truncates every title to nothing).
        int dpWidth = (int) (getResources().getDisplayMetrics().widthPixels
                / getResources().getDisplayMetrics().density);
        int maxCells = dpWidth < 600 ? 2 : 4;
        StringBuilder key = new StringBuilder();
        key.append(maxCells).append('|');
        java.util.ArrayList<org.json.JSONObject> visible = new java.util.ArrayList<>(maxCells);
        for (int i = 0; i < data.length() && visible.size() < maxCells; i++) {
            org.json.JSONObject p = data.optJSONObject(i);
            if (p == null) continue;
            long start = p.optLong("start", 0), stop = p.optLong("stop", 0);
            if (stop <= now || start >= horizon) continue;
            boolean isNow = start <= now && stop > now;
            visible.add(p);
            key.append(isNow ? 'N' : 'U').append(':').append(start).append(':').append(p.optString("title", "")).append('|');
        }
        String epgKey = key.toString();
        if (epgKey.equals(nativeLastEpgKey)) return;
        nativeLastEpgKey = epgKey;
        nativeEpgStrip.removeAllViews();
        int shown = 0;
        for (int i = 0; i < visible.size() && shown < maxCells; i++) {
            org.json.JSONObject p = visible.get(i);
            long start = p.optLong("start", 0), stop = p.optLong("stop", 0);
            boolean isNow = start <= now && stop > now;
            LinearLayout cell = new LinearLayout(this);
            cell.setOrientation(LinearLayout.VERTICAL);
            cell.setClipChildren(true);
            cell.setClipToPadding(true);
            cell.setPadding(dp(12), dp(8), dp(12), dp(9));
            // Dark smoked charcoal pill so Now / Next guide text stays crisp over bright video frames.
            cell.setBackground(nativePillBg(isNow ? 0xE61A1D24 : 0xD4101217, 0x00000000, dp(6)));
            TextView when = new TextView(this);
            when.setTextColor(isNow ? 0xC4EDEFF3 : 0x99EDEFF3);
            when.setTextSize(10.5f);
            when.setTypeface(Typeface.SANS_SERIF, Typeface.BOLD);
            when.setSingleLine(true);
            when.setMaxLines(1);
            when.setEllipsize(android.text.TextUtils.TruncateAt.END);
            when.setPadding(0, 0, 0, dp(2));
            when.setText(isNow ? "Now" : fmtNativeClock(start));
            cell.addView(when, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            TextView title = new TextView(this);
            title.setTextColor(isNow ? 0xFFEDEFF3 : 0xD9EDEFF3);
            title.setTextSize(13f);
            title.setTypeface(Typeface.SANS_SERIF, Typeface.BOLD);
            title.setSingleLine(true);
            title.setMaxLines(1);
            title.setEllipsize(android.text.TextUtils.TruncateAt.END);
            title.setText(p.optString("title", ""));
            cell.addView(title, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, isNow ? 2.4f : 1f);
            if (shown > 0) lp.setMargins(dp(6), 0, 0, 0);
            nativeEpgStrip.addView(cell, lp);
            shown++;
        }
        nativeEpgStrip.setVisibility(shown > 0 ? View.VISIBLE : View.GONE);
    }

    private void goNativeLive() {
        if (nativePlayer == null || !"live".equals(nativeMode)) return;
        try {
            nativePlayer.seekToDefaultPosition(); // a live window's default position IS the live edge
            nativePlayer.play();
        } catch (Exception ignored) {}
        updateNativeChrome();
    }

    private View[] nativeControlButtons() {
        if ("live".equals(nativeMode)) {
            return new View[]{
                    nativeGuideBtn, nativeChPrevBtn, nativePlayBtn, nativeLiveBtn, nativeChNextBtn,
                    nativeFavBtn, nativeCcBtn, nativeAudioBtn, nativeCastBtn, nativeQualityBtn, nativeAspectBtn, nativeStatsBtn
            };
        }
        return new View[]{
                nativeGuideBtn, nativeAboutBtn, nativeRewBtn, nativePlayBtn, nativeLiveBtn, nativeFwdBtn,
                nativeNextBtn, nativeFavBtn, nativeCcBtn, nativeAudioBtn, nativeCastBtn, nativeQualityBtn, nativeAspectBtn, nativeStatsBtn
        };
    }

    private boolean moveNativeControlFocus(int dir) {
        if (nativeChrome == null || nativeChrome.getVisibility() != View.VISIBLE) return false;
        nativeSeekDpadMode = false;
        View[] buttons = nativeControlButtons();
        View current = getCurrentFocus();
        int first = -1, last = -1, cur = -1;
        for (int i = 0; i < buttons.length; i++) {
            View b = buttons[i];
            if (b == null || b.getVisibility() != View.VISIBLE || !b.isEnabled()) continue;
            if (first < 0) first = i;
            last = i;
            if (current == b) cur = i;
        }
        if (first < 0) return false;
        if (cur < 0 && nativeControlIndex >= first && nativeControlIndex <= last) {
            View remembered = buttons[nativeControlIndex];
            if (remembered != null && remembered.getVisibility() == View.VISIBLE && remembered.isEnabled()) {
                cur = nativeControlIndex;
            }
        }
        int target = cur < 0
                ? (nativePlayBtn != null && nativePlayBtn.getVisibility() == View.VISIBLE
                    && nativePlayBtn.isEnabled() ? java.util.Arrays.asList(buttons).indexOf(nativePlayBtn) : first)
                : Math.max(first, Math.min(last, cur + dir));
        while (target >= first && target <= last) {
            View b = buttons[target];
            if (b != null && b.getVisibility() == View.VISIBLE && b.isEnabled()) {
                nativeControlIndex = target;
                b.requestFocus();
                showNativeChrome(false);
                return true;
            }
            target += dir < 0 ? -1 : 1;
        }
        return false;
    }

    private boolean clickNativeControlFocus() {
        if (nativeChrome == null || nativeChrome.getVisibility() != View.VISIBLE) return false;
        View current = getCurrentFocus();
        View[] buttons = nativeControlButtons();
        for (int i = 0; i < buttons.length; i++) {
            View b = buttons[i];
            if (b != null && b.getVisibility() == View.VISIBLE && b.isEnabled() && current == b) {
                nativeControlIndex = i;
                armNativeControlClick(b);
                b.performClick();
                return true;
            }
        }
        if (nativeControlIndex >= 0 && nativeControlIndex < buttons.length) {
            View b = buttons[nativeControlIndex];
            if (b != null && b.getVisibility() == View.VISIBLE && b.isEnabled()) {
                armNativeControlClick(b);
                b.performClick();
                return true;
            }
        }
        return false;
    }

    private void armNativeControlClick(View v) {
        nativeClickArmedView = v;
        nativeClickArmedAtMs = SystemClock.elapsedRealtime();
    }

    private boolean consumeNativeControlClick(View v) {
        if (v == null) return false;
        // Touch (phones/tablets): a real tap IS a genuine click — accept it directly. The arm/consume
        // dance below only exists to gate D-pad OK on TV; without this, touch taps were never armed,
        // so NO player button worked on a phone (couldn't even pause).
        if (v.isInTouchMode()) { nativeClickArmedView = null; nativeClickArmedAtMs = 0L; return true; }
        long now = SystemClock.elapsedRealtime();
        boolean ok = v == nativeClickArmedView && now - nativeClickArmedAtMs < 800L;
        nativeClickArmedView = null;
        nativeClickArmedAtMs = 0L;
        return ok;
    }

    private boolean isNativeControl(View current) {
        if (current == null) return false;
        for (View b : nativeControlButtons()) {
            if (b != null && b.getVisibility() == View.VISIBLE && b.isEnabled() && current == b) return true;
        }
        return false;
    }

    private boolean focusNativeDefaultControl() {
        nativeSeekDpadMode = false;
        View[] buttons = nativeControlButtons();
        View target = nativePlayBtn != null && nativePlayBtn.getVisibility() == View.VISIBLE && nativePlayBtn.isEnabled() ? nativePlayBtn : null;
        if (target == null) {
            for (View b : buttons) {
                if (b != null && b.getVisibility() == View.VISIBLE && b.isEnabled()) { target = b; break; }
            }
        }
        if (target == null) return false;
        showNativeChrome(false);
        nativeControlIndex = java.util.Arrays.asList(buttons).indexOf(target);
        target.requestFocus();
        return true;
    }

    private boolean focusNativeSeekControl() {
        if (nativeSeek == null || nativeSheetOpen() || !nativeCanSeekVod()) return false;
        showNativeChrome(false);
        updateNativeChrome();
        if (nativeSeek.getVisibility() != View.VISIBLE || !nativeSeek.isEnabled()) return false;
        nativeSeekDpadMode = true;
        nativeControlIndex = -1;
        Runnable focusSeek = new Runnable() {
            @Override public void run() {
                if (!nativePlayerOpen() || nativeSeek == null || nativeSheetOpen()) return;
                if (nativeSeek.getVisibility() == View.VISIBLE && nativeSeek.isEnabled()) {
                    nativeSeek.requestFocus();
                }
            }
        };
        focusSeek.run();
        nativeSeek.postDelayed(focusSeek, 60);
        return true;
    }

    private boolean moveNativeVerticalFocus(int dir) {
        if (nativeChrome == null || nativeSheetOpen()) return false;
        View current = getCurrentFocus();
        if (dir < 0 && current != nativeSeek) {
            return focusNativeSeekControl();
        }
        if (dir > 0 && (current == nativeSeek || nativeSeekDpadMode || !isNativeControl(current))) {
            return focusNativeDefaultControl();
        }
        return isNativeControl(current) || current == nativeSeek;
    }

    private boolean handleNativeSeekBarKey(KeyEvent e) {
        View current = getCurrentFocus();
        if (nativeSeek == null || !nativeCanSeekVod()
                || (current != nativeSeek && (!nativeSeekDpadMode || isNativeControl(current)))
                || nativeSeek.getVisibility() != View.VISIBLE || !nativeSeek.isEnabled()) return false;
        int code = e.getKeyCode();
        if (code != KeyEvent.KEYCODE_DPAD_LEFT && code != KeyEvent.KEYCODE_DPAD_RIGHT) return false;
        if (e.getAction() == KeyEvent.ACTION_DOWN) {
            nativeSeekBy(code == KeyEvent.KEYCODE_DPAD_RIGHT ? 30000 : -30000);
        }
        return true;
    }

    private boolean handleNativeSurfaceKey(KeyEvent e) {
        if (!nativePlayerOpen()) return false;
        int code = e.getKeyCode();
        if (handleNativeAboutKey(e)) return true;
        if (handleNativeSheetKey(e)) return true;
        if (handleNativeEpisodeStripKey(e)) return true;
        if (handleNativeRecentKey(e)) return true;
        // The Up Next card owns the remote while it's up — otherwise OK/arrows fell through to
        // toggle-chrome / seek and the user could never trigger Play Next (binge flow was broken).
        if (nativeUpNextVisible) return handleNativeUpNextKey(e);
        // Same for Skip Recap / Skip Intro / Skip Credits: while OSD is hidden (or focus is on the
        // Skip / X buttons), Left/Right switch between Skip and X, OK activates, Down opens chrome.
        if (nativeSkipVisible && (nativeChrome == null || nativeChrome.getVisibility() != View.VISIBLE || isNativeSkipFocused())) {
            if (handleNativeSkipKey(e)) return true;
        }
        if (nativeGuideMode) return false;
        if ("live".equals(nativeMode) && (code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN)) {
            if (e.getAction() == KeyEvent.ACTION_UP) {
                zapNativeLiveChannel(code == KeyEvent.KEYCODE_DPAD_UP ? 1 : -1);
            }
            return true;
        }
        if ("live".equals(nativeMode) && (code == KeyEvent.KEYCODE_CHANNEL_UP || code == KeyEvent.KEYCODE_CHANNEL_DOWN
                || code == KeyEvent.KEYCODE_PAGE_UP || code == KeyEvent.KEYCODE_PAGE_DOWN
                || code == KeyEvent.KEYCODE_MEDIA_NEXT || code == KeyEvent.KEYCODE_MEDIA_PREVIOUS)) {
            if (e.getAction() == KeyEvent.ACTION_UP) {
                boolean next = code == KeyEvent.KEYCODE_CHANNEL_UP
                        || code == KeyEvent.KEYCODE_PAGE_UP || code == KeyEvent.KEYCODE_MEDIA_NEXT;
                zapNativeLiveChannel(next ? 1 : -1);
            }
            return true;
        }
        if (code == KeyEvent.KEYCODE_GUIDE || code == KeyEvent.KEYCODE_TV) {
            if (e.getAction() == KeyEvent.ACTION_UP) openNativeLiveGuide();
            return true;
        }
        if ("live".equals(nativeMode) && web != null) {
            int digit = -1;
            if (code >= KeyEvent.KEYCODE_0 && code <= KeyEvent.KEYCODE_9) digit = code - KeyEvent.KEYCODE_0;
            else if (code >= KeyEvent.KEYCODE_NUMPAD_0 && code <= KeyEvent.KEYCODE_NUMPAD_9) digit = code - KeyEvent.KEYCODE_NUMPAD_0;
            if (digit >= 0) {
                if (e.getAction() == KeyEvent.ACTION_DOWN && e.getRepeatCount() == 0) {
                    web.evaluateJavascript("window.__tvNativeLiveDigit && window.__tvNativeLiveDigit(" + digit + ")", null);
                }
                return true;
            }
        }
        if (nativeChrome != null && nativeChrome.getVisibility() == View.VISIBLE) {
            if (handleNativeSeekBarKey(e)) return true;
            if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT) {
                View current = getCurrentFocus();
                if (nativeCanSeekVod() && (current == nativeSeek || (nativeSeekDpadMode && !isNativeControl(current)))) {
                    if (e.getAction() == KeyEvent.ACTION_DOWN) {
                        nativeSeekBy(code == KeyEvent.KEYCODE_DPAD_RIGHT ? 30000 : -30000);
                    }
                    return true;
                }
                if (e.getAction() == KeyEvent.ACTION_DOWN) {
                    moveNativeControlFocus(code == KeyEvent.KEYCODE_DPAD_LEFT ? -1 : 1);
                }
                return true;
            }
            if (code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN) {
                if (e.getAction() == KeyEvent.ACTION_DOWN) {
                    if (code == KeyEvent.KEYCODE_DPAD_UP && nativeSkipVisible && nativeSkipBtn != null && getCurrentFocus() == nativeSeek) {
                        nativeSkipBtn.requestFocus();
                        return true;
                    }
                    if (code == KeyEvent.KEYCODE_DPAD_DOWN && isNativeControl(getCurrentFocus()) && openNativeEpisodeStrip()) return true;
                    if (code == KeyEvent.KEYCODE_DPAD_DOWN && isNativeControl(getCurrentFocus()) && showNativeTitleInfo()) return true;
                    moveNativeVerticalFocus(code == KeyEvent.KEYCODE_DPAD_UP ? -1 : 1);
                }
                return true;
            }
        if (code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER || code == KeyEvent.KEYCODE_BUTTON_A) {
            if (nativeIgnoreNextPlayClick) {
                if (e.getAction() == KeyEvent.ACTION_UP) nativeIgnoreNextPlayClick = false;
                return true;
            }
            if (e.getAction() == KeyEvent.ACTION_UP) {
                if (!clickNativeControlFocus() && nativePlayer != null) {
                    nativeTogglePlayPause();
                    updateNativeChrome();
                }
                return true;
            }
            return true;
        }
        }
        // TiviMate-style Live TV shortcuts when OSD chrome is hidden:
        // Tap Right = instant previous channel (A↔B), Hold Right (~420ms) = Last 4 channels bar,
        // Tap Left = Live TV Guide. (When chrome IS visible, Left/Right still walk OSD buttons above.)
        if ("live".equals(nativeMode) && (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT)) {
            if (code == KeyEvent.KEYCODE_DPAD_LEFT) {
                if (e.getAction() == KeyEvent.ACTION_UP) openNativeLiveGuide();
                return true;
            }
            if (e.getAction() == KeyEvent.ACTION_DOWN) {
                if (e.getRepeatCount() == 0 && !nativeRightDown) {
                    nativeRightDown = true;
                    nativeRightHoldTriggered = false;
                    nativeToastHandler.removeCallbacks(nativeRightHoldRunnable);
                    nativeToastHandler.postDelayed(nativeRightHoldRunnable, 420L);
                }
                return true;
            }
            if (e.getAction() == KeyEvent.ACTION_UP) {
                boolean held = nativeRightHoldTriggered;
                cancelNativeRightHold();
                if (!held) switchNativePreviousLiveChannel();
                return true;
            }
            return true;
        }
        if (e.getAction() != KeyEvent.ACTION_DOWN) {
            return code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN
                    || code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT
                    || code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                    || code == KeyEvent.KEYCODE_NUMPAD_ENTER || code == KeyEvent.KEYCODE_BUTTON_A;
        }
        if (code == KeyEvent.KEYCODE_DPAD_UP) return focusNativeSeekControl();
        if ((code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT)
                && nativeCanSeekVod()) {
            nativeSeekDpadMode = true;
            nativeSeekBy(code == KeyEvent.KEYCODE_DPAD_RIGHT ? 30000 : -30000);
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_DOWN) {
            if (nativeSeekDpadMode && nativeCanSeekVod()) return focusNativeDefaultControl();
            if (openNativeEpisodeStrip()) return true;
            if (showNativeTitleInfo()) return true;
            showNativeChrome(true);
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT) {
            showNativeChrome(true);
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER || code == KeyEvent.KEYCODE_BUTTON_A) {
            showNativeChrome(true);
            nativeIgnoreNextPlayClick = true;
            return true;
        }
        return false;
    }

    private boolean handleNativeSheetKey(KeyEvent e) {
        if (!nativeSheetOpen()) return false;
        int code = e.getKeyCode();
        if (code != KeyEvent.KEYCODE_DPAD_UP && code != KeyEvent.KEYCODE_DPAD_DOWN
                && code != KeyEvent.KEYCODE_DPAD_LEFT && code != KeyEvent.KEYCODE_DPAD_RIGHT
                && code != KeyEvent.KEYCODE_DPAD_CENTER && code != KeyEvent.KEYCODE_ENTER) return false;
        java.util.ArrayList<View> rows = nativeSheetFocusableRows();
        if (rows.isEmpty()) {
            // Info card (Playback stats): nothing to pick, so OK closes it like Back.
            if ((code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER)
                    && e.getAction() == KeyEvent.ACTION_UP) hideNativeSheet();
            return true;
        }
        int cur = rows.indexOf(getCurrentFocus());
        if (cur < 0) {
            cur = 0;
            focusNativeSheetRow(rows, cur);
        }
        if (e.getAction() == KeyEvent.ACTION_DOWN) {
            if (code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN) {
                int next = code == KeyEvent.KEYCODE_DPAD_UP ? Math.max(0, cur - 1) : Math.min(rows.size() - 1, cur + 1);
                focusNativeSheetRow(rows, next);
            }
            return true;
        }
        if ((code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER)
                && e.getAction() == KeyEvent.ACTION_UP) {
            rows.get(cur).performClick();
        }
        return true;
    }

    private String fmtNative(long seconds) {
        seconds = Math.max(0, seconds);
        long h = seconds / 3600;
        long m = (seconds % 3600) / 60;
        long s = seconds % 60;
        if (h > 0) return h + ":" + (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
        return m + ":" + (s < 10 ? "0" : "") + s;
    }

    private String fmtNativeClock(long whenMs) {
        synchronized (nativeClockFmt) {
            return nativeClockFmt.format(new Date(whenMs));
        }
    }

    private int nativeSupportedTrackCount(int trackType) {
        if (nativePlayer == null) return 0;
        int count = 0;
        for (Tracks.Group group : nativePlayer.getCurrentTracks().getGroups()) {
            if (group.getType() != trackType) continue;
            for (int i = 0; i < group.length; i++) {
                if (!group.isTrackSupported(i)) continue;
                if (trackType == C.TRACK_TYPE_TEXT && !nativeIsWyzieTrack(group.getTrackFormat(i))) continue;
                count++;
            }
        }
        return count;
    }

    private boolean nativeSubtitleHasOptions() {
        return !nativeSubtitleRel.isEmpty()
                || !nativeSubtitleChoiceRels.isEmpty()
                || nativeSupportedTrackCount(C.TRACK_TYPE_TEXT) > 0;
    }

    private boolean nativeAudioHasOptions() {
        // Server-muxed streams expose one ExoPlayer track; the web-probed source list is the menu.
        // Brief 137: direct-play probe rows also list a track this box plays only through the remux,
        // and "Other versions" rows offer another release with better sound.
        if (nativeAudioRowChoiceCount() > 1 || !nativeOtherVersionKeys.isEmpty()) return true;
        return nativeSupportedTrackCount(C.TRACK_TYPE_AUDIO) > 1 || nativeAudioChoiceLabels.size() > 1;
    }

    private void updateNativeVideoDuration(String seconds) {
        if (nativePlayer == null || !"video".equals(nativeMode)) return;
        try {
            double s = Double.parseDouble(seconds == null ? "0" : seconds);
            if (s <= 0 || Double.isNaN(s) || Double.isInfinite(s)) return;
            nativeKnownDurationMs = Math.max(nativeKnownDurationMs, Math.round(s * 1000));
            applyNativeStartSeekIfReady();
            updateNativeChrome();
        } catch (Exception ignored) {
        }
    }

    // Phone and tablet VOD keep Cast up even before a Chromecast appears — YouTube does the same.
    // Android TV and Amazon Fire OS hide the Google Cast icon.
    private void updateNativeCastButton() {
        if (nativeCastBtn == null) return;
        runOnUiThread(() -> {
            if (nativeCastBtn == null) return;
            boolean show = !BuildConfig.AMAZON_DISTRIBUTION && !isTvDevice() && !castActive() && "video".equals(nativeMode) && nativePlayerOpen();
            nativeCastBtn.setVisibility(show ? View.VISIBLE : View.GONE);
        });
    }
    private void updateNativeChrome() {
        if (nativePlayer == null || nativeSeek == null || nativeTime == null) return;
        if (nativeChrome != null && nativeChrome.getVisibility() != View.VISIBLE) return;
        updateNativeCastButton();
        long posMs = nativeDisplayPositionMs();
        long durMs = nativeDurationMs();
        long pos = posMs / 1000L;
        long dur = durMs > 0 && durMs != C.TIME_UNSET ? durMs / 1000L : 0L;
        boolean isLive = "live".equals(nativeMode);
        boolean canSeek = !isLive && nativeCanSeekVod();
        if (!nativeUserSeeking) {
            if (nativeSeek.isEnabled() != canSeek) nativeSeek.setEnabled(canSeek);
            int seekVis = isLive ? View.GONE : View.VISIBLE;
            if (nativeSeek.getVisibility() != seekVis) nativeSeek.setVisibility(seekVis);
            int progress = !isLive && durMs > 0 && durMs != C.TIME_UNSET
                    ? (int) Math.min(NATIVE_SEEK_MAX, Math.max(0L, (posMs * NATIVE_SEEK_MAX) / durMs))
                    : 0;
            if (nativeSeek.getProgress() != progress) {
                nativeSeek.setProgress(progress);
                nativeSeek.invalidate();
            }
        }
        // Lighter stretch ahead of the thumb. ExoPlayer already knows this; stats show it as
        // "Ns ahead". Primary progress stays the watched point. Secondary is the loaded end.
        int loaded = isLive ? 0 : nativeBufferedSeekProgress();
        if (loaded < nativeSeek.getProgress()) loaded = nativeSeek.getProgress();
        if (nativeSeek.getSecondaryProgress() != loaded) {
            nativeSeek.setSecondaryProgress(loaded);
        }
        boolean isVideo = "video".equals(nativeMode);
        if (nativeGuideBtn != null) nativeGuideBtn.setVisibility(View.VISIBLE);
        if (nativeAspectBtn != null) {
            nativeAspectBtn.setVisibility("live".equals(nativeMode) ? View.VISIBLE : View.GONE);
            nativeAspectBtn.setContentDescription("Aspect ratio: " + nativeAspectLabel(nativeAspectMode));
        }
        if (nativeAboutBtn != null) nativeAboutBtn.setVisibility(isLive || !nativeAboutAvailable ? View.GONE : View.VISIBLE);
        if (nativeRewBtn != null) nativeRewBtn.setVisibility(isLive ? View.GONE : View.VISIBLE);
        if (nativeFwdBtn != null) nativeFwdBtn.setVisibility(isLive ? View.GONE : View.VISIBLE);
        if (nativeChPrevBtn != null) nativeChPrevBtn.setVisibility(isLive ? View.VISIBLE : View.GONE);
        if (nativeChNextBtn != null) nativeChNextBtn.setVisibility(isLive ? View.VISIBLE : View.GONE);
        // Live IPTV has no CC/audio/quality/next-episode choices — hide them entirely (the owner's
        // "no need to show sound/HD on the IPTV player"); CC/audio/quality return for
        // movies/episodes, but Next Episode exists only for EPISODES (hasNext is type-based from
        // web): movies must not show a grayed next button. Mirrors the chrome-build path.
        if (nativeCcBtn != null) nativeCcBtn.setVisibility(isLive ? View.GONE : View.VISIBLE);
        if (nativeAudioBtn != null) nativeAudioBtn.setVisibility(isLive ? View.GONE : View.VISIBLE);
        if (nativeQualityBtn != null) nativeQualityBtn.setVisibility(isLive ? View.GONE : View.VISIBLE);
        if (nativeNextBtn != null) nativeNextBtn.setVisibility(isLive || !nativeHasNext ? View.GONE : View.VISIBLE);
        if (nativeFavBtn != null) nativeFavBtn.setVisibility(isLive ? View.VISIBLE : View.GONE);
        if (nativeLiveBtn != null) nativeLiveBtn.setVisibility(isLive ? View.VISIBLE : View.GONE);
        renderNativeEpgStrip(); // refresh the live EPG strip (now/next advances) — hides itself for video
        setNativeButtonEnabled(nativeStatsBtn, nativePlayer != null);
        // Latched: once THIS playback has shown CC/audio options, a transient clear during a
        // server-seek respawn must not dim the buttons (transiently-empty menus are fine; a
        // flashing control row is not).
        nativeCcOptionsLatch = nativeCcOptionsLatch || nativeSubtitleHasOptions();
        nativeAudioOptionsLatch = nativeAudioOptionsLatch || nativeAudioHasOptions();
        setNativeButtonEnabled(nativeCcBtn, nativeSubtitleHasOptions() || nativeCcOptionsLatch);
        setNativeButtonEnabled(nativeAudioBtn, nativeAudioHasOptions() || nativeAudioOptionsLatch);
        setNativeButtonEnabled(nativeQualityBtn, isVideo && nativeHasQualityChoices);
        setNativeButtonEnabled(nativeNextBtn, isVideo && nativeHasNext);
        if (isLive && nativeFavBtn != null) { setNativeButtonEnabled(nativeFavBtn, true); applyNativeFavIcon(); }
        if (nativeElapsed != null) {
            nativeElapsed.setText(isLive ? "" : fmtNative(pos));
            nativeElapsed.setVisibility(isLive ? View.GONE : View.VISIBLE);
        }
        nativeTime.setText(!isLive ? (dur > 0 ? fmtNative(dur) : "--:--") : "");
        nativeTime.setVisibility(isLive ? View.GONE : View.VISIBLE);
        long now = System.currentTimeMillis();
        if (nativeClock != null) nativeClock.setText(fmtNativeClock(now));
        if (nativeEndsAt != null) {
            if (!isLive && dur > 0 && pos <= dur) {
                nativeEndsAt.setText(getString(R.string.ends_at, fmtNativeClock(now + ((dur - pos) * 1000))));
                nativeEndsAt.setVisibility(View.VISIBLE);
            } else if (!isLive) {
                nativeEndsAt.setText(R.string.ends_at_unknown);
                nativeEndsAt.setVisibility(View.VISIBLE);
            } else {
                nativeEndsAt.setText("");
                nativeEndsAt.setVisibility(View.GONE);
            }
        }
        if (nativePlayBtn != null) {
            boolean playing = nativePlayer.isPlaying();
            int icon = playing
                    ? R.drawable.ic_player_pause
                    : R.drawable.ic_player_play;
            boolean focused = nativePlayBtn.hasFocus();
            int stateKey = (icon * 31) + (focused ? 2 : 0) + (nativePlayBtn.isEnabled() ? 1 : 0);
            if (stateKey != nativeLastPlayBtnStateKey) {
                nativeLastPlayBtnStateKey = stateKey;
                nativePlayBtn.setTag(icon);
                nativePlayBtn.setContentDescription(playing ? "Pause" : "Play");
                setNativeButtonIcon(nativePlayBtn, icon, true, focused);
            }
        }
    }

    private DefaultRenderersFactory nativeRenderersFactory() {
        // Stock audio sink. 3.3.18 doubled the passthrough AudioTrack buffer to silence underrun
        // log lines the owner never heard; after it, pause/play on the Shield's E-AC3 passthrough
        // froze the audio clock (and the picture) for 20 s. Back to Media3's default.
        boolean decodeOnThisBox = "off".equals(nativeAudioPassthroughMode());
        return new DefaultRenderersFactory(this) {
            // Still the stock sink, told the output takes PCM only, so the box decodes and its
            // own volume works. Only the owner's Decode setting reaches this.
            @Override
            protected AudioSink buildAudioSink(Context context, boolean enableFloatOutput, boolean enableOutputParameters) {
                if (!decodeOnThisBox) return super.buildAudioSink(context, enableFloatOutput, enableOutputParameters);
                // No context here: given one, the sink reads the real output and ignores the capabilities.
                return new DefaultAudioSink.Builder()
                        .setAudioCapabilities(AudioCapabilities.DEFAULT_AUDIO_CAPABILITIES)
                        .setEnableFloatOutput(enableFloatOutput)
                        .setEnableAudioOutputPlaybackParameters(enableOutputParameters)
                        .build();
            }
        }
                .setEnableDecoderFallback(true)
                .setEnableAudioOutputPlaybackParameters(true);
    }

    private DefaultBandwidthMeter nativeBandwidthMeterForMode(String mode) {
        boolean conservative = nativeConservativePlaybackDevice();
        long estimate = "live".equals(mode)
                ? (conservative ? 5_000_000L : 12_000_000L)
                : (conservative ? 22_000_000L : 80_000_000L);
        nativeBandwidthMeter = new DefaultBandwidthMeter.Builder(this)
                .setInitialBitrateEstimate(estimate)
                .build();
        return nativeBandwidthMeter;
    }

    // ExoPlayer started on an Audio Description track (often flagged default in the file): play the
    // normal track of the same language instead, once per player. A viewer's pick wins, and AD stays
    // when it is the only track in that language (brief 121).
    private void maybeLeaveNativeAudioDescription(Tracks tracks) {
        if (nativeAudioDescriptionChecked || nativePlayer == null || !"video".equals(nativeMode)) return;
        if (nativeManualAudioIsDescription) { // the viewer chose an AD track, with or without a language
            nativeAudioDescriptionChecked = true;
            return;
        }
        if (!NativeAudioDescription.hasSelectedAudio(tracks)) return; // ask again on the next track list
        nativeAudioDescriptionChecked = true;
        int[] pick = NativeAudioDescription.normalInstead(tracks, nativeAudioDescriptionRels);
        if (pick == null) return;
        Tracks.Group group = tracks.getGroups().get(pick[0]);
        nativePlayer.setTrackSelectionParameters(nativePlayer.getTrackSelectionParameters().buildUpon()
                .setOverrideForType(new TrackSelectionOverride(group.getMediaTrackGroup(), pick[1]))
                .build());
        reportNativePlaybackIssue("trace", "audio: started on Audio Description, playing the normal track", 0L);
    }

    private void applyNativeTrackSelectionDefaults(boolean isLiveMode) {
        if (nativePlayer == null) return;
        // Manual in-player pick > saved user preference > English. The old hardcoded "en" ignored
        // the Preferences audio language entirely and re-imposed English on every player rebuild
        // (server-seek respawns), wiping a manual track choice mid-movie.
        String wantedAudioLang = !nativeManualAudioLang.isEmpty() ? nativeManualAudioLang
                : (!nativePreferredAudioLang.isEmpty() ? nativePreferredAudioLang : "");
        androidx.media3.common.TrackSelectionParameters.Builder params =
                nativePlayer.getTrackSelectionParameters().buildUpon()
                        .setPreferredAudioLanguages(wantedAudioLang.isEmpty()
                                ? new String[]{"en"} : new String[]{wantedAudioLang, "en"})
                        .setViewportSizeToPhysicalDisplaySize(true);
        if (isLiveMode && nativeConservativePlaybackDevice()) {
            params.setMaxVideoSize(1920, 1080)
                    .setMaxVideoBitrate(10_000_000);
        } else {
            params.clearVideoSizeConstraints();
        }
        if (!isLiveMode && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // Offload holds about a second of sound. When that buffer hiccups, the
            // movie plays that second again. Video keeps the normal sound path.
            params.setAudioOffloadPreferences(
                    new androidx.media3.common.TrackSelectionParameters.AudioOffloadPreferences.Builder()
                            .setAudioOffloadMode(androidx.media3.common.TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_DISABLED)
                            .build());
        }
        nativePlayer.setTrackSelectionParameters(params.build());
        // Off by default in Media3. Without it a receiver or headphones changing mid-title keeps the
        // old audio pick, and a pick the new output cannot play is silent. Jellyfin sets this too.
        androidx.media3.exoplayer.trackselection.TrackSelector selector = nativePlayer.getTrackSelector();
        if (selector instanceof androidx.media3.exoplayer.trackselection.DefaultTrackSelector) {
            androidx.media3.exoplayer.trackselection.DefaultTrackSelector audioSelector =
                    (androidx.media3.exoplayer.trackselection.DefaultTrackSelector) selector;
            audioSelector.setParameters(audioSelector.buildUponParameters()
                    .setAllowInvalidateSelectionsOnRendererCapabilitiesChange(true));
        }
    }

    private MediaItem buildNativeMediaItem() {
        MediaItem.Builder media = new MediaItem.Builder().setUri(nativeUrl);
        if ("application/x-mpegURL".equals(nativeMime)) media.setMimeType(MimeTypes.APPLICATION_M3U8);
        else if ("video/mp2t".equals(nativeMime)) media.setMimeType(MimeTypes.VIDEO_MP2T);
        else if ("video/mp4".equals(nativeMime)) media.setMimeType(MimeTypes.VIDEO_MP4);
        if ("live".equals(nativeMode)) {
            media.setLiveConfiguration(new MediaItem.LiveConfiguration.Builder()
                    .setTargetOffsetMs(nativeConservativePlaybackDevice() ? 8000L : 5000L)
                    .setMinOffsetMs(2500L)
                    .setMaxOffsetMs(nativeConservativePlaybackDevice() ? 18000L : 14000L)
                    .setMinPlaybackSpeed(0.97f)
                    .setMaxPlaybackSpeed(1.03f)
                    .build());
        }
        return media.build();
    }

    private DefaultMediaSourceFactory nativeMediaSourceFactory() {
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setAllowCrossProtocolRedirects(false)
                .setUserAgent("TriboonTV/" + BuildConfig.VERSION_NAME)
                .setConnectTimeoutMs(12000)
                // VOD read timeout is SPLIT across the playback lifecycle (see nativeVodReadTimeoutMs):
                // this is the STARTUP value; widenNativeReadTimeoutAfterFirstFrame() widens it once the
                // first frame renders. A piped remux/transcode stream is NON-resumable — if a MID-STREAM
                // socket read times out, ExoPlayer reconnects and the server replays from the start, so
                // the position jumps backward (the ~10-min dip v2.2.24 fixed). The wide post-first-frame
                // timeout rides that out on provider-connection contention. But the startup window can't
                // show that jump (playback hasn't begun), so it stays tight for a snappy failover on a
                // stalled initial connect instead of hanging the full resilience window.
                .setReadTimeoutMs("live".equals(nativeMode)
                        ? NATIVE_LIVE_READ_TIMEOUT_MS
                        : nativeVodReadTimeoutMs(false));
        nativeHttpDataSourceFactory = http;
        applyNativeHttpHostHeader();
        // Direct-play VOD reads through the pre-cache (read-only): if the detail page or Up Next
        // prefetched this stream's opening bytes, the first buffer fills from disk. Remux/
        // transcode and live never wrap — their bytes are per-spawn and must not be cache-served
        // (the key factory would also keep them unique, but not wrapping is the primary guard).
        androidx.media3.datasource.DataSource.Factory ds = http;
        if ("video".equals(nativeMode) && !nativeServerSeekMode()) {
            try {
                ds = precache().readOnlyDataSourceFactory(http);
            } catch (Throwable e) {
                // B15B-01: a cache fault never fails a start; play straight from the network.
                Log.w(TAG, "Pre-cache unavailable, playing without it: " + nativeThrowableMessage(e));
                ds = http;
            }
        }
        return new DefaultMediaSourceFactory(ds).setLoadErrorHandlingPolicy(nativeRemuxLoadErrorPolicy());
    }

    // B15B-01 (A2-2): ONE pre-cache per process. Media3 allows one SimpleCache per folder; as an
    // Activity field, a reopened app (same process, new Activity after Back twice) built a second
    // one that Media3 refuses, so every prefetch was skipped and direct play fell to remux until
    // the process died. Never released in onDestroy: a prefetch may still be writing, and a new
    // Activity's onCreate can run before the old onDestroy. Holds only the application context.
    private static final ProcessOnce<StreamPrecache> STREAM_PRECACHE = new ProcessOnce<>();

    private StreamPrecache precache() {
        final Context app = getApplicationContext();
        return STREAM_PRECACHE.get(() -> new StreamPrecache(app, "TriboonTV/" + BuildConfig.VERSION_NAME));
    }

    // Bridge entry for the web layer's prepare responses: { url, budgetMb, size }. The URL must be
    // the configured Triboon server (never an IPTV/personal host) and a DIRECT stream path — the
    // server only offers direct-play prefetches, but the shell re-checks both before spending
    // bandwidth on a bridge-supplied URL.
    private void handleNativePrefetch(String json) {
        try {
            org.json.JSONObject j = new org.json.JSONObject(json);
            long budgetMb = Math.max(0, Math.min(64, j.optLong("budgetMb", 0)));
            if (budgetMb <= 0) return;
            String url = normalizeHttpUrl(j.optString("url", ""), false);
            if (url.isEmpty() || !isTrustedServerUrl(url)) return;
            String path = Uri.parse(url).getPath();
            if (path == null || !path.startsWith("/api/stream/")) return;
            long budget = budgetMb * 1024L * 1024L;
            long size = Math.max(0, j.optLong("size", 0));
            if (size > 0) budget = Math.min(budget, size);
            precache().prefetch(url, budget);
        } catch (Exception e) {
            Log.w(TAG, "prefetchStream ignored: " + nativeThrowableMessage(e));
        }
    }

    // A remux/transcode VOD stream is a NON-resumable pipe. ExoPlayer's default silent retry re-requests
    // the same URL and the server REPLAYS from the checkpoint — that is the ~3-min backward jump the owner
    // sees. For these streams, suppress the internal retry (return C.TIME_UNSET = fatal, no retry) so the
    // error surfaces to onPlayerError, which re-mounts at the CURRENT position instead: resume forward, no
    // replay, no rewind. Direct/live streams keep the normal policy (a direct stream is rangeable, so a
    // retry resumes correctly). The logged exception makes the drop cause — SocketTimeout (throughput) vs
    // a connection close (idle) — visible on-device so the reconnect FREQUENCY can be tuned with data.
    private LoadErrorHandlingPolicy nativeRemuxLoadErrorPolicy() {
        return new DefaultLoadErrorHandlingPolicy() {
            @Override public long getRetryDelayMsFor(LoadErrorHandlingPolicy.LoadErrorInfo info) {
                if ("video".equals(nativeMode) && info != null && NativeStreamDrop.badData(info.exception)) {
                    nativeBadDataToken = nativePlaybackToken;
                }
                if ("video".equals(nativeMode) && nativeServerSeekMode()) {
                    Throwable e = info != null ? info.exception : null;
                    Log.w(TAG, "Native VOD remux load error #" + (info != null ? info.errorCount : 0) + " ("
                            + (e != null ? e.getClass().getSimpleName() + ": " + e.getMessage() : "unknown")
                            + ") — suppressing replay-retry; resuming at current position");
                    return C.TIME_UNSET;
                }
                return super.getRetryDelayMsFor(info);
            }
        };
    }

    // Re-mounting fixes a dropped connection, not a malformed container or a decoder fault — so only the
    // I/O error range (2xxx) is treated as reconnect-recoverable; anything else surfaces as a real error.
    private boolean isNativeRecoverableIoError(PlaybackException e) {
        int c = e.errorCode;
        return c >= PlaybackException.ERROR_CODE_IO_UNSPECIFIED
                && c < PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED;
    }

    // Old stream token / mount dies on Docker restart. 404/5xx must remount the title,
    // not retry the leftover URL (that is the "users got disconnected" case).
    private boolean isNativeMountGoneError(PlaybackException error) {
        Throwable t = error;
        while (t != null) {
            if (t instanceof HttpDataSource.InvalidResponseCodeException) {
                int code = ((HttpDataSource.InvalidResponseCodeException) t).responseCode;
                if (code == 404 || code == 500 || code == 502 || code == 503) return true;
            }
            t = t.getCause();
        }
        return false;
    }

    // Bound the reconnect-resume so a genuinely dead source cannot loop forever: at most 6 resumes per 90s,
    // then let the error surface (auto-advance takes over). The owner's ~1 drop / 3-4 min is far under this.
    private boolean nativeAllowReconnectResume() {
        long now = SystemClock.elapsedRealtime();
        if (nativeReconnectWindowStartMs <= 0L || now - nativeReconnectWindowStartMs > 90000L) {
            nativeReconnectWindowStartMs = now;
            nativeReconnectCount = 0;
        }
        if (nativeReconnectCount >= 6) return false;
        nativeReconnectCount++;
        return true;
    }

    private void applyNativeHttpHostHeader() {
        if (nativeHttpDataSourceFactory == null) return;
        java.util.HashMap<String, String> headers = new java.util.HashMap<>();
        if (hostHeaderSafe(nativeHostHeader)) headers.put("Host", nativeHostHeader);
        nativeHttpDataSourceFactory.setDefaultRequestProperties(headers);
    }

    // VOD socket read timeout, split across the playback lifecycle. Heavy 4K can legitimately be slow
    // to deliver its first meaningful read (moov-at-tail, lossless-audio remux), so it stays generous
    // throughout. Standard VOD keeps the proven tighter STARTUP timeout so a stalled initial connect
    // fails over fast (a snappy start — the pre-v2.2.24 behaviour), then widens after the first frame:
    // there a mid-stream read stall must ride out provider-connection contention rather than reconnect
    // + replay-from-start (the ~10-min backward jump v2.2.24 fixed). Startup can't show that jump —
    // playback hasn't begun — so a short startup timeout is safe and only makes a bad start recover
    // sooner instead of hanging the full 30s.
    private int nativeVodReadTimeoutMs(boolean established) {
        if (nativeLikelyHeavyVod()) return 45000;
        return established ? 30000 : 18000;
    }

    // Once the first frame renders, widen the live HTTP data-source read timeout so a mid-stream stall
    // is ridden out (playing from the deep buffer) instead of triggering the reconnect/replay-from-start
    // backward jump. New DataSource instances (reconnects, later segments) pick up the widened value;
    // idempotent, so calling it from every "first frame" signal is fine.
    private void widenNativeReadTimeoutAfterFirstFrame() {
        if (nativeHttpDataSourceFactory != null && "video".equals(nativeMode)) {
            nativeHttpDataSourceFactory.setReadTimeoutMs(nativeVodReadTimeoutMs(true));
        }
    }

    private DefaultLoadControl nativeLoadControlForMode(String mode) {
        boolean conservative = nativeConservativePlaybackDevice();
        boolean video = "video".equals(mode);
        boolean heavyVod = video && nativeLikelyHeavyVod();
        int minMs = video ? (conservative ? (heavyVod ? 14000 : 5000) : (heavyVod ? 22000 : 5000)) : 8000;
        int maxMs = video ? (conservative ? (heavyVod ? 75000 : 30000) : (heavyVod ? 120000 : 75000)) : 60000;
        int startMs = video ? (conservative ? (heavyVod ? 1800 : 1200) : (heavyVod ? 1400 : 900)) : (conservative ? 1800 : 1400);
        int rebufferMs = video ? (conservative ? (heavyVod ? 3500 : 3000) : (heavyVod ? 3000 : 1800)) : (conservative ? 3500 : 3000);
        // Buffer the player holds is DERIVED from the owner's "read-ahead goal" (Settings →
        // Streaming performance) for THIS resolution: goalSec × the file's real bitrate, CLAMPED to
        // a safe share of THIS device's RAM. So a 300 s goal gives a deep buffer on a Shield while a
        // cheap box stays small — it scales with the setting AND the device instead of a hard-coded
        // constant. Falls back to a device-tier default when the goal/duration is unknown (older
        // server, live, or not-yet-probed). maxMs follows the same goal.
        int ceilMb = nativeBufferCeilingMb(conservative, heavyVod);
        int defTargetMb = Math.min(ceilMb, video ? (conservative ? (heavyVod ? 72 : 24) : (heavyVod ? 384 : 96)) : (conservative ? 24 : 48));
        int targetMb = defTargetMb;
        if (video && nativeBufferGoalSec > 0) {
            int floorMb = Math.min(ceilMb, conservative ? 24 : 48);
            if (nativePlaybackDurationSec > 0 && nativePlaybackSizeBytes > 0) {
                double bytesPerSec = nativePlaybackSizeBytes / nativePlaybackDurationSec;
                long goalMb = (long) (nativeBufferGoalSec * bytesPerSec / (1024.0 * 1024.0));
                targetMb = (int) Math.max(floorMb, Math.min(ceilMb, goalMb));
            } else {
                // Duration unknown — a first-time play (no watch row, server sends no duration) so
                // the exact size/duration bitrate isn't available yet. Estimate the byte budget from
                // a typical bitrate for this resolution tier so the deep buffer engages on the FIRST
                // play, not only on re-watches. ~48 Mbps 4K / ~13 Mbps 1080p / ~5 Mbps SD-ish.
                double estBytesPerSec = heavyVod ? 6.0 * 1024 * 1024 : (conservative ? 0.65 * 1024 * 1024 : 1.6 * 1024 * 1024);
                long goalMb = (long) (nativeBufferGoalSec * estBytesPerSec / (1024.0 * 1024.0));
                targetMb = (int) Math.max(floorMb, Math.min(ceilMb, Math.max(defTargetMb, goalMb)));
            }
            maxMs = (int) Math.max(30000L, Math.min(conservative ? 120000L : 300000L, nativeBufferGoalSec * 1000L));
        }
        targetMb = Math.max(16, Math.min(ceilMb, targetMb));
        // Time-priority ignores targetBytes until maxMs is filled. 4K at a 120–300s goal
        // can grow past the RAM ceiling and reboot a Shield. Size wins on heavy VOD.
        if (heavyVod && !conservative) maxMs = Math.min(maxMs, 90000);
        // A remux/transcode is one fMP4 response that cannot resume. Home networks drop a socket
        // left idle for about a minute, so the classic full-buffer pause (stop at maxMs, wait for
        // minMs) killed it every 90-120s and the reconnect threw the buffer away. Keep reading in
        // small sips at the top of the buffer instead; targetBytes still bounds memory.
        boolean steadyRead = video && nativeServerSeekMode();
        if (steadyRead) minMs = maxMs;
        int targetBytes = (int) Math.min(Integer.MAX_VALUE, (long) targetMb * 1024 * 1024); // long math: no overflow if a future tier raises the ceiling past 2047MB
        int backBufferMs = video ? (conservative ? (heavyVod ? 4000 : 3000) : (heavyVod ? (ceilMb <= 140 ? 4000 : 8000) : 8000)) : 3000;
        if (video) {
            long maxHeapMb = Runtime.getRuntime().maxMemory() / (1024L * 1024L);
            Log.i(TAG, "Native VOD buffer profile quality=" + nativeQualityLabel
                    + " sizeMB=" + nativePlaybackSizeBytes / (1024 * 1024)
                    + " conservative=" + conservative
                    + " goalSec=" + nativeBufferGoalSec
                    + " maxHeapMB=" + maxHeapMb
                    + " ceilMB=" + ceilMb
                    + " targetMB=" + targetMb
                    + " maxMs=" + maxMs
                    + " steadyRead=" + steadyRead
                    + " backBufferMs=" + backBufferMs);
        }
        return new DefaultLoadControl.Builder()
                .setBufferDurationsMs(minMs, maxMs, startMs, rebufferMs)
                .setTargetBufferBytes(targetBytes)
                .setBackBuffer(backBufferMs, false)
                .setPrioritizeTimeOverSizeThresholds(!heavyVod && !steadyRead)
                .build();
    }

    // Safe upper bound for the on-device video buffer: bounded by BOTH device RAM (~22%) AND
    // the ART Java heap limit (DefaultAllocator allocates its 64KB chunks on the Java heap, NOT
    // native RAM — ignoring maxMemory() caused OutOfMemoryError on fast 60GB+ 4K remuxes).
    private int nativeBufferCeilingMb(boolean conservative, boolean heavyVod) {
        long totalRamMb = 2048;
        boolean lowRam = false;
        try {
            android.app.ActivityManager am = (android.app.ActivityManager) getSystemService(ACTIVITY_SERVICE);
            if (am != null) {
                lowRam = am.isLowRamDevice();
                android.app.ActivityManager.MemoryInfo mi = new android.app.ActivityManager.MemoryInfo();
                am.getMemoryInfo(mi);
                if (mi.totalMem > 0) totalRamMb = mi.totalMem / (1024 * 1024);
            }
        } catch (Exception ignored) { }
        if (totalRamMb <= 1600) lowRam = true;
        long maxHeapBytes = Runtime.getRuntime().maxMemory();
        long maxHeapMb = (maxHeapBytes > 0 && maxHeapBytes < (16L * 1024L * 1024L * 1024L))
                ? (maxHeapBytes / (1024L * 1024L))
                : 256L;
        long byRam = totalRamMb * 22 / 100;
        // Leave >=96MB of Java heap headroom for WebView, UI bitmaps, extractors, and GC;
        // also keep ExoPlayer's chunk pool <=42% of the ART heap cap so 64KB chunk allocation
        // never hits OOM mid-remux.
        long byHeap = Math.min((maxHeapMb * 42L) / 100L, Math.max(24L, maxHeapMb - 96L));
        int tierCap = conservative ? (heavyVod ? 96 : 48) : (heavyVod ? 384 : 200);
        int cap = (int) Math.min(tierCap, Math.min(byRam, byHeap));
        if (lowRam) cap = Math.min(cap, heavyVod ? 48 : 32);
        int floor = lowRam ? 16 : (conservative ? 24 : 32);
        return Math.max(floor, cap);
    }

    private boolean nativeLikelyHeavyVod() {
        if (nativePlaybackSizeBytes >= 18L * 1024L * 1024L * 1024L) return true;
        String label = nativeQualityLabel == null ? "" : nativeQualityLabel.toLowerCase(Locale.US);
        return label.contains("2160") || label.contains("4k") || label.contains("uhd");
    }

    private void addNativeFallback(String url, String mime, String primaryUrl, String hostHeader) {
        String u = url == null ? "" : url.trim();
        if (u.isEmpty() || u.equals(primaryUrl)) return;
        for (String existing : nativeFallbackUrls) {
            if (u.equals(existing)) return;
        }
        nativeFallbackUrls.add(u);
        nativeFallbackMimes.add(mime == null ? "" : mime.trim());
        nativeFallbackHostHeaders.add(hostHeaderSafe(hostHeader) ? hostHeader.trim() : "");
    }

    private String nativePlaybackErrorMessage(PlaybackException error) {
        if (error == null) return "playback failed";
        Throwable t = error;
        while (t != null) {
            if (t instanceof HttpDataSource.InvalidResponseCodeException) {
                HttpDataSource.InvalidResponseCodeException http =
                        (HttpDataSource.InvalidResponseCodeException) t;
                String reason = nativeHeader(http.headerFields, "x-triboon-iptv-error");
                if (reason == null || reason.trim().isEmpty()) {
                    if (!"live".equals(nativeMode) && http.responseCode == 404) {
                        reason = "mount not found";
                    } else {
                        reason = http.responseCode == 401 || http.responseCode == 403
                                ? "provider rejected this channel"
                                : "live stream unavailable";
                    }
                }
                return reason + " (HTTP " + http.responseCode + ")";
            }
            t = t.getCause();
        }
        boolean textOn = false;
        try {
            textOn = nativePlayer != null && nativePlayer.getCurrentTracks().isTypeSelected(C.TRACK_TYPE_TEXT);
        } catch (RuntimeException ignored) {}
        String timeout = NativeTimeoutReason.describe(error, nativeAudioOutputText, textOn);
        if (timeout != null) return timeout;
        String name = error.getErrorCodeName();
        return name == null || name.isEmpty() ? "playback failed" : name;
    }

    private String nativeIoCause(PlaybackException error) {
        Throwable root = error;
        while (root != null && root.getCause() != null && root.getCause() != root) root = root.getCause();
        if (root == null || root == error) return "";
        String detail = root.getMessage();
        return root.getClass().getSimpleName() + (detail == null || detail.isEmpty() ? "" : ": " + detail);
    }

    private String nativeHeader(Map<String, List<String>> headers, String wanted) {
        if (headers == null || wanted == null) return "";
        for (Map.Entry<String, List<String>> e : headers.entrySet()) {
            if (e.getKey() == null || !wanted.equalsIgnoreCase(e.getKey())) continue;
            List<String> vals = e.getValue();
            if (vals != null && !vals.isEmpty() && vals.get(0) != null) return vals.get(0);
        }
        return "";
    }

    private boolean tryNativeLiveFallback() {
        if (!"live".equals(nativeMode) || nativePlayer == null) return false;
        if (nativeFallbackIndex >= nativeFallbackUrls.size()) return false;
        String nextUrl = nativeFallbackUrls.get(nativeFallbackIndex);
        String nextMime = nativeFallbackIndex < nativeFallbackMimes.size()
                ? nativeFallbackMimes.get(nativeFallbackIndex) : "";
        String nextHostHeader = nativeFallbackIndex < nativeFallbackHostHeaders.size()
                ? nativeFallbackHostHeaders.get(nativeFallbackIndex) : "";
        nativeFallbackIndex++;
        nativeTriedFallback = true;
        nativeUrl = nextUrl;
        nativeHostHeader = hostHeaderSafe(nextHostHeader) ? nextHostHeader : "";
        nativeMime = nextMime == null ? "" : nextMime;
        nativeQualityLabel = "LIVE";
        nativeLiveUnhealthySinceMs = 0L;
        nativeLiveStarted = false;
        nativeLiveLastRecoveryMs = SystemClock.elapsedRealtime();
        Log.w(TAG, "Live playback switching to fallback " + nativeFallbackIndex + "/" + nativeFallbackUrls.size());
        nativeLivePlayingSinceMs = 0L;
        nativePlayer.stop();
        nativePlayer.clearMediaItems();
        applyNativeHttpHostHeader();
        if (nativePlayerBadge != null) nativePlayerBadge.setText(R.string.live);
        if (nativeChromeQuality != null) nativeChromeQuality.setText(R.string.live);
        nativePlayer.setMediaItem(buildNativeMediaItem());
        nativePlayer.prepare();
        nativePlayer.play();
        return true;
    }

    private void recoverNativeLivePlayback(String reason) {
        if (!"live".equals(nativeMode) || nativePlayer == null || nativeUrl == null || nativeUrl.isEmpty()) return;
        if (!nativePlayer.getPlayWhenReady()) { nativeLiveUnhealthySinceMs = 0L; return; }
        long now = SystemClock.elapsedRealtime();
        if (now - nativeLiveLastRecoveryMs < NATIVE_LIVE_RECOVERY_COOLDOWN_MS) return;
        if (tryNativeLiveFallback()) return;
        if (nativeLiveRecoveryCount >= 6) {
            nativeLiveUnhealthySinceMs = 0L;
            nativeLivePlayingSinceMs = 0L;
            String errDetail = (reason == null || reason.isEmpty())
                    ? "Live channel stalled"
                    : ("Live channel stalled (" + reason + ")");
            reportNativePlaybackIssue("live", errDetail + " — recovery exhausted", 0L);
            closeNativePlayback(false);
            if (web != null) {
                web.evaluateJavascript("window.__tvNativeLiveError && __tvNativeLiveError("
                        + org.json.JSONObject.quote(errDetail) + ")", null);
            }
            return;
        }
        nativeLiveRecoveryCount++;
        nativeLiveLastRecoveryMs = now;
        nativeLivePlayingSinceMs = 0L;
        reportNativePlaybackIssue("live", reason == null ? "live tv stalled" : reason, 0L);
        nativeLiveUnhealthySinceMs = 0L;
        nativePlayer.stop();
        nativePlayer.clearMediaItems();
        nativePlayer.setMediaItem(buildNativeMediaItem());
        nativePlayer.prepare();
        nativePlayer.play();
    }

    private void reportNativePlaybackIssue(String kind, String detail, long sec) {
        if (web == null || kind == null) return;
        web.evaluateJavascript("window.__tvPlaybackIssue && __tvPlaybackIssue("
                + org.json.JSONObject.quote(kind) + ","
                + org.json.JSONObject.quote(detail == null ? "" : detail) + ","
                + Math.max(0L, sec) + ")", null);
    }

    private void onNativeAudioOutputChanged() {
        nativePlaybackCapsCache = null;
        if (web != null) web.evaluateJavascript("window.__tvAudioOutputChanged && __tvAudioOutputChanged()", null);
    }

    private boolean tryNativeLiveAudioRemuxFallback() {
        if (!"live".equals(nativeMode) || nativePlayer == null) return false;
        for (int i = nativeFallbackIndex; i < nativeFallbackUrls.size(); i++) {
            String candUrl = nativeFallbackUrls.get(i);
            String candMime = i < nativeFallbackMimes.size() ? nativeFallbackMimes.get(i) : "";
            if ((candUrl != null && candUrl.contains("/api/iptv/stream/")) || "video/mp4".equals(candMime)) {
                nativeFallbackIndex = i;
                return tryNativeLiveFallback();
            }
        }
        return false;
    }

    // Picture with no sound is not a player error, so nothing else recovers it. Runs after the
    // listener callback: both recoveries below stop this player.
    private void onNativeNoPlayableAudio(ExoPlayer player, long playbackToken, String names) {
        new Handler(Looper.getMainLooper()).post(() -> {
            if (player != nativePlayer || playbackToken != nativePlaybackToken) return;
            String detail = "this device cannot play the audio (" + names + ")";
            if ("video".equals(nativeMode)) {
                requestNativeAudioRescue(detail, false);
            } else if ("live".equals(nativeMode) && !nativeUrl.equals(nativeAudioRescueUrl)) {
                nativeAudioRescueUrl = nativeUrl;
                reportNativePlaybackIssue("audio", detail, 0L);
                if (!tryNativeLiveAudioRemuxFallback()) tryNativeLiveFallback();
            }
        });
    }

    private void scheduleNativeLiveSilentTrackCheck(final ExoPlayer player, final long playbackToken, final String checkedUrl) {
        if (player == null || !"live".equals(nativeMode) || checkedUrl == null || checkedUrl.isEmpty()) return;
        nativeProgress.postDelayed(() -> {
            if (player != nativePlayer || playbackToken != nativePlaybackToken || !"live".equals(nativeMode)) return;
            if (!checkedUrl.equals(nativeUrl) || checkedUrl.equals(nativeAudioRescueUrl)) return;
            if (!player.isPlaying()) return;
            try {
                Tracks tracks = player.getCurrentTracks();
                if (tracks != null && tracks.containsType(C.TRACK_TYPE_VIDEO) && !tracks.containsType(C.TRACK_TYPE_AUDIO)) {
                    nativeAudioRescueUrl = checkedUrl;
                    reportNativePlaybackIssue("audio", "live stream has no audio track — trying alternate stream", 0L);
                    tryNativeLiveFallback();
                }
            } catch (Throwable ignored) {}
        }, 3000L);
    }

    // No answer counts as no: a plain HDR copy looks right on every screen, Dolby Vision only on some.
    private boolean nativeDisplayShowsDolbyVision() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return false;
        try {
            android.view.Display.HdrCapabilities hdr = getWindowManager().getDefaultDisplay().getHdrCapabilities();
            if (hdr == null) return false;
            for (int type : hdr.getSupportedHdrTypes()) {
                if (type == android.view.Display.HdrCapabilities.HDR_TYPE_DOLBY_VISION) return true;
            }
        } catch (Exception e) {
            Log.w(TAG, "HDR capabilities unavailable: " + e.getMessage());
        }
        return false;
    }

    // Web owns the rescue (it builds the URL and allows one per source). A page without the handler
    // (server older than this APK) gets the normal error, worded as a decoder fault so its own
    // low-power path can move to a remux. Without it a non-fatal case stayed silent with no recovery.
    private boolean requestNativeAudioRescue(String detail, boolean fatal) {
        if (web == null || !"video".equals(nativeMode) || nativeUrl == null) return false;
        if (nativeUrl.equals(nativeAudioRescueUrl)) return false;
        nativeAudioRescueUrl = nativeUrl;
        long pos = nativePosSeconds();
        long dur = nativeDurSeconds();
        web.evaluateJavascript("!!(window.__tvNativeAudioUnplayable && (__tvNativeAudioUnplayable("
                + org.json.JSONObject.quote(detail) + "," + nativeSafePosPrecise() + "," + dur + ","
                + nativePlaybackToken + "," + fatal + "),true))", handled -> {
            if (!"true".equals(handled)) notifyNativeVideoError(fatal ? detail : "no audio decoder: " + detail, pos, dur);
        });
        return true;
    }

    private void notifyNativeVideoError(String msg, long pos, long dur) {
        if (nativeVideoErrorNotified) return;
        nativeVideoErrorNotified = true;
        nativeVideoErrorReportedAtMs = SystemClock.elapsedRealtime();
        reportNativePlaybackIssue("crash", msg == null || msg.isEmpty() ? "the player stopped" : msg, 0L);
        String title = nativePlaybackTitle;
        String backdropUrl = nativePlaybackBackdropUrl;
        String kind = nativeKind;
        String quality = nativeQualityLabel;
        long startOffsetMs = nativeStartOffsetMs;
        long playbackToken = nativePlaybackToken;
        // Keep ExoPlayer alive so a quiet same-source remount can reuse it. Releasing here forced
        // a full 4K rebuild (~30s) on pause/resume IO. After a real start, do not show the
        // circling loader — that is the "stuck on circles" the owner hit.
        enterNativeFullscreenMode();
        if (nativeVideoStarted) hideNativeLoading();
        else showNativeLoading(title, backdropUrl);
        web.evaluateJavascript("window.__tvNativeVideoError && __tvNativeVideoError("
                + org.json.JSONObject.quote(msg == null || msg.isEmpty() ? "native startup stalled" : msg)
                + "," + nativeSafePosPrecise() + "," + dur + "," + playbackToken + ")", null);
    }

    private float nativeShiftFromUrl(String url) {
        try {
            String shift = Uri.parse(url).getQueryParameter("shift");
            return shift == null ? 0f : Float.parseFloat(shift);
        } catch (Exception e) {
            return 0f;
        }
    }

    private void loadNativeSubtitleOverlay(String url) {
        loadNativeSubtitleOverlay(url, false);
    }

    // silent = startup auto-CC: at play start the server's subtitle search is still warming, so
    // the FIRST fetch frequently 504s — that used to toast "Subtitles could not load" seconds
    // into every auto-CC playback and give up. Startup loads now retry quietly (4s/9s) and only
    // MANUAL picks toast, and only after the retries are exhausted.
    private int bumpNativeSubtitleLoadToken() {
        nativeSubtitleLoadToken++;
        disconnectNativeSubtitleFetch();
        return nativeSubtitleLoadToken;
    }

    private void disconnectNativeSubtitleFetch() {
        HttpURLConnection c;
        synchronized (nativeSubtitleFetchLock) {
            c = nativeSubtitleConn;
            nativeSubtitleConn = null;
        }
        if (c != null) {
            try { c.disconnect(); } catch (Exception ignored) {}
        }
    }

    private static String subtitleOverlayKey(String url) {
        if (url == null || url.isEmpty()) return "";
        int q = url.indexOf('?');
        return q < 0 ? url : url.substring(0, q);
    }

    private void loadNativeSubtitleOverlay(String url, boolean silent) {
        final String cleanUrl = stripNativeQueryParam(url, "shift");
        final int token = bumpNativeSubtitleLoadToken();
        final String key = subtitleOverlayKey(cleanUrl);
        // Same caption file, just a fresher copy (auto-sync or a remount).
        // Leave the current line up. Blanking here is why the words vanished
        // a minute after you picked them, and stayed gone if the new file failed.
        final boolean sameTrack = !key.isEmpty() && key.equals(nativeSubtitleLoadedKey)
                && !nativeSubtitleCues.isEmpty();
        if (!sameTrack) {
            nativeSubtitleCues.clear();
            nativeSubtitleLoadedKey = "";
            nativeLastSubtitleText = "";
            nativeLastSubtitleVisibility = View.GONE;
            if (nativeSubtitleOverlay != null) {
                nativeSubtitleOverlay.setText("");
                nativeSubtitleOverlay.setVisibility(View.GONE);
            }
        }
        if (cleanUrl.isEmpty()) return;
        final ValidatedNativeUrl subtitleUrl;
        try {
            subtitleUrl = validateNativeSubtitleOverlayUrl(cleanUrl, nativeSubtitleHostHeader);
        } catch (Exception e) {
            Log.w(TAG, "Subtitles could not load: " + redactNativeLogMessage(e.getMessage()));
            if (!sameTrack) clearNativeSubtitleOverlay();
            if (!silent) showNativePlayerToast("Subtitles could not load");
            return;
        }
        loadNativeSubtitleOverlayAttempt(subtitleUrl, cleanUrl, token, silent, 0);
    }

    private void loadNativeSubtitleOverlayAttempt(ValidatedNativeUrl subtitleUrl, String cleanUrl,
                                                  int token, boolean silent, int attempt) {
        final String fetchUrl = subtitleUrl.connectUrl;
        final String hostHeader = hostHeaderSafe(subtitleUrl.hostHeader) ? subtitleUrl.hostHeader : "";
        new Thread(() -> {
            HttpURLConnection c = null;
            try {
                if (token != nativeSubtitleLoadToken) return;
                c = (HttpURLConnection) new URL(fetchUrl).openConnection();
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(7000);
                c.setReadTimeout(nativeSubtitleReadTimeoutMs(cleanUrl));
                c.setRequestProperty("Accept", "text/vtt,text/plain,*/*");
                if (hostHeaderSafe(hostHeader)) {
                    c.setRequestProperty("Host", hostHeader);
                }
                synchronized (nativeSubtitleFetchLock) {
                    if (token != nativeSubtitleLoadToken) {
                        try { c.disconnect(); } catch (Exception ignored) {}
                        return;
                    }
                    nativeSubtitleConn = c;
                }
                int status = c.getResponseCode();
                String currentBase = cleanUrl;
                for (int hop = 0; hop < 5 && (status == 301 || status == 302 || status == 303 || status == 307 || status == 308); hop++) {
                    if (token != nativeSubtitleLoadToken) return;
                    String loc = c.getHeaderField("Location");
                    try { c.disconnect(); } catch (Exception ignored) {}
                    if (loc == null || loc.trim().isEmpty()) {
                        throw new java.io.IOException("subtitle redirect missing location (" + status + ")");
                    }
                    String nextRaw = new URL(new URL(currentBase), loc).toString();
                    ValidatedNativeUrl nextValidated = validateNativeSubtitleOverlayUrl(nextRaw, null);
                    currentBase = nextRaw;
                    c = (HttpURLConnection) new URL(nextValidated.connectUrl).openConnection();
                    c.setInstanceFollowRedirects(false);
                    c.setConnectTimeout(7000);
                    c.setReadTimeout(nativeSubtitleReadTimeoutMs(cleanUrl));
                    c.setRequestProperty("Accept", "text/vtt,text/plain,*/*");
                    if (hostHeaderSafe(nextValidated.hostHeader)) {
                        c.setRequestProperty("Host", nextValidated.hostHeader);
                    }
                    synchronized (nativeSubtitleFetchLock) {
                        if (token != nativeSubtitleLoadToken) {
                            try { c.disconnect(); } catch (Exception ignored) {}
                            return;
                        }
                        nativeSubtitleConn = c;
                    }
                    status = c.getResponseCode();
                }
                if (token != nativeSubtitleLoadToken) return;
                String body;
                body = readNativeSubtitleResponse(c, status >= 400, token);
                if (status >= 400) {
                    java.io.IOException fail = new java.io.IOException("subtitle HTTP " + status + ": " + subtitleErrorSnippet(body));
                    // 404 = a definitive per-title miss — retrying can't help; 5xx/429 = warming.
                    if (status == 404) throw new NativeSubtitleDefinitiveMiss(fail.getMessage());
                    throw fail;
                }
                java.util.ArrayList<NativeCue> cues = parseNativeVtt(body);
                final boolean growing = NativeSideSubtitle.isSideFile(cleanUrl);
                runOnUiThread(() -> {
                    if (token != nativeSubtitleLoadToken) return;
                    final boolean refresh = growing && subtitleOverlayKey(cleanUrl).equals(nativeSubtitleLoadedKey);
                    nativeSubtitleCues.clear();
                    nativeSubtitleCues.addAll(cues);
                    rebuildNativeSubtitleIndex();
                    // A file that arrives mid-episode must follow the picture now.
                    // Leaving the clock at 0 makes the opening line show half an hour later.
                    // A re-read of the same growing file keeps the clock it already has.
                    if (!refresh) {
                        nativeSubtitleSlipMs = 0L;
                        nativeSubtitleShownMs = -1L;
                        nativeSubtitleShownWallMs = 0L;
                    }
                    nativeSubtitleLoadedKey = subtitleOverlayKey(cleanUrl);
                    nativeSubtitleHandler.removeCallbacks(nativeSubtitleTick);
                    updateNativeSubtitleOverlay();
                    if (!nativeSubtitleCues.isEmpty()) nativeSubtitleHandler.postDelayed(nativeSubtitleTick, 250);
                    // Brief 143: the remux's side file grows as the remux reads ahead; read it again
                    // while this track stays on (a new pick bumps the token and ends the chain).
                    if (growing) {
                        nativeSideSubtitleFails = 0;
                        final int reads = attempt < 0 ? -attempt : 0;
                        nativeSubtitleHandler.postDelayed(() -> {
                            if (token != nativeSubtitleLoadToken) return;
                            // The picture time rides along: the server reads a local file ahead of it.
                            ValidatedNativeUrl next = subtitleUrl;
                            try {
                                next = validateNativeSubtitleOverlayUrl(
                                        NativeSideSubtitle.withAt(cleanUrl, nativeDisplayPositionMs() / 1000.0), nativeSubtitleHostHeader);
                            } catch (Exception ignored) {}
                            loadNativeSubtitleOverlayAttempt(next, cleanUrl, token, true, -(reads + 1));
                        }, NativeSideSubtitle.nextReadMs(reads, nativeSideSubtitleAheadSeconds()));
                    }
                });
            } catch (Exception e) {
                if (token != nativeSubtitleLoadToken || nativeSubtitleFetchCancelled(e)) return;
                Log.w(TAG, "Subtitles could not load: " + redactNativeLogMessage(e.getMessage()));
                // Brief 143: the side file of a remux that is still starting answers 404 for a moment;
                // only a 404 from anything else is a definitive miss.
                final boolean definitive = e instanceof NativeSubtitleDefinitiveMiss && !NativeSideSubtitle.isSideFile(cleanUrl);
                // Surface the server's ACTIONABLE reason on the TV instead of a generic toast —
                // "OpenSubtitles login failed — check the username/password" beats "could not
                // load" when the fix is a settings field (the server embeds it in the error body).
                final String reason = nativeSubtitleToastText(e.getMessage());
                runOnUiThread(() -> {
                    if (token != nativeSubtitleLoadToken) return;
                    if (attempt < 0 && !definitive) { // a re-read of a growing side file: try again later
                        // Second check 3.5.7: not forever (a mount gone after a swap, a server restart).
                        if (NativeSideSubtitle.stopRereads(++nativeSideSubtitleFails)) return;
                        nativeSubtitleHandler.postDelayed(() -> {
                            if (token != nativeSubtitleLoadToken) return;
                            loadNativeSubtitleOverlayAttempt(subtitleUrl, cleanUrl, token, true, attempt);
                        }, NativeSideSubtitle.nextReadMs(-attempt, nativeSideSubtitleAheadSeconds()));
                        return;
                    }
                    if (!definitive && NativeSideSubtitle.isSideFile(cleanUrl) && attempt < 3) {
                        nativeSubtitleHandler.postDelayed(() -> {
                            if (token != nativeSubtitleLoadToken) return;
                            loadNativeSubtitleOverlayAttempt(subtitleUrl, cleanUrl, token, silent, attempt + 1);
                        }, attempt == 0 ? 700 : (attempt == 1 ? 1800 : 3500));
                        return;
                    }
                    if (!definitive && attempt < 2) { // 3 attempts total, 4s then 9s apart
                        nativeSubtitleHandler.postDelayed(() -> {
                            if (token != nativeSubtitleLoadToken) return;
                            loadNativeSubtitleOverlayAttempt(subtitleUrl, cleanUrl, token, silent, attempt + 1);
                        }, attempt == 0 ? 4000 : 9000);
                        return;
                    }
                    if (nativeSubtitleCues.isEmpty()) clearNativeSubtitleOverlay();
                    if (NativeSideSubtitle.isSideFile(cleanUrl) && nativeSubtitleCues.isEmpty() && web != null) {
                        web.evaluateJavascript("window.__tvNativeLastSubSeq=" + nativeSubtitleSeq + ";", null);
                    }
                    // Second check 3.5.7: the file's side file never loaded (a track the remux cannot
                    // carry, a mount gone): the page goes online, as for a direct-play track that fails.
                    if (NativeSideSubtitle.isSideFile(cleanUrl) && nativeSubtitleCues.isEmpty() && web != null) {
                        web.evaluateJavascript("window.__tvNativeFileSubtitleFailed && window.__tvNativeFileSubtitleFailed("
                                + jsQuote(nativeSubtitleRel) + "," + jsQuote("the file's subtitle did not load") + "," + nativePlaybackToken + ")", null);
                        return;
                    }
                    if (!silent) Toast.makeText(this, reason, Toast.LENGTH_LONG).show();
                });
            } finally {
                synchronized (nativeSubtitleFetchLock) {
                    if (nativeSubtitleConn == c) nativeSubtitleConn = null;
                }
                if (c != null) {
                    try { c.disconnect(); } catch (Exception ignored) {}
                }
            }
        }, "triboon-subtitles").start();
    }

    private static final class NativeSubtitleDefinitiveMiss extends java.io.IOException {
        NativeSubtitleDefinitiveMiss(String m) { super(m); }
    }

    private boolean nativeSubtitleFetchCancelled(Exception e) {
        String msg = e == null ? "" : String.valueOf(e.getMessage());
        return msg.contains("subtitle fetch cancelled");
    }

    // Turn a subtitle-load exception into a user-worthy toast: the server route embeds the real
    // reason in its error body ("OpenSubtitles login failed — check the username/password…",
    // "daily download quota reached…"), which reaches us as "subtitle HTTP <status>: <reason>".
    private String nativeSubtitleToastText(String msg) {
        String fallback = "Subtitles could not load";
        if (msg == null) return fallback;
        int i = msg.indexOf("subtitle HTTP ");
        if (i < 0) return fallback;
        int colon = msg.indexOf(": ", i);
        if (colon < 0) return fallback;
        String reason = redactNativeLogMessage(msg.substring(colon + 2)).trim();
        // The snippet is usually the raw JSON error body — pull the "error" field's text out.
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("\"error\"\\s*:\\s*\"([^\"]+)\"").matcher(reason);
        if (m.find()) reason = m.group(1).trim();
        if (reason.isEmpty() || reason.startsWith("{") || reason.length() < 8) return fallback;
        return reason.length() > 120 ? reason.substring(0, 119) + "…" : reason;
    }

    private int nativeSubtitleReadTimeoutMs(String url) {
        String raw = url == null ? "" : url;
        return raw.contains("/api/subtitle/") ? 135000 : 20000;
    }

    private String readNativeSubtitleResponse(HttpURLConnection c, boolean errorStream) throws java.io.IOException {
        return readNativeSubtitleResponse(c, errorStream, nativeSubtitleLoadToken);
    }

    private String readNativeSubtitleResponse(HttpURLConnection c, boolean errorStream, int token) throws java.io.IOException {
        StringBuilder sb = new StringBuilder();
        java.io.InputStream in = errorStream ? c.getErrorStream() : c.getInputStream();
        if (in == null) return "";
        try (java.io.BufferedReader br = new java.io.BufferedReader(
                new java.io.InputStreamReader(in, java.nio.charset.StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                if (token != nativeSubtitleLoadToken) {
                    try { c.disconnect(); } catch (Exception ignored) {}
                    throw new java.io.IOException("subtitle fetch cancelled");
                }
                if (sb.length() < 4 * 1024 * 1024) sb.append(line).append('\n');
            }
        }
        return sb.toString();
    }

    private String subtitleErrorSnippet(String body) {
        String s = String.valueOf(body == null ? "" : body).replaceAll("\\s+", " ").trim();
        if (s.length() > 180) s = s.substring(0, 180);
        return redactNativeLogMessage(s);
    }

    private String redactNativeLogMessage(String msg) {
        return String.valueOf(msg == null ? "" : msg)
                .replaceAll("(?i)([?&](?:t|key|token|apikey|api_key|password|pass)=)[^&\\s]+", "$1[redacted]");
    }

    private void clearNativeSubtitleOverlay() {
        boolean hadLine = nativeSubtitleCues != null && !nativeSubtitleCues.isEmpty();
        bumpNativeSubtitleLoadToken();
        nativeSubtitleHandler.removeCallbacks(nativeSubtitleTick);
        nativeSubtitleCues.clear();
        if (hadLine) {
            reportNativePlaybackIssue("subs", "subtitle line wiped before a new file arrived", 0);
        }
        nativeSubtitleLoadedKey = "";
        nativeLastSubtitleText = "";
        nativeLastSubtitleVisibility = View.GONE;
        if (nativeSubtitleOverlay != null) {
            nativeSubtitleOverlay.setText("");
            nativeSubtitleOverlay.setVisibility(View.GONE);
        }
    }

    // A skip moves the words to that minute. A buffer does not: the picture is
    // frozen, so the line stays, and the clock jump from the wait is ignored.
    private long nativeSubtitleMediaMs() {
        long live = nativeDisplayPositionMs();
        boolean moving = nativePlayer != null && nativePlayer.isPlaying();
        long now = SystemClock.elapsedRealtime();
        long seekTarget = nativeUserSeekTargetMs >= 0L && now <= nativeUserSeekUntilMs
                ? nativeUserSeekTargetMs : -1L;
        SubtitleSync.Sample sample = SubtitleSync.step(
                live, moving, nativeSubtitleShownMs, nativeSubtitleShownWallMs, now,
                nativeSubtitleSlipMs, seekTarget, seekTarget >= 0L ? nativeUserSeekUntilMs : 0L);
        long grew = sample.slipMs - nativeSubtitleSlipMs;
        nativeSubtitleShownMs = sample.shownMs;
        nativeSubtitleSlipMs = sample.slipMs;
        if (moving || seekTarget >= 0L) nativeSubtitleShownWallMs = now;
        if (grew >= 400L && now - nativeSubtitleSlipLogAt > 8000L) {
            nativeSubtitleSlipLogAt = now;
            reportNativePlaybackIssue("subs",
                    "subtitle held the old line because the clock jumped "
                            + String.format(Locale.US, "%.1f", grew / 1000.0)
                            + "s during a buffer",
                    grew / 1000L);
        }
        return sample.mediaMs;
    }

    private void rebuildNativeSubtitleIndex() {
        int n = nativeSubtitleCues.size();
        double[] starts = new double[n];
        double[] ends = new double[n];
        double maxDur = 0.0;
        for (int i = 0; i < n; i++) {
            NativeCue cue = nativeSubtitleCues.get(i);
            starts[i] = cue.start;
            ends[i] = cue.end;
            double dur = cue.end - cue.start;
            if (dur > maxDur) maxDur = dur;
        }
        nativeSubtitleStarts = starts;
        nativeSubtitleEnds = ends;
        nativeSubtitleMaxCueDur = maxDur;
    }

    // Brief 143: how far ahead of the picture the last line on hand ends (NaN: no line yet).
    private double nativeSideSubtitleAheadSeconds() {
        if (nativeSubtitleCues.isEmpty()) return Double.NaN;
        if (nativeSubtitleStarts.length != nativeSubtitleCues.size()) rebuildNativeSubtitleIndex();
        double[] starts = nativeSubtitleStarts;
        double[] ends = nativeSubtitleEnds;
        return NativeSideSubtitle.aheadSeconds(starts, ends, nativeDisplayPositionMs() / 1000.0);
    }

    private void updateNativeSubtitleOverlay() {
        if (nativeSubtitleOverlay == null) return;
        if (nativePercentResumePending) {
            if (!"".equals(nativeLastSubtitleText)) {
                nativeLastSubtitleText = "";
                nativeSubtitleOverlay.setText("");
            }
            if (nativeLastSubtitleVisibility != View.GONE) {
                nativeLastSubtitleVisibility = View.GONE;
                nativeSubtitleOverlay.setVisibility(View.GONE);
            }
            return;
        }
        String text = "";
        if (nativePlayer != null && !nativeGuideMode && "video".equals(nativeMode)
                && nativeHasWyzieSubtitle && !nativeSubtitleCues.isEmpty()) {
            // Do not clamp to 0: a cue starting at 0.0s with +2.0s delay must NOT display at 0.1s (8th Audit P1).
            double t = nativeSubtitleMediaMs() / 1000.0 - nativeSubtitleShift;
            int n = nativeSubtitleCues.size();
            // Binary-search upper bound (first cue with start > t + 0.05) and lower bound using maxCueDur
            // so 4 Hz overlay ticks run in O(log N + active) instead of scanning all 2,000 cues.
            double hiLimit = t + 0.05;
            int lo = 0, hi = n;
            while (lo < hi) {
                int mid = (lo + hi) >>> 1;
                if (nativeSubtitleCues.get(mid).start <= hiLimit) lo = mid + 1;
                else hi = mid;
            }
            int endIdx = lo;
            double loLimit = Math.max(0.0, t - nativeSubtitleMaxCueDur - 0.1);
            lo = 0; hi = endIdx;
            while (lo < hi) {
                int mid = (lo + hi) >>> 1;
                if (nativeSubtitleCues.get(mid).start < loLimit) lo = mid + 1;
                else hi = mid;
            }
            java.util.ArrayList<String> active = new java.util.ArrayList<>();
            for (int i = lo; i < endIdx; i++) {
                NativeCue cue = nativeSubtitleCues.get(i);
                if (t <= cue.end + 0.05) {
                    active.add(cue.text);
                }
            }
            text = SubtitleText.lastLines(active);
        }
        int vis = text.isEmpty() ? View.GONE : View.VISIBLE;
        if (!text.equals(nativeLastSubtitleText)) {
            nativeLastSubtitleText = text;
            nativeSubtitleOverlay.setText(text);
        }
        if (vis != nativeLastSubtitleVisibility) {
            nativeLastSubtitleVisibility = vis;
            nativeSubtitleOverlay.setVisibility(vis);
        }
    }

    private void applyNativeSubtitleSize() {
        float sizeSp = SubtitleText.sizeSp(nativeSubtitleSize, isTvDevice());
        if (nativeSubtitleOverlay != null) {
            nativeSubtitleOverlay.setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp);
        }
        if (nativePlayerView != null && nativePlayerView.getSubtitleView() != null) {
            nativePlayerView.getSubtitleView().setFixedTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp);
        }
    }

    private java.util.ArrayList<NativeCue> parseNativeVtt(String vtt) {
        java.util.ArrayList<NativeCue> cues = new java.util.ArrayList<>();
        if (vtt == null || vtt.isEmpty()) return cues;
        String[] lines = vtt.replace("\r\n", "\n").replace('\r', '\n').split("\n");
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i].trim();
            if (line.isEmpty() || line.equalsIgnoreCase("WEBVTT") || line.startsWith("NOTE")
                    || line.startsWith("STYLE") || line.startsWith("REGION")) continue;
            if (!line.contains("-->") && i + 1 < lines.length && lines[i + 1].contains("-->")) {
                line = lines[++i].trim();
            }
            if (!line.contains("-->")) continue;
            String[] parts = line.split("-->", 2);
            double start = parseNativeVttTime(parts[0].trim());
            double end = parseNativeVttTime(parts[1].trim().split("\\s+", 2)[0]);
            if (end <= start) continue;
            StringBuilder text = new StringBuilder();
            while (i + 1 < lines.length && !lines[i + 1].trim().isEmpty()) {
                String t = cleanNativeCueText(lines[++i].trim());
                if (t.isEmpty()) continue;
                if (text.length() > 0) text.append('\n');
                text.append(t);
            }
            if (text.length() > 0) cues.add(new NativeCue(start, end, text.toString()));
        }
        java.util.Collections.sort(cues, (a, b) -> Double.compare(a.start, b.start));
        return cues;
    }

    private double parseNativeVttTime(String s) {
        try {
            String[] parts = s.replace(',', '.').split(":");
            double sec = Double.parseDouble(parts[parts.length - 1]);
            double min = parts.length >= 2 ? Double.parseDouble(parts[parts.length - 2]) : 0;
            double hour = parts.length >= 3 ? Double.parseDouble(parts[parts.length - 3]) : 0;
            return hour * 3600 + min * 60 + sec;
        } catch (Exception e) {
            return 0;
        }
    }

    private String cleanNativeCueText(String s) {
        return SubtitleText.cleanCueText(s);
    }

    private String stripNativeQueryParam(String url, String key) {
        if (url == null || url.isEmpty()) return "";
        try {
            Uri u = Uri.parse(url);
            Uri.Builder b = u.buildUpon().clearQuery();
            for (String name : u.getQueryParameterNames()) {
                if (key.equals(name)) continue;
                for (String value : u.getQueryParameters(name)) b.appendQueryParameter(name, value);
            }
            return b.build().toString();
        } catch (Exception e) {
            return url;
        }
    }

    private String nativeSubShiftLabel() {
        return Math.abs(nativeSubtitleShift) < 0.05f
                ? ""
                : String.format(Locale.US, " (%+.1fs)", nativeSubtitleShift);
    }

    private void shiftNativeSubtitles(float delta) {
        if (nativePlayer == null || !nativeHasWyzieSubtitle || nativeSubtitleUrl.isEmpty()) {
            showNativePlayerToast("Turn subtitles on first");
            return;
        }
        nativeSubtitleShift = Math.round((nativeSubtitleShift + delta) * 10f) / 10f;
        applyNativeSubtitleShift();
    }

    private void resetNativeSubtitleShift() {
        if (nativePlayer == null) return;
        nativeSubtitleShift = 0f;
        applyNativeSubtitleShift();
    }

    private void applyNativeSubtitleShift() {
        if (nativePlayer == null) return;
        updateNativeSubtitleOverlay();
        web.evaluateJavascript("window.__tvNativeSubtitleShift && window.__tvNativeSubtitleShift("
                + String.format(Locale.US, "%.1f", nativeSubtitleShift) + "," + nativePlaybackToken + ")", null);
        showNativeTrackMenu(C.TRACK_TYPE_TEXT);
    }

    private void updateNativeAudioChoices(String json) {
        try {
            org.json.JSONObject o = new org.json.JSONObject(json);
            applyNativeAudioRows(o.optJSONArray("rows"));
            applyNativeOtherVersions(o.optJSONArray("otherVersions"));
            applyNativeAudioChoices(o.optJSONArray("choices"));
        } catch (Exception ignored) {
        }
    }

    private void applyNativeAudioRows(org.json.JSONArray rows) {
        nativeAudioRows.clear();
        if (rows == null) return;
        for (int i = 0; i < rows.length(); i++) {
            org.json.JSONObject r = rows.optJSONObject(i);
            if (r == null) continue;
            int index = r.optInt("index", -1);
            String label = r.optString("label", "");
            if (index < 0 || label.isEmpty()) { nativeAudioRows.clear(); return; }
            nativeAudioRows.add(new NativeAudioRows.Row(index, r.optString("lang", ""),
                    r.optInt("channels", 0), label, r.optBoolean("needsRemux", false)));
        }
    }

    private void applyNativeOtherVersions(org.json.JSONArray list) {
        nativeOtherVersionKeys.clear();
        nativeOtherVersionLabels.clear();
        if (list == null) return;
        for (int i = 0; i < list.length() && nativeOtherVersionKeys.size() < 3; i++) {
            org.json.JSONObject v = list.optJSONObject(i);
            if (v == null) continue;
            String key = v.optString("pickKey", "");
            String label = v.optString("label", "");
            if (key.isEmpty() || key.length() > 512 || label.isEmpty()) continue;
            nativeOtherVersionKeys.add(key);
            nativeOtherVersionLabels.add(label);
        }
    }

    private java.util.List<NativeAudioRows.Entry> nativeAudioRowEntries() {
        if (nativePlayer == null || nativeAudioChoiceLabels.size() > 1) return null;
        return NativeAudioRows.pair(nativePlayer.getCurrentTracks().getGroups(), nativeAudioRows);
    }

    private int nativeAudioRowChoiceCount() {
        java.util.List<NativeAudioRows.Entry> entries = nativeAudioRowEntries();
        if (entries == null) return 0;
        int n = 0;
        for (NativeAudioRows.Entry e : entries) if (e.supported || e.row.needsRemux) n++;
        return n;
    }

    private void applyNativeAudioChoices(org.json.JSONArray audioChoices) {
        nativeAudioChoiceLabels.clear();
        nativeAudioChoiceIndexes.clear();
        nativeAudioChoiceSelected = -1;
        if (audioChoices != null) {
            for (int i = 0; i < audioChoices.length(); i++) {
                org.json.JSONObject choice = audioChoices.optJSONObject(i);
                if (choice == null) continue;
                String label = choice.optString("label", "");
                int index = choice.optInt("index", -1);
                if (label.isEmpty() || index < 0) continue;
                if (choice.optBoolean("selected", false)) nativeAudioChoiceSelected = index;
                nativeAudioChoiceLabels.add(label);
                nativeAudioChoiceIndexes.add(index);
            }
        }
        updateNativeChrome();
    }

    private void clearNativeSubtitleChoices() {
        nativeSubtitleChoiceRels.clear();
        nativeSubtitleChoiceLabels.clear();
        nativeSubtitleChoiceActions.clear();
        nativeSubtitleChoiceLangs.clear();
        nativeSubtitleChoiceUrls.clear();
        nativeSubtitleChoiceFiles.clear();
    }

    private void applyNativeSubtitleChoices(org.json.JSONArray subtitleChoices) {
        clearNativeSubtitleChoices();
        if (subtitleChoices == null) {
            updateNativeChrome();
            return;
        }
        java.util.HashSet<String> seen = new java.util.HashSet<>();
        for (int i = 0; i < subtitleChoices.length(); i++) {
            org.json.JSONObject choice = subtitleChoices.optJSONObject(i);
            if (choice == null) continue;
            String rel = choice.optString("rel", "");
            String action = choice.optString("action", "");
            String lang = choice.optString("lang", "");
            String url = choice.optString("url", "");
            if (rel.isEmpty() && action.isEmpty()) continue;
            String key = rel.isEmpty() ? action + ":" + lang : "rel:" + rel;
            if (seen.contains(key)) continue;
            seen.add(key);
            String label = choice.optString("label", "");
            nativeSubtitleChoiceRels.add(rel);
            nativeSubtitleChoiceLabels.add(label.isEmpty() && !rel.isEmpty() ? nativeLabelForSubtitleRel(rel) : label);
            nativeSubtitleChoiceActions.add(action);
            nativeSubtitleChoiceLangs.add(lang);
            nativeSubtitleChoiceUrls.add(url);
            org.json.JSONObject file = choice.optJSONObject("file");
            nativeSubtitleChoiceFiles.add(file == null ? "" : file.toString());
        }
        updateNativeChrome();
    }

    private void updateNativeSubtitleChoices(String json) {
        try {
            Object parsed = new org.json.JSONTokener(json == null ? "{}" : json).nextValue();
            org.json.JSONArray choices = null;
            if (parsed instanceof org.json.JSONArray) {
                choices = (org.json.JSONArray) parsed;
            } else if (parsed instanceof org.json.JSONObject) {
                org.json.JSONObject obj = (org.json.JSONObject) parsed;
                choices = obj.optJSONArray("choices");
                if (choices == null) choices = obj.optJSONArray("subtitleChoices");
            }
            applyNativeSubtitleChoices(choices);
            if (nativeOpenSubtitleMenuAfterRefresh && nativePlayer != null && "video".equals(nativeMode)) {
                nativeOpenSubtitleMenuAfterRefresh = false;
                if (nativeSubtitleHasOptions()) showNativeTrackMenu(C.TRACK_TYPE_TEXT);
                else Toast.makeText(this, "No subtitles found for this file", Toast.LENGTH_SHORT).show();
            } else {
                nativeOpenSubtitleMenuAfterRefresh = false;
            }
        } catch (Exception e) {
            nativeOpenSubtitleMenuAfterRefresh = false;
            showNativePlayerToast("Could not load subtitle versions");
        }
    }

    private void updateNativeActiveSubtitle(String json) {
        if (nativePlayer == null || !"video".equals(nativeMode)) return;
        try {
            org.json.JSONObject j = new org.json.JSONObject(json == null ? "{}" : json);
            org.json.JSONArray choices = j.optJSONArray("subtitleChoices");
            if (choices != null) applyNativeSubtitleChoices(choices);
            String rel = j.optString("subtitleRel", "");
            String subtitleUrl = j.optString("subtitleUrl", "");
            org.json.JSONObject subtitleFile = j.optJSONObject("subtitleFile");
            if (!rel.isEmpty() && subtitleFile != null) {
                nativeSubtitleRel = rel;
                nativeSubtitleLabel = j.optString("subtitleLabel", "Subtitles");
                nativeSubtitleLang = j.optString("subtitleLang", "");
                nativeSubtitleShift = 0f;
                nativeHasWyzieSubtitle = false;
                nativeSubtitleUrl = "";
                clearNativeSubtitleOverlay();
                nativeFileSubtitle = subtitleFile;
                nativeFileSubtitleApplied = false;
                applyNativeFileSubtitle();
                updateNativeChrome();
                return;
            }
            nativeFileSubtitle = null;
            nativeFileSubtitleApplied = false;
            if (rel.isEmpty() || subtitleUrl.isEmpty()) {
                nativeHasWyzieSubtitle = false;
                nativeSubtitleRel = "";
                nativeSubtitleUrl = "";
                nativeSubtitleHostHeader = "";
                nativeSubtitleLabel = "";
                nativeSubtitleShift = 0f;
                disableNativeTextTracks();
                clearNativeSubtitleOverlay();
                updateNativeChrome();
                return;
            }
            nativeSubtitleShift = (float) j.optDouble("subtitleShift", nativeShiftFromUrl(subtitleUrl));
            String cleanSubtitleUrl = stripNativeQueryParam(subtitleUrl, "shift");
            ValidatedNativeUrl subtitlePin = cleanSubtitleUrl.isEmpty() ? null : validateNativePlaybackUrl(cleanSubtitleUrl);
            if (subtitlePin == null) return;
            nativeSubtitleRel = rel;
            nativeSubtitleUrl = subtitlePin.connectUrl;
            nativeSubtitleHostHeader = subtitlePin.hostHeader;
            nativeSubtitleLang = j.optString("subtitleLang", nativeLangFromSubtitleRel(rel));
            nativeSubtitleLabel = j.optString("subtitleLabel", "");
            if (nativeSubtitleLabel.isEmpty()) {
                nativeSubtitleLabel = !nativeSubtitleLang.isEmpty() ? nativeLangName(nativeSubtitleLang) : "Subtitles";
            }
            nativeHasWyzieSubtitle = true;
            disableNativeTextTracks();
            // Startup auto-CC loads fail silently + retry (the web layer flags them); manual picks stay loud.
            loadNativeSubtitleOverlay(nativeSubtitleUrl, j.optBoolean("subtitleStartup", false));
            updateNativeChrome();
        } catch (Exception e) {
            Log.w(TAG, "Subtitles could not load: " + redactNativeLogMessage(e.getMessage()));
        }
    }

    private void clearNativeEpisodes() {
        cancelNativeRightHold();
        closeNativeRecentBar();
        hideNativeLiveBannerNow();
        hideNativeLiveDigitsNow();
        nativeEpisodeStripOpen = false;
        nativeEpisodeScrollAtMs = 0L;
        if (nativeEpisodeStrip != null) {
            nativeEpisodeStrip.animate().cancel();
            nativeEpisodeStrip.setAlpha(1f);
            nativeEpisodeStrip.setTranslationY(0f);
            nativeEpisodeStrip.setVisibility(View.GONE);
        }
        // Detach cards BEFORE clearing nativeEpisodes so focus-loss callbacks cannot hit IndexOutOfBoundsException.
        if (nativeEpisodeList != null) nativeEpisodeList.removeAllViews();
        nativeEpisodes.clear();
        nativeEpisodeIndex = 0;
    }

    private void updateNativeEpisodeChoices(String json) {
        try {
            Object parsed = new org.json.JSONTokener(json == null ? "{}" : json).nextValue();
            org.json.JSONArray episodes = null;
            int focusIndex = -1;
            if (parsed instanceof org.json.JSONArray) {
                episodes = (org.json.JSONArray) parsed;
            } else if (parsed instanceof org.json.JSONObject) {
                org.json.JSONObject obj = (org.json.JSONObject) parsed;
                episodes = obj.optJSONArray("episodes");
                focusIndex = obj.optInt("focusIndex", -1);
            }
            if (nativeEpisodeList != null) nativeEpisodeList.removeAllViews();
            nativeEpisodes.clear();
            nativeEpisodeIndex = 0;
            if (episodes != null) {
                for (int i = 0; i < episodes.length(); i++) {
                    org.json.JSONObject ep = episodes.optJSONObject(i);
                    if (ep == null) continue;
                    NativeEpisode item = new NativeEpisode(
                            ep.optInt("index", i),
                            ep.optString("tag", ""),
                            ep.optString("name", ""),
                            ep.optString("still", ""),
                            ep.optBoolean("current", false),
                            ep.optBoolean("watched", false),
                            ep.optBoolean("about", false));
                    if (item.current) nativeEpisodeIndex = nativeEpisodes.size();
                    nativeEpisodes.add(item);
                }
            }
            if (focusIndex >= 0 && focusIndex < nativeEpisodes.size()) nativeEpisodeIndex = focusIndex;
            renderNativeEpisodeStrip(false);
        } catch (Exception ignored) {
            clearNativeEpisodes();
        }
    }

    private int nativeAboutPosterDp() {
        if ("S".equals(nativeCoverSize)) return 112;
        if ("L".equals(nativeCoverSize)) return 132;
        return 122;
    }

    private int nativeAboutCastFaceDp() {
        float density = getResources().getDisplayMetrics().density;
        int screenDp = Math.round(getResources().getDisplayMetrics().widthPixels / density);
        int avail = Math.max(280, screenDp - 96 - nativeAboutPosterDp() - 22);
        int gap = 8;
        int n = 10;
        return Math.max(40, Math.min(68, (avail - (n - 1) * gap) / n));
    }

    private void clipRoundRect(View v, float radiusPx) {
        v.setOutlineProvider(new ViewOutlineProvider() {
            @Override public void getOutline(View view, Outline outline) {
                if (view.getWidth() <= 0 || view.getHeight() <= 0) return;
                outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), radiusPx);
            }
        });
        v.setClipToOutline(true);
        v.addOnLayoutChangeListener((view, l, t, r, b, ol, ot, or, ob) -> view.invalidateOutline());
    }

    private int nativeThumbCols() {
        if ("S".equals(nativeCoverSize)) return 5;
        if ("L".equals(nativeCoverSize)) return 3;
        return 4;
    }

    private int nativeEpisodeThumbDp() {
        // Same 5/4/3 landscape row as web Continue Watching / player episodes.
        int cols = nativeThumbCols();
        int gap = 14;
        int chromePad = 34;
        float density = getResources().getDisplayMetrics().density;
        int availDp = Math.round(getResources().getDisplayMetrics().widthPixels / density) - chromePad * 2;
        if (availDp < 200 || cols < 1) return 236;
        return Math.max(120, (availDp - (cols - 1) * gap) / cols);
    }

    private int nativeEpisodeStripHeightPx() {
        int thumbW = nativeEpisodeThumbDp();
        int stillH = Math.round(thumbW * 9f / 16f);
        return dp(stillH + 56 + 16);
    }

    private void applyNativeCoverSize(String size) {
        boolean changed = nativeCoverSize == null || !nativeCoverSize.equals(size);
        nativeCoverSize = size == null ? "M" : size;
        if (nativeAboutPoster != null) {
            ViewGroup.LayoutParams lp = nativeAboutPoster.getLayoutParams();
            if (lp != null) {
                int w = dp(nativeAboutPosterDp());
                lp.width = w;
                lp.height = Math.round(w * 1.5f);
                nativeAboutPoster.setLayoutParams(lp);
            }
        }
        if (nativeEpisodeStrip != null) {
            ViewGroup.LayoutParams slp = nativeEpisodeStrip.getLayoutParams();
            if (slp != null) {
                slp.height = nativeEpisodeStripHeightPx();
                nativeEpisodeStrip.setLayoutParams(slp);
            }
        }
        if (changed && nativeEpisodeStripOpen) renderNativeEpisodeStrip(true);
    }

    private GradientDrawable nativeEpisodeCardBg(boolean focused, boolean current) {
        GradientDrawable d = new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{0x00000000, 0x00000000});
        d.setCornerRadius(dp(6));
        return d;
    }

    private GradientDrawable nativeEpisodeStillFrame(boolean focused, boolean current) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(0x00000000);
        d.setCornerRadius(dp(6));
        // Quiet Graphite (3.5.0): the same flat white ring as the web posters; the playing episode
        // keeps a faint white line so it stays findable.
        if (focused) d.setStroke(dp(3), 0xFFEDEFF3);
        else if (current) d.setStroke(dp(1), 0x73EDEFF3);
        return d;
    }

    private void animateNativeEpisodeStripIn() {
        if (nativeEpisodeStrip == null) return;
        nativeEpisodeStrip.animate().cancel();
        nativeEpisodeStrip.setVisibility(View.VISIBLE);
        nativeEpisodeStrip.setAlpha(0f);
        nativeEpisodeStrip.setTranslationY(dp(24));
        nativeEpisodeStrip.animate()
                .alpha(1f)
                .translationY(0f)
                .setDuration(190)
                .start();
    }

    private void animateNativeEpisodeStripOut() {
        if (nativeEpisodeStrip == null) return;
        nativeEpisodeStrip.animate().cancel();
        nativeEpisodeStrip.animate()
                .alpha(0f)
                .translationY(dp(18))
                .setDuration(120)
                .withEndAction(() -> {
                    if (!nativeEpisodeStripOpen && nativeEpisodeStrip != null) {
                        nativeEpisodeStrip.setVisibility(View.GONE);
                        nativeEpisodeStrip.setAlpha(1f);
                        nativeEpisodeStrip.setTranslationY(0f);
                    }
                })
                .start();
    }

    // Still images load through ONE small shared pool with an LRU bitmap cache. The old path
    // spawned a Thread PER episode the moment the strip data arrived — fine for one season
    // (~10), but the 3-season strip (v2.3.11) meant up to ~60 simultaneous threads + HTTP
    // connections + bitmap decodes racing the 4K video decoder: GC stalls (the reported player
    // freeze) and OOM crashes on the Shield. Now: max 3 concurrent loads, only for cards near
    // the focus (see loadNativeEpisodeStillsAround), and re-opens hit the cache instead of
    // re-downloading everything.
    private java.util.concurrent.ExecutorService nativeStillPool;
    private android.util.LruCache<String, Bitmap> nativeStillCache;
    private final java.util.WeakHashMap<ImageView, String> nativeStillWant = new java.util.WeakHashMap<>();

    private void loadNativeEpisodeStill(ImageView view, String url) {
        loadNativeEpisodeStill(view, url, 480, 270);
    }

    private void loadNativeEpisodeStill(ImageView view, String url, int maxWidth, int maxHeight) {
        if (view == null || url == null || url.isEmpty()) return;
        if (nativeStillCache == null) {
            nativeStillCache = new android.util.LruCache<String, Bitmap>(12 * 1024 * 1024) {
                @Override protected int sizeOf(String k, Bitmap b) { return b.getByteCount(); }
            };
        }
        final String cacheKey = url + "#" + maxWidth + "x" + maxHeight;
        nativeStillWant.put(view, url);
        Bitmap hit = nativeStillCache.get(cacheKey);
        if (hit != null) { view.setImageBitmap(hit); return; }
        if (nativeStillPool == null) nativeStillPool = java.util.concurrent.Executors.newFixedThreadPool(3, r -> {
            Thread t = new Thread(r, "TriboonNativeStill");
            t.setDaemon(true);
            return t;
        });
        nativeStillPool.execute(() -> {
            Bitmap cached = nativeStillCache.get(cacheKey);
            Bitmap bm = cached;
            if (bm == null) {
                HttpURLConnection c = null;
                try {
                    c = (HttpURLConnection) new URL(url).openConnection();
                    c.setConnectTimeout(4500);
                    c.setReadTimeout(6000);
                    c.setInstanceFollowRedirects(true);
                    c.setRequestProperty("Accept", "image/*,*/*");
                    // Downsample to slot dimensions + RGB_565 + cap bytes.
                    bm = decodeSampledBitmap(readLimitedBytes(c.getInputStream(), NATIVE_BACKDROP_MAX_BYTES), maxWidth, maxHeight);
                } catch (Exception ignored) {
                } finally {
                    if (c != null) try { c.disconnect(); } catch (Exception ignored2) {}
                }
                if (bm != null) nativeStillCache.put(cacheKey, bm);
            }
            final Bitmap finalBm = bm;
            if (finalBm != null) runOnUiThread(() -> {
                // The strip may have been rebuilt while this loaded — only paint the view that
                // still wants THIS url (stale bitmaps on recycled cards showed the wrong episode).
                if (nativePlayerOpen() && url.equals(nativeStillWant.get(view))) view.setImageBitmap(finalBm);
            });
        });
    }

    private void loadNativeLogo(ImageView view, String rawUrl, TextView fallbackView) {
        if (view == null || rawUrl == null || rawUrl.isEmpty()) return;
        String resolved = rawUrl.trim();
        if (resolved.startsWith("/") && web != null) {
            String pageUrl = web.getUrl();
            if (pageUrl != null && !pageUrl.isEmpty()) {
                try {
                    URL base = new URL(pageUrl);
                    resolved = new URL(base, resolved).toString();
                } catch (Exception ignored) {}
            }
        }
        if (!(resolved.startsWith("http://") || resolved.startsWith("https://"))) return;
        final String url = resolved;
        if (nativeStillCache == null) {
            nativeStillCache = new android.util.LruCache<String, Bitmap>(12 * 1024 * 1024) {
                @Override protected int sizeOf(String k, Bitmap b) { return b.getByteCount(); }
            };
        }
        final String cacheKey = url + "#logo120";
        nativeStillWant.put(view, url);
        Bitmap hit = nativeStillCache.get(cacheKey);
        if (hit != null) {
            view.setImageBitmap(hit);
            if (fallbackView != null) fallbackView.setVisibility(View.GONE);
            return;
        }
        if (nativeStillPool == null) nativeStillPool = java.util.concurrent.Executors.newFixedThreadPool(3, r -> {
            Thread t = new Thread(r, "TriboonNativeStill");
            t.setDaemon(true);
            return t;
        });
        nativeStillPool.execute(() -> {
            Bitmap bm = nativeStillCache.get(cacheKey);
            if (bm == null) {
                HttpURLConnection c = null;
                try {
                    c = (HttpURLConnection) new URL(url).openConnection();
                    c.setConnectTimeout(4000);
                    c.setReadTimeout(5500);
                    c.setInstanceFollowRedirects(true);
                    c.setRequestProperty("Accept", "image/*,*/*");
                    try {
                        String cookie = android.webkit.CookieManager.getInstance().getCookie(url);
                        if (cookie != null && !cookie.isEmpty()) c.setRequestProperty("Cookie", cookie);
                    } catch (Exception ignored2) {}
                    byte[] bytes = readLimitedBytes(c.getInputStream(), 512 * 1024);
                    if (bytes != null && bytes.length > 0) {
                        BitmapFactory.Options bounds = new BitmapFactory.Options();
                        bounds.inJustDecodeBounds = true;
                        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
                        BitmapFactory.Options opts = new BitmapFactory.Options();
                        opts.inSampleSize = 1;
                        while ((bounds.outWidth / opts.inSampleSize) > 120 || (bounds.outHeight / opts.inSampleSize) > 120) {
                            opts.inSampleSize *= 2;
                        }
                        opts.inPreferredConfig = Bitmap.Config.ARGB_8888;
                        bm = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
                    }
                } catch (Exception ignored) {
                } finally {
                    if (c != null) try { c.disconnect(); } catch (Exception ignored3) {}
                }
                if (bm != null) nativeStillCache.put(cacheKey, bm);
            }
            final Bitmap finalBm = bm;
            if (finalBm != null) runOnUiThread(() -> {
                if (nativePlayerOpen() && url.equals(nativeStillWant.get(view))) {
                    view.setImageBitmap(finalBm);
                    if (fallbackView != null) fallbackView.setVisibility(View.GONE);
                }
            });
        });
    }

    // Load stills only around the focused card — the ones the viewer can actually see — and let
    // D-pad movement pull the next window in. A 60-episode strip costs a handful of images, not 60.
    private void loadNativeEpisodeStillsAround(int idx) {
        if (nativeEpisodeList == null) return;
        int n = Math.min(nativeEpisodeList.getChildCount(), nativeEpisodes.size());
        int from = Math.max(0, idx - 4);
        int to = Math.min(n - 1, idx + 8);
        for (int i = from; i <= to; i++) {
            View card = nativeEpisodeList.getChildAt(i);
            ImageView still = card == null ? null : card.findViewWithTag("nativeEpisodeStill");
            if (still != null && still.getDrawable() == null) loadNativeEpisodeStill(still, nativeEpisodes.get(i).still);
        }
    }

    private void scrollNativeEpisodeIntoView(View child) {
        if (nativeEpisodeStrip == null || child == null) return;
        int target = Math.max(0, child.getLeft() - dp(60));
        if (Math.abs(nativeEpisodeStrip.getScrollX() - target) < dp(4)) return;
        long now = SystemClock.elapsedRealtime();
        if (now - nativeEpisodeScrollAtMs < 140) {
            nativeEpisodeStrip.scrollTo(target, 0);
        } else {
            nativeEpisodeStrip.smoothScrollTo(target, 0);
        }
        nativeEpisodeScrollAtMs = now;
    }

    private void renderNativeEpisodeStrip(boolean open) {
        if (nativeEpisodeStrip == null || nativeEpisodeList == null) return;
        nativeEpisodeList.removeAllViews();
        boolean wasOpen = nativeEpisodeStripOpen;
        nativeEpisodeStripOpen = open && "video".equals(nativeMode) && nativeEpisodes.size() > 0;
        if (nativeEpisodeStripOpen) {
            nativeEpisodeStrip.setVisibility(View.VISIBLE);
        } else {
            nativeEpisodeStrip.animate().cancel();
            nativeEpisodeStrip.setAlpha(1f);
            nativeEpisodeStrip.setTranslationY(0f);
            nativeEpisodeStrip.setVisibility(View.GONE);
            // CLOSED = build nothing. updateNativeEpisodeChoices calls this on every choices
            // refresh during playback, and building 60 hidden cards (plus their image loads)
            // each time was pure waste — the strip is rebuilt from nativeEpisodes on open.
            return;
        }
        if (nativeEpisodes.isEmpty()) return;
        int thumbW = nativeEpisodeThumbDp();
        int stillH = Math.round(thumbW * 9f / 16f);
        for (int i = 0; i < nativeEpisodes.size(); i++) {
            NativeEpisode ep = nativeEpisodes.get(i);
            LinearLayout card = new LinearLayout(this);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setFocusable(true);
            card.setFocusableInTouchMode(true);
            card.setClickable(true);
            card.setClipChildren(false);
            card.setClipToPadding(false);
            card.setPadding(dp(2), dp(2), dp(2), dp(2));
            card.setBackground(nativeEpisodeCardBg(i == nativeEpisodeIndex && nativeEpisodeStripOpen, ep.current));
            card.setElevation(0);
            card.setOnKeyListener((v, code, e) -> handleNativeSurfaceKey(e));
            final int idx = i;
            final boolean isCurrent = ep.current;
            card.setOnFocusChangeListener((v, hasFocus) -> {
                v.animate().cancel();
                boolean cur = (idx >= 0 && idx < nativeEpisodes.size()) ? nativeEpisodes.get(idx).current : isCurrent;
                if (hasFocus) {
                    nativeEpisodeIndex = idx;
                    showNativeChrome(false);
                    v.setBackground(nativeEpisodeCardBg(true, cur));
                    ImageView focusedStill = v.findViewWithTag("nativeEpisodeStill");
                    if (focusedStill != null) focusedStill.setForeground(nativeEpisodeStillFrame(true, cur));
                    v.setElevation(0);
                    v.setTranslationY(0f); // Quiet Graphite: the ring is the cue; the card never lifts
                    scrollNativeEpisodeIntoView(v);
                    loadNativeEpisodeStillsAround(idx); // D-pad movement pulls the next image window in
                } else {
                    v.setBackground(nativeEpisodeCardBg(false, cur));
                    ImageView blurredStill = v.findViewWithTag("nativeEpisodeStill");
                    if (blurredStill != null) blurredStill.setForeground(nativeEpisodeStillFrame(false, cur));
                    v.setElevation(0);
                    v.animate().translationY(0f).setDuration(100).start();
                }
            });
            card.setOnClickListener(v -> chooseNativeEpisode(idx));

            ImageView still = new ImageView(this);
            still.setTag("nativeEpisodeStill");
            still.setScaleType(ImageView.ScaleType.CENTER_CROP);
            GradientDrawable stillBg = new GradientDrawable();
            stillBg.setColor(0xFF16101F);
            stillBg.setCornerRadius(dp(6));
            still.setBackground(stillBg);
            still.setForeground(nativeEpisodeStillFrame(i == nativeEpisodeIndex && nativeEpisodeStripOpen, ep.current));
            still.setClipToOutline(true);
            FrameLayout stillWrap = new FrameLayout(this);
            stillWrap.addView(still, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, dp(stillH)));
            if (ep.watched && !ep.about) {
                TextView check = new TextView(this);
                check.setText("✓");
                check.setTextColor(0xFFFFFFFF);
                check.setTextSize(12);
                check.setTypeface(Typeface.DEFAULT_BOLD);
                check.setGravity(Gravity.CENTER);
                GradientDrawable badge = new GradientDrawable();
                badge.setColor(0xFF2BBB6A);
                badge.setShape(GradientDrawable.OVAL);
                check.setBackground(badge);
                FrameLayout.LayoutParams blp = new FrameLayout.LayoutParams(dp(22), dp(22));
                blp.gravity = Gravity.TOP | Gravity.END;
                blp.setMargins(0, dp(6), dp(6), 0);
                stillWrap.addView(check, blp);
            }
            card.addView(stillWrap, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, dp(stillH)));
            // Stills load LAZILY around the focus (loadNativeEpisodeStillsAround) — never all at once.

            TextView label = new TextView(this);
            label.setText(ep.tag);
            label.setSingleLine(true);
            label.setTextColor(0xB3EDEFF3);
            label.setTextSize(10);
            label.setTypeface(Typeface.DEFAULT_BOLD);
            label.setPadding(dp(1), dp(7), dp(1), 0);
            card.addView(label, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            TextView name = new TextView(this);
            name.setText(ep.name.isEmpty() ? "Episode " + (idx + 1) : ep.name);
            name.setMaxLines(2);
            name.setTextColor(0xFFF3EFF7);
            name.setTextSize(12);
            name.setTypeface(Typeface.DEFAULT_BOLD);
            name.setPadding(dp(1), dp(1), dp(1), 0);
            card.addView(name, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(thumbW), dp(stillH + 56));
            lp.setMargins(0, 0, dp(14), 0);
            nativeEpisodeList.addView(card, lp);
        }
        if (nativeEpisodeStripOpen) {
            focusNativeEpisode(nativeEpisodeIndex);
            loadNativeEpisodeStillsAround(nativeEpisodeIndex);
            if (!wasOpen) animateNativeEpisodeStripIn();
        }
    }

    private boolean openNativeEpisodeStrip() {
        if (!"video".equals(nativeMode) || nativeEpisodes.isEmpty() || nativeSheetOpen()) return false;
        if (nativeAboutOpen) hideNativeTitleInfo(false);
        showNativeChrome(false);
        renderNativeEpisodeStrip(true);
        return true;
    }

    private boolean closeNativeEpisodeStrip() {
        if (!nativeEpisodeStripOpen) return false;
        nativeEpisodeStripOpen = false;
        animateNativeEpisodeStripOut();
        focusNativeDefaultControl();
        return true;
    }

    private boolean focusNativeEpisode(int idx) {
        if (nativeEpisodeList == null || nativeEpisodeList.getChildCount() == 0) return false;
        nativeEpisodeIndex = Math.max(0, Math.min(nativeEpisodeList.getChildCount() - 1, idx));
        View child = nativeEpisodeList.getChildAt(nativeEpisodeIndex);
        if (child != null) {
            boolean alreadyFocused = child.hasFocus();
            child.requestFocus();
            if (alreadyFocused) scrollNativeEpisodeIntoView(child);
            return true;
        }
        return false;
    }

    private void chooseNativeEpisode(int idx) {
        if (idx < 0 || idx >= nativeEpisodes.size()) return;
        NativeEpisode ep = nativeEpisodes.get(idx);
        if (ep.about) {
            closeNativeEpisodeStrip();
            showNativeTitleInfo();
            return;
        }
        if (ep.current) {
            closeNativeEpisodeStrip();
            return;
        }
        web.evaluateJavascript("window.__tvNativeEpisodeSelect && window.__tvNativeEpisodeSelect("
                + ep.index + "," + nativePosSecondsPrecise() + "," + nativeDurSeconds()
                + "," + nativePlaybackToken + ")", null);
    }

    private boolean handleNativeEpisodeStripKey(KeyEvent e) {
        if (!nativeEpisodeStripOpen) return false;
        int code = e.getKeyCode();
        if (code != KeyEvent.KEYCODE_DPAD_LEFT && code != KeyEvent.KEYCODE_DPAD_RIGHT
                && code != KeyEvent.KEYCODE_DPAD_UP && code != KeyEvent.KEYCODE_DPAD_DOWN
                && code != KeyEvent.KEYCODE_DPAD_CENTER && code != KeyEvent.KEYCODE_ENTER
                && code != KeyEvent.KEYCODE_BACK) return false;
        if (e.getAction() != KeyEvent.ACTION_DOWN) return true;
        if (code == KeyEvent.KEYCODE_DPAD_LEFT) return focusNativeEpisode(nativeEpisodeIndex - 1);
        if (code == KeyEvent.KEYCODE_DPAD_RIGHT) return focusNativeEpisode(nativeEpisodeIndex + 1);
        if (code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_BACK) return closeNativeEpisodeStrip();
        if (code == KeyEvent.KEYCODE_DPAD_DOWN) return focusNativeEpisode(nativeEpisodeIndex);
        chooseNativeEpisode(nativeEpisodeIndex);
        return true;
    }

    private interface NativeChoiceHandler {
        void choose(int index);
    }

    private static final class NativeCue {
        final double start;
        final double end;
        final String text;
        NativeCue(double start, double end, String text) {
            this.start = start;
            this.end = end;
            this.text = text;
        }
    }

    private static final class NativeEpisode {
        final int index;
        final String tag;
        final String name;
        final String still;
        final boolean current;
        final boolean watched;
        final boolean about;
        NativeEpisode(int index, String tag, String name, String still, boolean current, boolean watched, boolean about) {
            this.index = index;
            this.tag = tag == null ? "" : tag;
            this.name = name == null ? "" : name;
            this.still = still == null ? "" : still;
            this.current = current;
            this.watched = watched;
            this.about = about;
        }
    }

    private static final class NativeTrackChoice {
        final Tracks.Group group;
        final int index;
        final String label;
        final boolean off;
        final boolean selected;
        final String subtitleRel;
        final String subtitleAction;
        final String subtitleLang;

        NativeTrackChoice(Tracks.Group group, int index, String label, boolean off, boolean selected) {
            this(group, index, label, off, selected, null);
        }

        NativeTrackChoice(Tracks.Group group, int index, String label, boolean off, boolean selected, String subtitleRel) {
            this(group, index, label, off, selected, subtitleRel, "", "");
        }

        NativeTrackChoice(Tracks.Group group, int index, String label, boolean off, boolean selected,
                          String subtitleRel, String subtitleAction, String subtitleLang) {
            this.group = group;
            this.index = index;
            this.label = label;
            this.off = off;
            this.selected = selected;
            this.subtitleRel = subtitleRel;
            this.subtitleAction = subtitleAction == null ? "" : subtitleAction;
            this.subtitleLang = subtitleLang == null ? "" : subtitleLang;
        }
    }

    private void showNativeTrackMenu(int trackType) {
        if (nativePlayer == null) return;
        // The CC button stays enabled once subtitles were offered (nativeCcOptionsLatch), so an
        // empty list here means they are still loading. OK used to do nothing at all; say so and
        // open the menu when the list arrives.
        if (trackType == C.TRACK_TYPE_TEXT && !nativeSubtitleHasOptions()) {
            nativeOpenSubtitleMenuAfterRefresh = true;
            showNativePlayerToast("Finding subtitles…");
            return;
        }
        if (trackType == C.TRACK_TYPE_AUDIO && !nativeAudioHasOptions()) {
            showNativePlayerToast("Only one audio track available");
            return;
        }
        showNativeChrome(false);

        java.util.ArrayList<NativeTrackChoice> choices = new java.util.ArrayList<>();
        if (trackType == C.TRACK_TYPE_TEXT) {
            choices.add(new NativeTrackChoice(null, -1,
                    "Off", true, nativeSubtitleRel.isEmpty()));
            for (int i = 0; i < nativeSubtitleChoiceRels.size(); i++) {
                String rel = nativeSubtitleChoiceRels.get(i);
                String label = i < nativeSubtitleChoiceLabels.size() ? nativeSubtitleChoiceLabels.get(i) : "";
                String action = i < nativeSubtitleChoiceActions.size() ? nativeSubtitleChoiceActions.get(i) : "";
                String lang = i < nativeSubtitleChoiceLangs.size() ? nativeSubtitleChoiceLangs.get(i) : "";
                if ("section".equals(action)) {
                    // Brief 137 step 5: "From the file" / "Online" headers; never a row to pick.
                    choices.add(new NativeTrackChoice(null, -1, "\u00a7" + (label == null ? "" : label), false, false, "", "section", ""));
                    continue;
                }
                if (label == null || label.isEmpty()) label = rel.isEmpty() ? "More subtitle versions" : nativeLabelForSubtitleRel(rel);
                choices.add(new NativeTrackChoice(null, -1, label, false,
                        !rel.isEmpty() && rel.equals(nativeSubtitleRel), rel, action, lang));
            }
        }

        // Server-muxed streams (remux/transcode): ExoPlayer sees ONE audio track, so the menu lists
        // the web-probed SOURCE tracks and a pick round-trips through __tvNativeVideoAudio, which
        // respawns the stream with the chosen track index (group == null marks a web choice).
        if (trackType == C.TRACK_TYPE_AUDIO && nativeAudioChoiceLabels.size() > 1) {
            for (int i = 0; i < nativeAudioChoiceLabels.size(); i++) {
                int webIndex = nativeAudioChoiceIndexes.get(i);
                choices.add(new NativeTrackChoice(null, webIndex, nativeAudioChoiceLabels.get(i), false,
                        webIndex == nativeAudioChoiceSelected));
            }
        }

        // Direct play with probe rows: Exo's own tracks under the shared row labels. A track this box
        // cannot play as it is stays listed ("plays as 5.1 AAC") and round-trips to the web remux.
        java.util.List<NativeAudioRows.Entry> rowEntries =
                trackType == C.TRACK_TYPE_AUDIO ? nativeAudioRowEntries() : null;
        if (rowEntries != null) {
            for (NativeAudioRows.Entry e : rowEntries) {
                if (e.supported) choices.add(new NativeTrackChoice(e.group, e.track, e.row.label, false, e.selected));
                else if (e.row.needsRemux) choices.add(new NativeTrackChoice(null, e.row.index, e.row.label, false, false));
            }
        }

        for (Tracks.Group group : nativePlayer.getCurrentTracks().getGroups()) {
            if (group.getType() != trackType) continue;
            if (rowEntries != null) continue;
            if (trackType == C.TRACK_TYPE_TEXT && nativeSubtitleChoiceRels.size() > 0) continue;
            if (trackType == C.TRACK_TYPE_AUDIO && nativeAudioChoiceLabels.size() > 1) continue;
            for (int i = 0; i < group.length; i++) {
                if (!group.isTrackSupported(i)) continue;
                Format f = group.getTrackFormat(i);
                if (trackType == C.TRACK_TYPE_TEXT && !nativeIsWyzieTrack(f)) continue;
                boolean selected = group.isTrackSelected(i);
                choices.add(new NativeTrackChoice(group, i,
                        nativeTrackLabel(f, trackType, choices.size()), false, selected));
            }
        }

        if (trackType == C.TRACK_TYPE_AUDIO) {
            for (int i = 0; i < nativeOtherVersionKeys.size(); i++) {
                choices.add(new NativeTrackChoice(null, -1, nativeOtherVersionLabels.get(i), false, false,
                        nativeOtherVersionKeys.get(i), "other_version", ""));
            }
        }

        if (choices.size() == (trackType == C.TRACK_TYPE_TEXT ? 1 : 0)) {
            showNativePlayerToast(trackType == C.TRACK_TYPE_TEXT
                    ? "No subtitles available"
                    : "No other audio tracks available");
            return;
        }

        java.util.ArrayList<String> labels = new java.util.ArrayList<>();
        java.util.ArrayList<Boolean> selected = new java.util.ArrayList<>();
        for (NativeTrackChoice choice : choices) {
            labels.add(choice.label);
            selected.add(choice.selected);
        }
        int syncLaterIndex = -1;
        int syncEarlierIndex = -1;
        int resetIndex = -1;
        // Brief 137: ExoPlayer has no delay for a track inside the file, so a file row shows no timing rows.
        // Brief 143: a file track read from the remux's side file is drawn by our overlay, which can.
        if (trackType == C.TRACK_TYPE_TEXT && nativeFileSubtitle == null) {
            labels.add("\u00a7Timing" + nativeSubShiftLabel()); // 3.5.1 option A: a quiet section label
            selected.add(false);
            syncEarlierIndex = labels.size();
            labels.add("Earlier \u00b7 subtitles 0.5 s sooner");
            selected.add(false);
            syncLaterIndex = labels.size();
            labels.add("Later \u00b7 subtitles 0.5 s later");
            selected.add(false);
            if (Math.abs(nativeSubtitleShift) >= 0.05f) {
                resetIndex = labels.size();
                labels.add("Reset timing");
                selected.add(false);
            }
        }
        String[] labelArray = labels.toArray(new String[0]);
        boolean[] selectedArray = new boolean[selected.size()];
        for (int i = 0; i < selected.size(); i++) selectedArray[i] = selected.get(i);
        final int later = syncLaterIndex;
        final int earlier = syncEarlierIndex;
        final int reset = resetIndex;
        showNativeChoiceSheet(trackType == C.TRACK_TYPE_TEXT ? "Subtitles" : "Audio",
                labelArray, selectedArray, which -> {
                    if (which == later) {
                        nativeSheetRestoreIndex = later - 1; // the "Timing" label is not a row
                        shiftNativeSubtitles(0.5f);
                    } else if (which == earlier) {
                        nativeSheetRestoreIndex = earlier - 1;
                        shiftNativeSubtitles(-0.5f);
                    } else if (which == reset) {
                        nativeSheetRestoreIndex = earlier >= 1 ? earlier - 1 : 0;
                        resetNativeSubtitleShift();
                    }
                    else applyNativeTrackChoice(trackType, choices.get(which));
                });
    }

    private boolean nativeIsWyzieTrack(Format f) {
        String label = f == null || f.label == null ? "" : f.label.toLowerCase(Locale.US);
        return label.contains("wyzie") || (!nativeSubtitleLabel.isEmpty()
                && label.contains(nativeSubtitleLabel.toLowerCase(Locale.US)));
    }

    private void applyNativeTrackChoice(int trackType, NativeTrackChoice choice) {
        if (nativePlayer == null) return;
        // Web-provided audio choice (server-muxed stream): the web layer owns the switch — it
        // respawns the stream with the chosen &audio= index at the current position.
        if (trackType == C.TRACK_TYPE_AUDIO && "other_version".equals(choice.subtitleAction)) {
            if (web != null && choice.subtitleRel != null && !choice.subtitleRel.isEmpty()) {
                web.evaluateJavascript("window.__tvNativeOtherVersion && window.__tvNativeOtherVersion("
                        + jsQuote(choice.subtitleRel) + "," + nativePosSecondsPrecise() + "," + nativeDurSeconds()
                        + "," + nativePlaybackToken + ")", null);
            }
            showNativeChrome(false);
            return;
        }
        if (trackType == C.TRACK_TYPE_AUDIO && choice.group == null) {
            if (web != null && choice.index >= 0) {
                web.evaluateJavascript("window.__tvNativeVideoAudio && window.__tvNativeVideoAudio("
                        + choice.index + "," + nativePosSecondsPrecise() + "," + nativeDurSeconds()
                        + "," + nativePlaybackToken + ")", null);
            }
            showNativeChrome(false);
            return;
        }
        if (trackType == C.TRACK_TYPE_TEXT && "versions".equals(choice.subtitleAction)) {
            requestNativeSubtitleVersions(choice.subtitleLang);
            showNativeChrome(false);
            return;
        }
        if (trackType == C.TRACK_TYPE_TEXT && "missing".equals(choice.subtitleAction)) {
            showNativePlayerToast(choice.label == null || choice.label.isEmpty()
                    ? "No subtitles found for this title" : choice.label);
            showNativeChrome(false);
            return;
        }
        if ("section".equals(choice.subtitleAction)) return;
        if (trackType == C.TRACK_TYPE_TEXT && "local_all".equals(choice.subtitleAction)) {
            requestNativeSubtitleShowAll();
            showNativeChrome(false);
            return;
        }
        // Brief 143: a file row with a track payload is drawn by ExoPlayer from the file (direct play);
        // one with an address (the remux's side file) goes through the overlay like online ones.
        org.json.JSONObject fileChoice = trackType == C.TRACK_TYPE_TEXT && choice.subtitleRel != null
                && choice.subtitleRel.startsWith("fs:") ? nativeFileForSubtitleRel(choice.subtitleRel) : null;
        if (trackType == C.TRACK_TYPE_TEXT && choice.subtitleRel != null && choice.subtitleRel.startsWith("fs:")
                && fileChoice == null && subtitleUrlForRel(choice.subtitleRel).isEmpty()) {
            showNativeChrome(false);
            return;
        }
        if (fileChoice != null) {
            org.json.JSONObject file = fileChoice;
            nativeSubtitleRel = choice.subtitleRel;
            nativeSubtitleLabel = choice.label;
            nativeSubtitleShift = 0f;
            nativeHasWyzieSubtitle = false;
            nativeSubtitleUrl = "";
            clearNativeSubtitleOverlay();
            nativeFileSubtitle = file;
            nativeFileSubtitleApplied = false;
            nativeSubtitleSeq++;
            // Notify JS selection BEFORE applying so a synchronous track-missing failure sees the intended selection (8th Audit P1 + Round 10 #4).
            notifyNativeSubtitleSelect(choice.subtitleRel);
            applyNativeFileSubtitle();
            showNativeChrome(false);
            return;
        }
        if (trackType == C.TRACK_TYPE_TEXT && choice.subtitleRel != null) {
            nativeFileSubtitle = null;
            nativeSubtitleRel = choice.subtitleRel;
            nativeSubtitleLabel = choice.label;
            nativeSubtitleLang = nativeLangFromSubtitleRel(choice.subtitleRel);
            String selectedSubtitleUrl = subtitleUrlForRel(choice.subtitleRel);
            nativeSubtitleShift = nativeShiftFromUrl(selectedSubtitleUrl);
            String cleanSubtitleUrl = stripNativeQueryParam(selectedSubtitleUrl, "shift");
            try {
                ValidatedNativeUrl subtitlePin = cleanSubtitleUrl.isEmpty() ? null : validateNativePlaybackUrl(cleanSubtitleUrl);
                nativeSubtitleUrl = subtitlePin == null ? "" : subtitlePin.connectUrl;
                nativeSubtitleHostHeader = subtitlePin == null ? "" : subtitlePin.hostHeader;
                nativeHasWyzieSubtitle = subtitlePin != null;
            } catch (Exception ex) {
                Log.w(TAG, "Blocked subtitle URL: " + redactNativeLogMessage(ex.getMessage()));
                nativeSubtitleUrl = "";
                nativeSubtitleHostHeader = "";
                nativeHasWyzieSubtitle = false;
                showNativePlayerToast("Subtitle URL was blocked");
                showNativeChrome(false);
                return;
            }
            disableNativeTextTracks();
            nativeSubtitleSeq++;
            loadNativeSubtitleOverlay(nativeSubtitleUrl);
            notifyNativeSubtitleSelect(choice.subtitleRel);
            showNativeChrome(false);
            return;
        }
        androidx.media3.common.TrackSelectionParameters.Builder b =
                nativePlayer.getTrackSelectionParameters().buildUpon();
        if (choice.off) {
            b.clearOverridesOfType(trackType).setTrackTypeDisabled(trackType, true);
            if (trackType == C.TRACK_TYPE_TEXT) {
                nativeFileSubtitle = null;
                nativeFileSubtitleApplied = false;
                nativeSubtitleRel = "";
                nativeSubtitleUrl = "";
                nativeSubtitleHostHeader = "";
                nativeSubtitleShift = 0f;
                nativeHasWyzieSubtitle = false;
                clearNativeSubtitleOverlay();
                if (nativePlayerView != null && nativePlayerView.getSubtitleView() != null) {
                    nativePlayerView.getSubtitleView().setVisibility(View.GONE);
                }
                nativeSubtitleSeq++;
                notifyNativeSubtitleSelect(null);
            }
        } else {
            if (trackType == C.TRACK_TYPE_TEXT) {
                nativeSubtitleRel = "";
                nativeSubtitleUrl = "";
                nativeSubtitleHostHeader = "";
                nativeSubtitleShift = 0f;
                nativeHasWyzieSubtitle = false;
                clearNativeSubtitleOverlay();
                if (nativePlayerView != null && nativePlayerView.getSubtitleView() != null) {
                    nativePlayerView.getSubtitleView().setVisibility(View.VISIBLE);
                }
            }
            // A manual DIRECT-PLAY audio pick must survive the player rebuilds that server-seek
            // respawns cause — remember its language so the rebuilt selector re-prefers it.
            if (trackType == C.TRACK_TYPE_AUDIO) {
                Format picked = choice.group.getTrackFormat(choice.index);
                // The viewer chose: the start check never moves it, and an AD pick stays AD after rebuilds.
                nativeAudioDescriptionChecked = true;
                nativeManualAudioIsDescription = NativeAudioDescription.isAudioDescription(picked, false);
                if (picked != null && picked.language != null && !picked.language.isEmpty()) {
                    nativeManualAudioLang = picked.language;
                }
            }
            b.setTrackTypeDisabled(trackType, false)
                    .setOverrideForType(new TrackSelectionOverride(choice.group.getMediaTrackGroup(), choice.index));
        }
        nativePlayer.setTrackSelectionParameters(b.build());
        showNativeChrome(false);
    }

    private org.json.JSONObject nativeFileForSubtitleRel(String rel) {
        if (rel == null) return null;
        for (int i = 0; i < nativeSubtitleChoiceRels.size(); i++) {
            if (!rel.equals(nativeSubtitleChoiceRels.get(i)) || i >= nativeSubtitleChoiceFiles.size()) continue;
            String raw = nativeSubtitleChoiceFiles.get(i);
            if (raw == null || raw.isEmpty()) return null;
            try { return new org.json.JSONObject(raw); } catch (Exception e) { return null; }
        }
        return null;
    }

    // Brief 137 step 4: once ExoPlayer knows the file's tracks, select the asked text track (or keep
    // text off when the web says subtitles are off for this file). A track that is missing or does not
    // match tells the web, which continues online; it never shows a neighbouring track.
    private void applyNativeFileSubtitle() {
        if (nativePlayer == null || !"video".equals(nativeMode)) return;
        Tracks tracks = nativePlayer.getCurrentTracks();
        if (tracks == null || tracks.isEmpty()) return;
        if (nativeFileSubtitle == null) {
            if (nativeFileSubtitlesActive && !nativeHasWyzieSubtitle && !nativeFileSubtitleApplied) {
                nativeFileSubtitleApplied = true;
                disableNativeTextTracks();
            }
            return;
        }
        if (nativeFileSubtitleApplied) return;
        nativeFileSubtitleApplied = true;
        NativeFileSubtitle.Pick pick = NativeFileSubtitle.find(tracks.getGroups(),
                nativeFileSubtitle.optInt("ordinal", -1), nativeFileSubtitle.optString("lang", ""),
                nativeFileSubtitle.optString("codec", ""), java.util.Collections.<String>emptyList());
        if (pick == null) {
            String rel = nativeSubtitleRel;
            nativeFileSubtitle = null;
            nativeSubtitleRel = "";
            nativeSubtitleLabel = "";
            disableNativeTextTracks();
            if (web != null) {
                web.evaluateJavascript("window.__tvNativeLastSubSeq=" + nativeSubtitleSeq
                        + ";window.__tvNativeFileSubtitleFailed && window.__tvNativeFileSubtitleFailed("
                        + jsQuote(rel) + "," + jsQuote("track not found or did not match") + "," + nativePlaybackToken + ")", null);
            }
            return;
        }
        clearNativeSubtitleOverlay();
        nativePlayer.setTrackSelectionParameters(nativePlayer.getTrackSelectionParameters().buildUpon()
                .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
                .setOverrideForType(new TrackSelectionOverride(pick.group.getMediaTrackGroup(), pick.track))
                .build());
        if (nativePlayerView != null && nativePlayerView.getSubtitleView() != null) {
            nativePlayerView.getSubtitleView().setVisibility(View.VISIBLE);
        }
    }

    private void disableNativeTextTracks() {
        if (nativePlayer == null) return;
        androidx.media3.common.TrackSelectionParameters.Builder b =
                nativePlayer.getTrackSelectionParameters().buildUpon();
        b.clearOverridesOfType(C.TRACK_TYPE_TEXT).setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true);
        nativePlayer.setTrackSelectionParameters(b.build());
        if (nativePlayerView != null && nativePlayerView.getSubtitleView() != null) {
            nativePlayerView.getSubtitleView().setVisibility(View.GONE);
        }
    }

    private String subtitleUrlForRel(String rel) {
        if (rel == null || rel.isEmpty()) return "";
        for (int i = 0; i < nativeSubtitleChoiceRels.size(); i++) {
            if (rel.equals(nativeSubtitleChoiceRels.get(i)) && i < nativeSubtitleChoiceUrls.size()) {
                return nativeSubtitleChoiceUrls.get(i);
            }
        }
        return "";
    }

    private String nativeTrackLabel(Format f, int trackType, int ordinal) {
        if (trackType == C.TRACK_TYPE_TEXT) {
            return nativeSubtitleLabel == null || nativeSubtitleLabel.isEmpty() ? "Subtitles" : nativeSubtitleLabel;
        }
        StringBuilder s = new StringBuilder();
        if (f.label != null && !f.label.trim().isEmpty()) s.append(f.label.trim());
        String lang = nativeLangName(f.language);
        if (!lang.isEmpty()) {
            if (s.length() > 0) s.append(" - ");
            s.append(lang);
        }
        if (trackType == C.TRACK_TYPE_AUDIO) {
            if (f.channelCount > 0) {
                if (s.length() > 0) s.append(" - ");
                s.append(f.channelCount).append("ch");
            }
            String codec = nativeCodecName(f.sampleMimeType, f.codecs);
            if (!codec.isEmpty()) {
                if (s.length() > 0) s.append(" - ");
                s.append(codec);
            }
        }
        if (s.length() == 0) s.append(trackType == C.TRACK_TYPE_TEXT ? "Subtitle " : "Audio ").append(ordinal + 1);
        return s.toString();
    }

    private String nativeLangName(String language) {
        if (language == null || language.trim().isEmpty() || "und".equalsIgnoreCase(language)) return "";
        java.util.Locale loc = java.util.Locale.forLanguageTag(language);
        String name = loc.getDisplayLanguage(java.util.Locale.US);
        return name == null || name.isEmpty() ? language.toUpperCase(java.util.Locale.US) : name;
    }

    private String nativeLangFromSubtitleRel(String rel) {
        if (rel == null) return "";
        String[] parts = rel.split(":");
        return parts.length >= 2 ? parts[1] : "";
    }

    private String nativeLabelForSubtitleRel(String rel) {
        String lang = nativeLangName(nativeLangFromSubtitleRel(rel));
        return lang.isEmpty() ? "Subtitles" : lang;
    }

    private void notifyNativeSubtitleSelect(String rel) {
        if (web == null) return;
        web.evaluateJavascript("window.__tvNativeLastSubSeq=" + nativeSubtitleSeq
                + ";window.__tvNativeSubtitleSelect && window.__tvNativeSubtitleSelect("
                + (rel == null ? "null" : org.json.JSONObject.quote(rel))
                + "," + nativePosSecondsPrecise() + "," + nativeDurSeconds()
                + "," + nativePlaybackToken + ")", null);
    }

    private void requestNativeSubtitleVersions(String lang) {
        if (web == null) return;
        nativeOpenSubtitleMenuAfterRefresh = true;
        web.evaluateJavascript("window.__tvNativeSubtitleVersions && window.__tvNativeSubtitleVersions("
                + org.json.JSONObject.quote(lang == null || lang.isEmpty() ? "en" : lang)
                + "," + nativePosSecondsPrecise() + "," + nativeDurSeconds()
                + "," + nativePlaybackToken + ")", null);
    }

    private void requestNativeSubtitleShowAll() {
        if (web == null) return;
        nativeOpenSubtitleMenuAfterRefresh = true;
        web.evaluateJavascript("window.__tvNativeSubtitleShowAll && window.__tvNativeSubtitleShowAll("
                + nativePosSecondsPrecise() + "," + nativeDurSeconds()
                + "," + nativePlaybackToken + ")", null);
    }

    private String nativeCodecName(String mime, String codecs) {
        String m = (mime == null ? "" : mime).toLowerCase(Locale.US);
        String c = (codecs == null ? "" : codecs).toLowerCase(Locale.US);
        String v = m + " " + c;
        if (v.contains("dvh") || v.contains("dovi") || v.contains("dolby-vision")) return "Dolby Vision";
        if (v.contains("h265") || v.contains("hevc")) return "HEVC";
        if (v.contains("h264") || v.contains("avc")) return "H.264";
        if (v.contains("av01") || v.contains("av1")) return "AV1";
        if (v.contains("vp9")) return "VP9";
        if (v.contains("true-hd") || v.contains("truehd")) return "TrueHD";
        if (v.contains("eac3-joc")) return "E-AC3 Atmos";
        if (v.contains("eac3") || v.contains("e-ac-3")) return "E-AC3";
        if (v.contains("ac3") || v.contains("ac-3")) return "AC3";
        if (v.contains("dts")) return "DTS";
        if (v.contains("aac")) return "AAC";
        if (v.contains("opus")) return "Opus";
        if (v.contains("flac")) return "FLAC";
        if (!m.isEmpty()) return m.replace("video/", "").replace("audio/", "").toUpperCase(Locale.US);
        return "";
    }

    private void showNativeQualityMenu() {
        if (nativePlayer == null) return;
        if (!"video".equals(nativeMode) || !nativeHasQualityChoices) return;
        showNativeChrome(false);
        String label = nativeQualityLabel == null || nativeQualityLabel.isEmpty() ? "1080p" : nativeQualityLabel;
        String[] labels = new String[]{
                "Original (" + label + ")",
                "1080p optimized",
                "720p optimized",
                "480p optimized"
        };
        boolean[] selected = new boolean[]{
                !"transcode".equals(nativeKind),
                nativeTranscodeHeight == 1080,
                nativeTranscodeHeight == 720,
                nativeTranscodeHeight == 480
        };
        showNativeChoiceSheet("Quality", labels, selected, this::chooseNativeQuality);
    }

    private void chooseNativeQuality(int which) {
        if (web == null) return;
        String quality = which <= 0 ? "orig" : (which == 1 ? "1080" : (which == 2 ? "720" : "480"));
        web.evaluateJavascript("window.__tvNativeVideoQuality && window.__tvNativeVideoQuality("
                + org.json.JSONObject.quote(quality) + "," + nativePosSecondsPrecise() + "," + nativeDurSeconds()
                + "," + nativePlaybackToken + ")", null);
        showNativeChrome(false);
    }

    private boolean nativeSheetOpen() {
        return nativeSheet != null && nativeSheet.getVisibility() == View.VISIBLE;
    }

    private void hideNativeSheet() {
        if (nativeSheet == null) return;
        nativeStatsOpen = false;
        nativeSheet.setVisibility(View.GONE);
        nativeSheet.removeAllViews();
        nativeSheetScroll = null;
        nativeSheetRows = null;
        if (nativeSheetReturnFocus != null) nativeSheetReturnFocus.requestFocus();
        nativeSheetReturnFocus = null;
        nativeSheetRestoreIndex = -1;
        showNativeChrome(false);
    }

    private void showNativeChoiceSheet(String title, String[] labels, NativeChoiceHandler handler) {
        showNativeChoiceSheet(title, labels, null, handler);
    }

    private int nativeSheetWidthPx() {
        int screen = Math.max(1, getResources().getDisplayMetrics().widthPixels);
        if (isTvDevice()) return dp(360);
        return Math.max(dp(260), Math.min(dp(348), screen - dp(32)));
    }

    private int nativeSheetSideMarginPx() {
        return isTvDevice() ? dp(34) : dp(16);
    }

    // Sits cleanly right above the tighter seek bar (~92dp top edge on TV), maximizing height so
    // CC, Audio, HD, and Playback stats fit in view without needing to scroll.
    private int nativeSheetBottomMarginPx() {
        int screen = Math.max(1, getResources().getDisplayMetrics().heightPixels);
        if (isTvDevice()) return dp(102);
        return Math.max(dp(74), Math.min(dp(96), screen / 5));
    }

    private int nativeSheetVerticalReservePx() {
        if (isTvDevice()) {
            return nativeSheetBottomMarginPx() + dp(56) + dp(46); // top title bar + sheet header/padding
        }
        return dp(176);
    }

    private void updateNativeSheetLayout() {
        if (nativeSheet == null) return;
        ViewGroup.LayoutParams raw = nativeSheet.getLayoutParams();
        if (!(raw instanceof FrameLayout.LayoutParams)) return;
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) raw;
        int side = nativeSheetSideMarginPx();
        lp.width = nativeSheetWidthPx();
        lp.height = ViewGroup.LayoutParams.WRAP_CONTENT;
        lp.gravity = android.view.Gravity.END | android.view.Gravity.BOTTOM;
        lp.setMargins(side, 0, side, nativeSheetBottomMarginPx());
        nativeSheet.setLayoutParams(lp);
    }

    private int nativeSheetRowsViewportHeight(int count) {
        int screen = Math.max(1, getResources().getDisplayMetrics().heightPixels);
        int max = Math.max(dp(120), Math.min(dp(380), screen - nativeSheetVerticalReservePx()));
        int needed = Math.max(dp(43), count * dp(43) + dp(6));
        return Math.min(max, needed);
    }

    private java.util.ArrayList<View> nativeSheetFocusableRows() {
        java.util.ArrayList<View> rows = new java.util.ArrayList<>();
        ViewGroup parent = nativeSheetRows != null ? nativeSheetRows : nativeSheet;
        if (parent == null) return rows;
        int start = parent == nativeSheet ? 1 : 0;
        for (int i = start; i < parent.getChildCount(); i++) {
            View row = parent.getChildAt(i);
            if (row != null && row.getVisibility() == View.VISIBLE && row.isFocusable()) rows.add(row);
        }
        return rows;
    }

    private void focusNativeSheetRow(java.util.ArrayList<View> rows, int index) {
        if (rows == null || rows.isEmpty()) return;
        int safe = Math.max(0, Math.min(rows.size() - 1, index));
        View row = rows.get(safe);
        row.requestFocus();
        final ScrollView sv = nativeSheetScroll;
        if (sv != null) {
            sv.post(() -> sv.scrollTo(0, Math.max(0, row.getTop() - dp(8))));
        }
    }

    private void showNativeChoiceSheet(String title, String[] labels, boolean[] selectedRows, NativeChoiceHandler handler) {
        if (nativeSheet == null) return;
        nativeProgress.removeCallbacks(nativeHideChrome);
        nativeSheetReturnFocus = getCurrentFocus();
        nativeSheet.removeAllViews();
        nativeSheetScroll = null;
        nativeSheetRows = null;
        updateNativeSheetLayout();

        TextView head = new TextView(this);
        head.setText(title);
        head.setTextColor(0xFFEDEFF3);
        head.setTextSize(17); // 3.5.1 option A: a real title, like the web menus
        head.setTypeface(Typeface.DEFAULT_BOLD);
        head.setPadding(dp(10), dp(2), dp(10), dp(10));
        nativeSheet.addView(head, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        nativeSheetScroll = new ScrollView(this);
        nativeSheetScroll.setFillViewport(false);
        nativeSheetScroll.setClipToPadding(false);
        nativeSheetScroll.setPadding(0, 0, 0, dp(2));
        nativeSheetRows = new LinearLayout(this);
        nativeSheetRows.setOrientation(LinearLayout.VERTICAL);
        nativeSheetScroll.addView(nativeSheetRows, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        for (int i = 0; i < labels.length; i++) {
            final int index = i;
            boolean selected = selectedRows != null && i < selectedRows.length && selectedRows[i];
            if (labels[i] != null && labels[i].startsWith("§")) { // 3.5.1 option A: a section label ("Timing")
                TextView sec = new TextView(this);
                sec.setText(labels[i].substring(1));
                sec.setTextColor(0x80EDEFF3);
                sec.setTextSize(12);
                sec.setPadding(dp(12), dp(10), dp(12), dp(2));
                sec.setFocusable(false);
                nativeSheetRows.addView(sec);
                continue;
            }
            TextView row = nativeSheetRow(labels[i], selected);
            row.setOnClickListener(v -> {
                hideNativeSheet();
                handler.choose(index);
            });
            nativeSheetRows.addView(row);
        }
        nativeSheet.addView(nativeSheetScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, nativeSheetRowsViewportHeight(labels.length)));

        nativeSheet.setVisibility(View.VISIBLE);
        nativeSheet.bringToFront();
        int focusIndex = nativeSheetRestoreIndex >= 0 ? nativeSheetRestoreIndex : 0;
        nativeSheetRestoreIndex = -1;
        java.util.ArrayList<View> rows = nativeSheetFocusableRows();
        if (!rows.isEmpty()) focusNativeSheetRow(rows, focusIndex);
    }

    // 3.5.1 (owner pick option A): "English  online · best match" — the name, then its detail quieter.
    private CharSequence nativeSheetRowText(String label, boolean focused) {
        String text = label == null ? "" : label;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("^(.*?)\\s+(?:\u00b7|-|\u2014)\\s+(.+)$").matcher(text);
        if (!m.find()) return text;
        String name = m.group(1), detail = m.group(2);
        android.text.SpannableString sp = new android.text.SpannableString(name + "  " + detail);
        int at = name.length() + 2;
        sp.setSpan(new android.text.style.ForegroundColorSpan(focused ? 0x9914161A : 0x80EDEFF3), at, sp.length(), android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        sp.setSpan(new android.text.style.RelativeSizeSpan(0.86f), at, sp.length(), android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        sp.setSpan(new android.text.style.StyleSpan(Typeface.NORMAL), at, sp.length(), android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        return sp;
    }

    private void setNativeSheetCheck(TextView row, boolean selected, boolean focused) {
        if (!selected) { row.setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, 0, 0); return; }
        android.graphics.drawable.Drawable d = getDrawable(R.drawable.ic_sheet_check);
        if (d != null) { d = d.mutate(); d.setTint(focused ? 0xFF14161A : 0xFFEDEFF3); }
        row.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, d, null);
        row.setCompoundDrawablePadding(dp(8));
    }

    private TextView nativeSheetRow(String label, boolean selected) {
        TextView row = new TextView(this);
        row.setText(nativeSheetRowText(label, false));
        row.setTextColor(selected ? 0xFFEDEFF3 : 0xDDEDEFF3);
        row.setTextSize(14);
        row.setTypeface(Typeface.DEFAULT_BOLD);
        row.setGravity(android.view.Gravity.CENTER_VERTICAL);
        row.setSingleLine(true);
        row.setEllipsize(TextUtils.TruncateAt.END);
        row.setFocusable(true);
        row.setClickable(true);
        row.setPadding(dp(12), 0, dp(12), 0);
        row.setBackground(nativeSheetRowBg(false, selected));
        setNativeSheetCheck(row, selected, false);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(44));
        lp.topMargin = dp(2);
        row.setLayoutParams(lp);
        row.setOnFocusChangeListener((v, hasFocus) -> {
            v.setBackground(nativeSheetRowBg(hasFocus, selected));
            ((TextView) v).setTextColor(hasFocus ? 0xFF14161A : selected ? 0xFFEDEFF3 : 0xDDEDEFF3);
            ((TextView) v).setText(nativeSheetRowText(label, hasFocus));
            setNativeSheetCheck((TextView) v, selected, hasFocus);
            // A row longer than the sheet ("Korean · TrueHD 7.1 · Atmos · plays as 5.1 AAC") scrolls
            // its full text while focused; unfocused rows keep the end cut (brief 137).
            ((TextView) v).setEllipsize(hasFocus ? TextUtils.TruncateAt.MARQUEE : TextUtils.TruncateAt.END);
            v.setSelected(hasFocus);
        });
        row.setMarqueeRepeatLimit(-1);
        return row;
    }

    private GradientDrawable nativeSheetRowBg(boolean focused, boolean selected) {
        GradientDrawable d = new GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,
                focused
                        ? new int[]{0xFFEDEFF3, 0xFFEDEFF3}
                        : new int[]{0x0012091D, 0x0012091D}); // 3.5.1 option A: the check marks the chosen row
        d.setCornerRadius(dp(6));
        d.setStroke(0, 0x00000000); // Graphite: no edge lines
        return d;
    }

    private Format nativeSelectedFormat(int trackType) {
        if (nativePlayer == null) return null;
        for (Tracks.Group group : nativePlayer.getCurrentTracks().getGroups()) {
            if (group.getType() != trackType) continue;
            for (int i = 0; i < group.length; i++) {
                if (group.isTrackSelected(i)) return group.getTrackFormat(i);
            }
        }
        return null;
    }

    private String nativeBitrateLabel(int bitrate) {
        if (bitrate <= 0) return "";
        double mbps = bitrate / 1_000_000.0;
        return mbps >= 10
                ? Math.round(mbps) + " Mbps"
                : String.format(Locale.US, "%.1f Mbps", mbps);
    }

    private String nativeFileSizeLabel(long bytes) {
        if (bytes <= 0) return "";
        double n = bytes;
        if (n >= 1099511627776.0) return String.format(Locale.US, "%.2f TB", n / 1099511627776.0);
        if (n >= 1073741824.0) return String.format(Locale.US, "%.2f GB", n / 1073741824.0);
        if (n >= 1048576.0) return String.format(Locale.US, "%.1f MB", n / 1048576.0);
        if (n >= 1024.0) return Math.round(n / 1024.0) + " KB";
        return bytes + " B";
    }

    private String nativeVideoStatsLabel(Format f) {
        if (f == null) return "";
        java.util.ArrayList<String> parts = new java.util.ArrayList<>();
        if (f.width > 0 && f.height > 0) parts.add(f.width + "x" + f.height);
        String codec = nativeCodecName(f.sampleMimeType, f.codecs);
        if (!codec.isEmpty()) parts.add(codec);
        if (f.frameRate > 0) parts.add(String.format(Locale.US, "%.0f fps", f.frameRate));
        String br = nativeBitrateLabel(f.averageBitrate > 0 ? f.averageBitrate : f.peakBitrate);
        if (!br.isEmpty()) parts.add(br);
        return TextUtils.join(" - ", parts);
    }

    private String nativeAudioStatsLabel(Format f) {
        if (f == null) return "";
        java.util.ArrayList<String> parts = new java.util.ArrayList<>();
        String codec = nativeCodecName(f.sampleMimeType, f.codecs);
        if (!codec.isEmpty()) parts.add(codec);
        if (f.channelCount > 0) parts.add(f.channelCount + "ch");
        if (f.sampleRate > 0) parts.add(Math.round(f.sampleRate / 1000.0) + " kHz");
        if (f.language != null && !f.language.trim().isEmpty()) parts.add(f.language.trim());
        return TextUtils.join(" - ", parts);
    }

    private long nativeBufferedAheadMs() {
        if (nativePlayer == null) return 0L;
        long pos = nativePlayer.getCurrentPosition();
        long buf = nativePlayer.getBufferedPosition();
        if (pos == C.TIME_UNSET || buf == C.TIME_UNSET || buf < pos) return 0L;
        return Math.max(0L, buf - pos);
    }

    // Magenta is the watched point. The pale stretch is how far the TV has loaded.
    // A custom track is required: the device theme's seek bar often hides secondary progress.
    // The theme track is only a few pixels tall. Insetting that track again wiped the bar
    // out on the phone and the TV, so the line between the times disappeared.
    private void styleNativeSeekTrack() {
        int track = dp(4);
        float radius = track / 2f;
        GradientDrawable background = nativeSeekTrack(0x38EDEFF3, radius);
        GradientDrawable loaded = nativeSeekTrack(0x66EDEFF3, radius);
        GradientDrawable played = nativeSeekTrack(0xFFEDEFF3, radius);
        ClipDrawable loadedClip = new ClipDrawable(loaded, android.view.Gravity.START, ClipDrawable.HORIZONTAL);
        ClipDrawable playedClip = new ClipDrawable(played, android.view.Gravity.START, ClipDrawable.HORIZONTAL);
        LayerDrawable layers = new LayerDrawable(new android.graphics.drawable.Drawable[] { background, loadedClip, playedClip });
        layers.setId(0, android.R.id.background);
        layers.setId(1, android.R.id.secondaryProgress);
        layers.setId(2, android.R.id.progress);
        for (int i = 0; i < 3; i++) {
            layers.setLayerHeight(i, track);
            layers.setLayerGravity(i, android.view.Gravity.CENTER_VERTICAL);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            nativeSeek.setMinHeight(track);
            nativeSeek.setMaxHeight(dp(40));
        }
        nativeSeek.setProgressDrawable(layers);
        nativeSeek.setSplitTrack(false);
        nativeSeek.setMinimumHeight(dp(40));
    }

    private GradientDrawable nativeSeekTrack(int color, float radius) {
        GradientDrawable track = new GradientDrawable();
        track.setShape(GradientDrawable.RECTANGLE);
        track.setColor(color);
        track.setCornerRadius(radius);
        return track;
    }

    // 0–NATIVE_SEEK_MAX on the same clock as the thumb. Remux playback adds the file start
    // offset, because ExoPlayer's buffer is measured from the remux, not the movie.
    private int nativeBufferedSeekProgress() {
        if (nativePlayer == null) return 0;
        long durMs = nativeDurationMs();
        if (durMs <= 0L || durMs == C.TIME_UNSET) return 0;
        long buf = nativePlayer.getBufferedPosition();
        if (buf == C.TIME_UNSET || buf < 0L) return 0;
        long displayBufMs = Math.max(nativeDisplayPositionMs(), nativeStartOffsetMs + buf);
        return (int) Math.min(NATIVE_SEEK_MAX, Math.max(0L, (displayBufMs * NATIVE_SEEK_MAX) / durMs));
    }

    private long nativeBandwidthEstimate() {
        if (nativeBandwidthMeter == null) return 0L;
        long estimate = nativeBandwidthMeter.getBitrateEstimate();
        return estimate > 0 ? estimate : 0L;
    }

    private String nativePlaybackQualityLabel() {
        if (nativeTranscodeHeight > 0) return nativeTranscodeHeight == 2160 ? "4K" : nativeTranscodeHeight + "p";
        return nativeQualityLabel == null || nativeQualityLabel.isEmpty() ? "Auto" : nativeQualityLabel;
    }

    private String nativeStatsJson() {
        try {
            Format video = nativeSelectedFormat(C.TRACK_TYPE_VIDEO);
            Format audio = nativeSelectedFormat(C.TRACK_TYPE_AUDIO);
            org.json.JSONObject j = new org.json.JSONObject();
            j.put("player", "ExoPlayer");
            j.put("mode", nativeMode == null ? "" : nativeMode);
            j.put("kind", nativeKind == null ? "" : nativeKind);
            j.put("quality", nativePlaybackQualityLabel());
            j.put("title", nativePlaybackTitle == null ? "" : nativePlaybackTitle);
            j.put("size", nativePlaybackSizeBytes);
            j.put("video", nativeVideoStatsLabel(video));
            j.put("audio", nativeAudioStatsLabel(audio));
            j.put("bufferedSec", Math.round(nativeBufferedAheadMs() / 1000.0));
            j.put("bandwidth", nativeBandwidthEstimate());
            return j.toString();
        } catch (Exception e) {
            return "{}";
        }
    }

    private String[] nativeStatsRows() {
        java.util.ArrayList<String> rows = new java.util.ArrayList<>();
        String mode = "live".equals(nativeMode) ? "Live TV" : ("video".equals(nativeMode) ? "Movie / episode" : "Player");
        rows.add("Player: ExoPlayer");
        rows.add("Mode: " + mode);
        rows.add("Path: " + (nativeKind == null || nativeKind.isEmpty() ? "direct" : nativeKind));
        rows.add("Quality: " + nativePlaybackQualityLabel());
        rows.add("Size: " + (nativePlaybackSizeBytes > 0 ? nativeFileSizeLabel(nativePlaybackSizeBytes) : "Unknown"));
        String video = nativeVideoStatsLabel(nativeSelectedFormat(C.TRACK_TYPE_VIDEO));
        String audio = nativeAudioStatsLabel(nativeSelectedFormat(C.TRACK_TYPE_AUDIO));
        rows.add("Video: " + (video.isEmpty() ? "Detecting" : video));
        rows.add("Audio: " + (audio.isEmpty() ? "Detecting" : audio));
        long buffered = nativeBufferedAheadMs();
        rows.add("Buffered: " + (buffered > 0 ? Math.round(buffered / 1000.0) + "s ahead" : "Detecting"));
        long bw = nativeBandwidthEstimate();
        rows.add("Bandwidth: " + (bw > 0 ? nativeBitrateLabel((int) Math.min(Integer.MAX_VALUE, bw)) : "Detecting"));
        return rows.toArray(new String[0]);
    }

    // 3.5.0 (owner pick "C"): Playback stats is an info card, not a menu of selectable rows.
    // Headline tags (how it plays, quality, codec, audio, size) then a few detail lines that refresh
    // every second while the card is open. Nothing to select: OK or Back closes it.
    private TextView nativeStatsVideoLine, nativeStatsAudioLine, nativeStatsSizeLine, nativeStatsBufferLine, nativeStatsBandwidthLine;
    private boolean nativeStatsOpen;
    private final Runnable nativeStatsTick = new Runnable() {
        @Override public void run() {
            if (!nativeStatsOpen || !nativeSheetOpen()) { nativeStatsOpen = false; return; }
            updateNativeStatsLines();
            if (nativeProgress != null) nativeProgress.postDelayed(this, 1000);
        }
    };

    private void showNativeStatsSheet() {
        if (nativeSheet == null) return;
        nativeProgress.removeCallbacks(nativeHideChrome);
        nativeSheetReturnFocus = getCurrentFocus();
        nativeSheet.removeAllViews();
        nativeSheetScroll = null;
        nativeSheetRows = null;
        updateNativeSheetLayout();

        TextView head = new TextView(this);
        head.setText("Playback stats");
        head.setTextColor(0xFFEDEFF3);
        head.setTextSize(17); // 3.5.1 option A: same title size as the menus
        head.setTypeface(Typeface.DEFAULT_BOLD);
        head.setPadding(dp(4), dp(2), dp(4), dp(10));
        nativeSheet.addView(head, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Headline tags, wrapped onto as many lines as the card width needs.
        java.util.ArrayList<String> tags = new java.util.ArrayList<>();
        String kind = nativeKind == null ? "" : nativeKind.trim();
        tags.add(kind.isEmpty() || "direct".equalsIgnoreCase(kind) ? "Direct play"
                : Character.toUpperCase(kind.charAt(0)) + kind.substring(1));
        if ("live".equals(nativeMode)) tags.add("Live TV");
        else if (nativePlaybackDelivery != null && !nativePlaybackDelivery.isEmpty()) tags.add(nativePlaybackDelivery);
        tags.add(nativePlaybackQualityLabel());
        Format vf = nativeSelectedFormat(C.TRACK_TYPE_VIDEO);
        String vcodec = vf == null ? "" : nativeCodecName(vf.sampleMimeType, vf.codecs);
        if (!vcodec.isEmpty()) tags.add(vcodec);
        Format af = nativeSelectedFormat(C.TRACK_TYPE_AUDIO);
        if (af != null) {
            String acodec = nativeCodecName(af.sampleMimeType, af.codecs);
            String ch = af.channelCount == 6 ? "5.1" : af.channelCount == 8 ? "7.1" : af.channelCount > 0 ? af.channelCount + "ch" : "";
            String a = (acodec + " " + ch).trim();
            if (!a.isEmpty()) tags.add(a);
        }
        if (nativePlaybackSizeBytes > 0) tags.add(nativeFileSizeLabel(nativePlaybackSizeBytes));
        int avail = nativeSheetWidthPx() - nativeSheet.getPaddingLeft() - nativeSheet.getPaddingRight() - dp(8);
        LinearLayout tagLine = null;
        int used = 0;
        for (int i = 0; i < tags.size(); i++) {
            TextView t = nativeStatsTag(tags.get(i), i == 0);
            t.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED);
            int w = t.getMeasuredWidth() + dp(6);
            if (tagLine == null || used + w > avail) {
                tagLine = new LinearLayout(this);
                tagLine.setOrientation(LinearLayout.HORIZONTAL);
                tagLine.setPadding(dp(4), 0, dp(4), dp(6));
                nativeSheet.addView(tagLine, new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
                used = 0;
            }
            LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            tlp.rightMargin = dp(6);
            tagLine.addView(t, tlp);
            used += w;
        }

        if (nativePlaybackDelivery != null && !nativePlaybackDelivery.isEmpty()) {
            nativeStatsLine("Delivery").setText(nativePlaybackDelivery);
        }
        nativeStatsVideoLine = nativeStatsLine("Video");
        nativeStatsAudioLine = nativeStatsLine("Audio");
        nativeStatsSizeLine = nativeStatsLine("File size");
        nativeStatsBufferLine = nativeStatsLine("Buffered");
        nativeStatsBandwidthLine = nativeStatsLine("Bandwidth");
        nativeStatsLine("Player").setText("ExoPlayer (Android)");
        updateNativeStatsLines();

        nativeSheet.setVisibility(View.VISIBLE);
        nativeSheet.bringToFront();
        nativeSheet.requestFocus();
        nativeStatsOpen = true;
        nativeProgress.removeCallbacks(nativeStatsTick);
        nativeProgress.postDelayed(nativeStatsTick, 1000);
    }

    private TextView nativeStatsTag(String text, boolean strong) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(12);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setSingleLine(true);
        t.setTextColor(strong ? 0xFF14161A : 0xFFEDEFF3);
        t.setPadding(dp(9), dp(4), dp(9), dp(5));
        t.setBackground(nativePillBg(strong ? 0xFFEDEFF3 : 0x1AEDEFF3, 0x00000000, dp(6))); // 3.5.1 option A: soft fill, no outline
        return t;
    }

    // One "Label   value" line with a hairline above; returns the value view.
    private TextView nativeStatsLine(String label) {
        LinearLayout line = new LinearLayout(this);
        line.setOrientation(LinearLayout.HORIZONTAL);
        line.setGravity(android.view.Gravity.CENTER_VERTICAL);
        line.setPadding(dp(4), dp(5), dp(4), dp(5));
        View rule = new View(this);
        rule.setBackgroundColor(0x00000000); // 3.5.1 option A: no lines between rows (spacing only)
        nativeSheet.addView(rule, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1) / 2)));
        TextView k = new TextView(this);
        k.setText(label);
        k.setTextSize(12);
        k.setTextColor(0x99EDEFF3);
        line.addView(k, new LinearLayout.LayoutParams(dp(78), ViewGroup.LayoutParams.WRAP_CONTENT));
        TextView v = new TextView(this);
        v.setTextSize(12);
        v.setTextColor(0xFFEDEFF3);
        v.setSingleLine(true);
        v.setEllipsize(TextUtils.TruncateAt.END);
        line.addView(v, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        nativeSheet.addView(line, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return v;
    }

    private void updateNativeStatsLines() {
        if (nativeStatsVideoLine != null) {
            String video = nativeVideoStatsLabel(nativeSelectedFormat(C.TRACK_TYPE_VIDEO)).replace(" - ", " · ");
            nativeStatsVideoLine.setText(video.isEmpty() ? "Detecting" : video);
        }
        if (nativeStatsAudioLine != null) {
            String audio = nativeAudioStatsLabel(nativeSelectedFormat(C.TRACK_TYPE_AUDIO)).replace(" - ", " · ");
            nativeStatsAudioLine.setText(audio.isEmpty() ? "Detecting" : audio);
        }
        if (nativeStatsSizeLine != null) {
            nativeStatsSizeLine.setText(nativePlaybackSizeBytes > 0 ? nativeFileSizeLabel(nativePlaybackSizeBytes) : "Unknown");
        }
        if (nativeStatsBufferLine != null) {
            long buffered = nativeBufferedAheadMs();
            nativeStatsBufferLine.setText(buffered > 0 ? Math.round(buffered / 1000.0) + " s ahead" : "Detecting");
        }
        if (nativeStatsBandwidthLine != null) {
            long bw = nativeBandwidthEstimate();
            nativeStatsBandwidthLine.setText(bw > 0 ? nativeBitrateLabel((int) Math.min(Integer.MAX_VALUE, bw)) : "Detecting");
        }
    }

    private void playNativeNextEpisode() {
        String mode = nativeMode;
        long dur = nativeDurSeconds();
        long playbackToken = nativePlaybackToken;
        if (!"video".equals(mode)) return;
        nativeNextHandoffStartSeq = nativePlaybackStartSeq;
        silenceNativeVideoForHandoff();
        if (nativeLoading != null) {
            showNativeLoading(
                    nativePlaybackTitle == null || nativePlaybackTitle.isEmpty() ? "Next episode" : nativePlaybackTitle,
                    nativePlaybackBackdropUrl);
            // Review R5: an older page refuses without telling the shell; never leave this loader up.
            armUpNextStuckLoaderNet();
        }
        // JS owns the atomic player-to-player handoff. Cover first so the next title
        // cannot flash at 00:00 while /api/play is still mounting.
        evalJs("window.__tvNativeVideoNext && __tvNativeVideoNext("
                + nativePosSecondsPrecise() + "," + dur + "," + playbackToken + ")", null);
    }

    private void startNativeProgress() {
        nativeProgress.removeCallbacksAndMessages(null);
        nativeProgressRunning = true;
        nativeProgress.post(new Runnable() {
            @Override public void run() {
                if (!nativePlayerOpen()) {
                    nativeProgressRunning = false;
                    return;
                }
                applyNativeStartSeekIfReady();
                updateNativeChrome();
                updateNativeSkipBtn();
                updateNativeLiveWatchdog();
                updateNativeVideoWatchdog();
                if ("video".equals(nativeMode)) {
                    if (!nativePercentResumePending) {
                        rememberNativeVideoPosition();
                        evalJs("window.__tvNativeVideoProgress && __tvNativeVideoProgress("
                                + nativePosSecondsPrecise() + "," + nativeDurSeconds() + "," + nativePlaybackToken + ")", null);
                    }
                }
                long now = SystemClock.elapsedRealtime();
                if (!nativePercentResumePending && now - nativeLastStatsMs >= 2000L) {
                    nativeLastStatsMs = now;
                    evalJs("window.__tvNativeVideoStats && window.__tvNativeVideoStats("
                            + nativeStatsJson() + "," + nativePlaybackToken + ")", null);
                }
                nativeProgress.postDelayed(this, 1000);
            }
        });
    }

    private void updateNativeLiveWatchdog() {
        if (!"live".equals(nativeMode) || nativePlayer == null) return;
        if (!nativePlayer.getPlayWhenReady()) {
            nativeLiveUnhealthySinceMs = 0L;
            return;
        }
        int state = nativePlayer.getPlaybackState();
        boolean waitingForLiveData = state == Player.STATE_BUFFERING
                || (state == Player.STATE_READY && nativePlayer.getPlayWhenReady()
                && !nativePlayer.isPlaying());
        boolean unhealthy = state == Player.STATE_IDLE || state == Player.STATE_ENDED || waitingForLiveData;
        if (!unhealthy) {
            nativeLiveUnhealthySinceMs = 0L;
            long now = SystemClock.elapsedRealtime();
            if (nativePlayer.isPlaying()) {
                if (nativeLivePlayingSinceMs <= 0L) nativeLivePlayingSinceMs = now;
                else if (nativeLiveRecoveryCount > 0 && now - nativeLivePlayingSinceMs >= 15000L) {
                    nativeLiveRecoveryCount = 0;
                }
            }
            return;
        }
        nativeLivePlayingSinceMs = 0L;
        long now = SystemClock.elapsedRealtime();
        if (nativeLiveUnhealthySinceMs <= 0L) {
            nativeLiveUnhealthySinceMs = now;
            return;
        }
        long threshold = nativeLiveStarted ? NATIVE_LIVE_STALL_RECOVERY_MS : NATIVE_LIVE_STARTUP_STALL_RECOVERY_MS;
        if (now - nativeLiveUnhealthySinceMs >= threshold) {
            recoverNativeLivePlayback(state == Player.STATE_IDLE ? "idle" : (state == Player.STATE_BUFFERING ? "buffering" : "stalled"));
        }
    }

    // "Playing" with a clock that does not move. Shield, E-AC3 passthrough, after pause/play: the
    // AudioTrack position froze ("Spurious audio timestamp ... 8462647" for 20 s), the picture is
    // synced to that clock so it froze too, and only the 20 s web recovery remounted it. Data was
    // buffered the whole time. A seek to the same spot flushes the audio output and restarts it.
    private long nativeStuckClockPosMs = -1L;
    private int nativeOutputEncoding = C.ENCODING_INVALID;
    private boolean nativeWaitingForClockAdvance;
    private long nativeStuckClockSinceMs = 0L;
    private long nativeStuckClockFixedAtMs = 0L;
    private int nativeStuckClockAttempts = 0;
    private Runnable nativeAudioResetRunnable = null;
    // A parser crash stops the loader at once, but ExoPlayer stays silent until the buffer drains and
    // then can sit "playing" 10s before it times out. Knowing why the clock stopped saves that wait.
    private volatile long nativeBadDataToken = -1L;
    private long nativeHandoffAtMs = 0L;

    // Force Media3's MediaCodecAudioRenderer / DefaultAudioSink to release and recreate a wedged
    // HDMI AudioTrack (Shield E-AC3/Dolby "Spurious audio timestamp (system clock mismatch)" after
    // pause/play) WITHOUT discarding the in-RAM 4K video buffer or tearing down the HTTP stream.
    private void resetNativeAudioTrack() {
        if (nativePlayer == null) return;
        if (nativeAudioResetRunnable != null) {
            nativeSeekHandler.removeCallbacks(nativeAudioResetRunnable);
            nativeAudioResetRunnable = null;
        }
        final long token = nativePlaybackToken;
        try {
            androidx.media3.common.TrackSelectionParameters cur = nativePlayer.getTrackSelectionParameters();
            nativePlayer.setTrackSelectionParameters(
                    cur.buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, true).build());
            nativeAudioResetRunnable = () -> {
                nativeAudioResetRunnable = null;
                if (nativePlayer == null || token != nativePlaybackToken) return;
                try {
                    androidx.media3.common.TrackSelectionParameters p = nativePlayer.getTrackSelectionParameters();
                    nativePlayer.setTrackSelectionParameters(
                            p.buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, false).build());
                } catch (Exception ignored) {}
            };
            nativeSeekHandler.postDelayed(nativeAudioResetRunnable, 60L);
        } catch (Exception ignored) {}
    }

    private void checkNativeStuckClock() {
        if (nativePlayer == null || !nativeVideoStarted || !nativePlayer.isPlaying()) {
            nativeStuckClockSinceMs = 0L;
            nativeStuckClockAttempts = 0;
            return;
        }
        long pos = nativePlayer.getCurrentPosition();
        long now = SystemClock.elapsedRealtime();
        // Treat sub-100ms clock jitter (e.g. 15ms AudioTrack spurious timestamp drift on Shield) as
        // still stuck instead of resetting the stuck timer and stalling for 30s.
        if (nativeStuckClockPosMs < 0L || Math.abs(pos - nativeStuckClockPosMs) >= 100L) {
            if (nativeStuckClockPosMs >= 0L) nativeWaitingForClockAdvance = false;
            nativeStuckClockPosMs = pos;
            nativeStuckClockSinceMs = now;
            nativeStuckClockAttempts = 0;
            return;
        }
        if (nativeStuckClockSinceMs <= 0L) { nativeStuckClockSinceMs = now; return; }
        long stuckMs = now - nativeStuckClockSinceMs;
        if (stuckMs >= 2000L && nativeBadDataToken == nativePlaybackToken && !nativePlayer.isLoading()) {
            nativeBadDataToken = -1L;
            nativeStuckClockSinceMs = now;
            nativeStuckClockAttempts = 0;
            long resumeAt = nativeResumePositionMs();
            reportNativePlaybackIssue("drop", "unreadable data stopped the picture at " + (resumeAt / 1000L) + "s", 0L);
            reportNativeStreamDrop(resumeAt, true, null);
            return;
        }
        long aheadMs = nativePlayer.getBufferedPosition() - pos;
        // If our first in-place AudioTrack reset did not unstick the clock within 3s, escalate
        // immediately to a clean remount/reopen instead of waiting 30s for the outer watchdog.
        if (nativeStuckClockAttempts >= 1 && stuckMs >= 3000L && aheadMs >= 1000L) {
            nativeStuckClockAttempts = 0;
            nativeStuckClockFixedAtMs = now;
            nativeStuckClockSinceMs = now;
            Log.w(TAG, "Native clock still stuck " + stuckMs + "ms at " + pos
                    + "ms after audio reset; escalating to fast remount");
            if (nativeServerSeekMode()) remountNativeRemuxAtResume();
            else retryNativeDirectInPlace(nativeResumePositionMs());
            return;
        }
        boolean earlyReset = NativeAudioRescue.earlyPassthroughReset(nativeOutputEncoding,
                nativeWaitingForClockAdvance, stuckMs, aheadMs, now - nativeStuckClockFixedAtMs);
        if (!earlyReset && (stuckMs < 2000L || aheadMs < 1000L || now - nativeStuckClockFixedAtMs < 10000L)) return;
        nativeWaitingForClockAdvance = false;
        reportNativePlaybackIssue("audio", "playback clock stalled " + stuckMs + "ms with "
                + aheadMs + "ms buffered, resetting " + nativeAudioOutputText, 0L);
        nativeStuckClockFixedAtMs = now;
        nativeStuckClockSinceMs = now;
        nativeStuckClockAttempts++;
        Log.w(TAG, "Native clock stuck " + stuckMs + "ms at " + pos + "ms with " + aheadMs
                + "ms buffered; resetting audio output and flushing in place");
        resetNativeAudioTrack();
        if (!nativeServerSeekMode()) {
            nativePlayer.seekTo(pos);
        }
    }

    private void updateNativeVideoWatchdog() {
        if (!"video".equals(nativeMode) || nativePlayer == null) return;
        boolean heldAutoPlay = nativeHoldWillAutoPlay();
        if (!nativePlayer.getPlayWhenReady() && !heldAutoPlay) {
            nativeVideoUnhealthySinceMs = 0L;
            return;
        }
        int state = nativePlayer.getPlaybackState();
        boolean wantsPlayback = (nativePlayer.getPlayWhenReady() || (heldAutoPlay && !nativePercentResumePending))
                && nativePlayer.getPlaybackSuppressionReason() == Player.PLAYBACK_SUPPRESSION_REASON_NONE;
        boolean readyButNotPlaying = state == Player.STATE_READY && wantsPlayback && !nativePlayer.isPlaying();
        if (state == Player.STATE_READY && !readyButNotPlaying) {
            if (nativeVideoStarted) rememberNativeVideoPosition();
            nativeVideoUnhealthySinceMs = 0L;
            nativeVideoMemoryTrimmedDuringBuffer = false;
            checkNativeStuckClock();
            return;
        }
        nativeStuckClockSinceMs = 0L;
        if (nativeVideoStarted) {
            boolean waitingForData = state == Player.STATE_BUFFERING
                    || readyButNotPlaying;
            boolean unhealthy = state == Player.STATE_IDLE || waitingForData;
            if (!unhealthy) {
                nativeVideoUnhealthySinceMs = 0L;
                nativeVideoMemoryTrimmedDuringBuffer = false;
                return;
            }
            long now = SystemClock.elapsedRealtime();
            if (nativeResumeGraceUntilMs > 0L && now < nativeResumeGraceUntilMs) return;
            if (nativeVideoUnhealthySinceMs <= 0L) {
                nativeVideoUnhealthySinceMs = now;
                return;
            }
            long elapsed = now - nativeVideoUnhealthySinceMs;
            if (elapsed >= 8000L && nativeIssuePauseAtMs > 0L && !nativeIssuePauseNoted) {
                nativeIssuePauseNoted = true;
                reportNativePlaybackIssue("buffer", "still waiting for bytes", elapsed / 1000L);
            }
            if (!nativeVideoMemoryTrimmedDuringBuffer && elapsed >= NATIVE_VIDEO_REBUFFER_TRIM_MS) {
                nativeVideoMemoryTrimmedDuringBuffer = true;
                Log.w(TAG, "Native VOD rebuffer still waiting after " + elapsed + "ms; trimming UI caches");
                trimAndroidMemoryCaches(false);
            }
            long recoveryMs = nativeLikelyHeavyVod()
                    ? NATIVE_VIDEO_HEAVY_REBUFFER_RECOVERY_MS
                    : NATIVE_VIDEO_REBUFFER_RECOVERY_MS;
            if (elapsed >= recoveryMs) {
                // B15B-02 (A2-1, A2-5): the web drops a report while a quiet remount is pending. If
                // that remount never plays, one more report per full window is the deadline (the
                // WebView timers are throttled during native playback). Re-armed here only, never
                // in the player-error path. The next window starts fresh: one log line per report.
                if (NativeStallReport.shouldReport(nativeVideoErrorNotified, nativeVideoErrorReportedAtMs, now, recoveryMs)) {
                    nativeVideoErrorNotified = false;
                    Log.w(TAG, "Native VOD rebuffer stalled after " + elapsed + "ms; reported to the web player");
                    notifyNativeVideoError(state == Player.STATE_IDLE ? "native player idle" : "native rebuffer stalled",
                            nativePosSeconds(), nativeDurSeconds());
                }
                nativeVideoUnhealthySinceMs = now;
            }
            return;
        }
        boolean unhealthy = state == Player.STATE_IDLE || state == Player.STATE_BUFFERING || readyButNotPlaying;
        if (!unhealthy) {
            nativeVideoUnhealthySinceMs = 0L;
            return;
        }
        long now = SystemClock.elapsedRealtime();
        if (nativeVideoUnhealthySinceMs <= 0L) {
            nativeVideoUnhealthySinceMs = now;
            return;
        }
        long startupThreshold = nativeLikelyHeavyVod()
                ? NATIVE_VIDEO_HEAVY_STARTUP_STALL_MS
                : NATIVE_VIDEO_STARTUP_STALL_MS;
        if (now - nativeVideoUnhealthySinceMs >= startupThreshold) {
            notifyNativeVideoError(state == Player.STATE_IDLE ? "native player idle" : "native startup stalled",
                    nativePosSeconds(), nativeDurSeconds());
        }
    }

    private void releaseNativePlayer(boolean notifyClosed) {
        releaseNativePlayer(notifyClosed, false);
    }

    private void releaseNativePlayer(boolean notifyClosed, boolean preserveGuideMode) {
        releaseNativePlayer(notifyClosed, preserveGuideMode, false);
    }

    private void releaseNativePlayer(boolean notifyClosed, boolean preserveGuideMode, boolean keepLoading) {
        nativeProgress.removeCallbacksAndMessages(null);
        nativeProgressRunning = false;
        nativeUserSeeking = false;
        nativePendingTouchSeekMs = -1L;
        nativeToastHandler.removeCallbacks(nativeHideToast);
        if (nativeToastView != null) nativeToastView.setVisibility(View.GONE);
        nativeSubtitleHandler.removeCallbacksAndMessages(null);
        nativeSeekHandler.removeCallbacks(nativeServerSeekFlush);
        nativeSeekHandler.removeCallbacks(nativeRemuxInPlaceResumeCheck);
        if (nativeAudioResetRunnable != null) {
            nativeSeekHandler.removeCallbacks(nativeAudioResetRunnable);
            nativeAudioResetRunnable = null;
        }
        nativeStuckClockAttempts = 0;
        nativePendingServerSeekMs = -1L;
        bumpNativeSubtitleLoadToken();
        nativeSeekAccel.reset(); // a new playback must start at the base seek step
        nativeBadDataToken = -1L;
        nativeLiveRecoveryCount = 0;
        if (nativeAboutPoster != null) nativeAboutPoster.setImageDrawable(null);
        if (nativeAboutCast != null) nativeAboutCast.removeAllViews();
        if (!keepLoading) hideNativeLoading();
        hideNativeGuidePipReveal();
        if (nativeSheet != null) {
            nativeSheet.setVisibility(View.GONE);
            nativeSheet.removeAllViews();
        }
        clearNativeEpisodes();
        hideNativeTitleInfo(false);
        nativeUpNextVisible = false;
        hideNativeUpNextCard();
        if (nativeTopShade != null) nativeTopShade.setVisibility(View.GONE);
        if (nativeControlShade != null) nativeControlShade.setVisibility(View.GONE);
        if (nativeMetaBar != null) nativeMetaBar.setVisibility(View.GONE);
        nativeSheetReturnFocus = null;
        if (castSender != null) castSender.cancelUnstarted();
        String mode = nativeMode;
        String posText = nativeSafePosPrecise();
        long dur = nativeDurSeconds();
        long playbackToken = nativePlaybackToken;
        boolean guideMode = nativeGuideMode;
        nativeGuideMode = preserveGuideMode && guideMode;
        ExoPlayer player = nativePlayer;
        nativePlayer = null;
        if (player != null) {
            if (nativePlayerView != null) {
                try {
                    nativePlayerView.setPlayer(null);
                } catch (Throwable e) {
                    Log.w(TAG, "Native player view detach ignored: " + nativeThrowableMessage(e));
                }
            }
            try {
                player.release();
            } catch (Throwable e) {
                Log.w(TAG, "Native player release ignored: " + nativeThrowableMessage(e));
            }
        }
        nativeMode = "";
        nativeKind = "direct";
        nativeQualityLabel = "1080p";
        nativeTranscodeHeight = 0;
        nativeUrl = "";
        nativeHostHeader = "";
        nativeMime = "";
        nativeFallbackUrl = "";
        nativeRemuxLink = "";
        nativeTranscodeLink = "";
        nativeFallbackMime = "";
        nativeFallbackUrls.clear();
        nativeFallbackMimes.clear();
        nativeFallbackHostHeaders.clear();
        nativeHttpDataSourceFactory = null;
        nativeBandwidthMeter = null;
        nativeFallbackIndex = 0;
        nativePlaybackTitle = "Triboon";
        nativePlaybackSubline = "";
        nativePlaybackDelivery = "";
        nativePlaybackBackdropUrl = "";
        nativeFileSubtitle = null;
        nativeFileSubtitleApplied = false;
        nativeFileSubtitlesActive = false;
        nativePlaybackToken = 0L;
        nativeTriedFallback = false;
        nativeLiveUnhealthySinceMs = 0L;
        nativeLiveLastRecoveryMs = 0L;
        nativeLivePlayingSinceMs = 0L;
        nativeLiveStarted = false;
        nativeVideoUnhealthySinceMs = 0L;
        nativeVideoMemoryTrimmedDuringBuffer = false;
        nativeVideoStarted = false;
        nativeLastVideoDisplayMs = 0L;
        nativeLastStatsMs = 0L;
        nativeSeekDpadMode = false;
        nativeBackConsumedChromeDown = false;
        nativeOpenSubtitleMenuAfterRefresh = false;
        nativeKnownDurationMs = 0L;
        nativePendingStartMs = 0L;
        nativePendingStartFraction = 0.0;
        nativePendingStartFromFraction = false;
        nativePercentResumePending = false;
        nativePercentResumeArmedAtMs = 0L;
        nativeLiveIsCatchup = false;
        nativeStartSeekIssuedAtMs = 0L;
        nativeStartOffsetMs = 0L;
        nativeHasNext = false;
        clearNativeSkipSegments();
        nativeHasQualityChoices = false;
        nativeCcOptionsLatch = false;
        nativeAudioOptionsLatch = false;
        nativeAudioChoiceLabels.clear();
        nativeAudioChoiceIndexes.clear();
        nativeAudioChoiceSelected = -1;
        nativePreferredAudioLang = "";
        nativeManualAudioLang = "";
        nativeManualAudioIsDescription = false;
        nativeAudioDescriptionRels.clear();
        nativeSubtitleUrl = "";
        nativeSubtitleHostHeader = "";
        nativeSubtitleLang = "";
        nativeSubtitleLabel = "";
        nativeSubtitleRel = "";
        clearNativeSubtitleChoices();
        nativeSubtitleCues.clear();
        nativeControlIndex = -1;
        nativeLastSubtitleText = "";
        nativeLastSubtitleVisibility = View.GONE;
        if (nativeSubtitleOverlay != null) {
            nativeSubtitleOverlay.setText("");
            nativeSubtitleOverlay.setVisibility(View.GONE);
        }
        nativeSubtitleShift = 0f;
        nativeHasWyzieSubtitle = false;
        if (notifyClosed && "video".equals(mode)) {
            evalJs("window.__tvNativeVideoClosed && __tvNativeVideoClosed("
                    + posText + "," + dur + ",false," + playbackToken + ")", null);
        } else if (notifyClosed) {
            evalJs("window.__tvNativeLiveClosed && __tvNativeLiveClosed()", null);
        }
    }

    private void closeNativePlayback(boolean notifyClosed) {
        boolean waitForLiveClose = notifyClosed && "live".equals(nativeMode);
        clearNativePipAutoEnter();
        releaseNativePlayer(notifyClosed);
        if (nativeAboutPoster != null) nativeAboutPoster.setImageDrawable(null);
        if (nativeAboutCast != null) nativeAboutCast.removeAllViews();
        setPhonePlaybackOrientation(false);
        if (nativePlayerLayer != null) nativePlayerLayer.setVisibility(View.GONE);
        if (waitForLiveClose) {
            web.postDelayed(this::showWebAfterNativePlayback, 80);
            return;
        }
        showWebAfterNativePlayback();
    }

    /**
     * The web bridge uses this path when it is about to reveal a browser-owned surface (details,
     * Multiview, and similar screens). ExoPlayer.release() can wait several seconds for a provider
     * read to unwind on slower devices. Keeping the opaque native layer visible during that wait
     * made a successful transition look like a black screen.
     *
     * Stop the load, detach the visible native surface, and let WebView draw one frame first. The
     * same UI-thread player cleanup still follows immediately; only its placement behind the
     * surface handoff changes. The identity check prevents the delayed task from releasing a newer
     * player if another native playback starts during the handoff.
     */
    private void closeNativePlaybackForWebSurface() {
        clearNativePipAutoEnter();
        ExoPlayer closingPlayer = nativePlayer;
        if (closingPlayer == null) {
            hideNativeLoading();
            setPhonePlaybackOrientation(false);
            if (nativePlayerLayer != null) nativePlayerLayer.setVisibility(View.GONE);
            showWebAfterNativePlayback();
            return;
        }
        try {
            closingPlayer.stop();
        } catch (Throwable e) {
            Log.w(TAG, "Native player stop before WebView handoff ignored: " + nativeThrowableMessage(e));
        }
        setPhonePlaybackOrientation(false);
        if (nativePlayerLayer != null) nativePlayerLayer.setVisibility(View.GONE);
        showWebAfterNativePlayback();
        if (web != null) {
            web.postDelayed(() -> {
                if (nativePlayer == closingPlayer) releaseNativePlayer(false);
            }, 90);
            // Safety net on the main looper in case WebView dies during the 90ms handoff.
            new Handler(Looper.getMainLooper()).postDelayed(() -> {
                if (nativePlayer == closingPlayer) releaseNativePlayer(false);
            }, 250);
        } else if (nativePlayer == closingPlayer) {
            releaseNativePlayer(false);
        }
    }

    private void showWebAfterNativePlayback() {
        if (web == null) return;
        web.setVisibility(View.VISIBLE);
        if (connectionScreenVisible()) { // the page behind the video could not be opened again
            connectionScreen.bringToFront();
            connectionScreen.keepFocus();
            return;
        }
        web.requestFocus();
        web.postDelayed(() -> {
            if (web == null) return;
            web.evaluateJavascript("window.__tvNativePlaybackSurfaceReady && window.__tvNativePlaybackSurfaceReady()", null);
        }, 40);
    }

    /* ============ Google Cast (sender) ============ */
    // Delegates to CastSender: full GMS CAF implementation in debug/release/playRelease, and a
    // zero-dependency no-op stub in amazonRelease (keeping Fire TV APKs free of GMS/datatransport).
    private CastSender ensureCastSender() {
        if (BuildConfig.AMAZON_DISTRIBUTION) { return null; }
        if (castSender == null) {
            castSender = new CastSender(this, new CastSenderHost() {
                @Override public void onCastStateChanged() { updateNativeCastButton(); }
                @Override public void onCastPayload(String payload) {
                    if (web == null) return;
                    final String p = payload == null ? "{\"connected\":false}" : payload;
                    runOnUiThread(() -> { if (web != null) web.evaluateJavascript("window.__tvCast && window.__tvCast(" + p + ")", null); });
                }
                @Override public void onCastError(String msg) { pushCastError(msg); }
                @Override public String onCastWanted() { return castRequestJson(); }
                @Override public double onCastStarting(String device) { return holdFilmForCast(device); }
                @Override public void onCastMediaLoaded() { closeNativePlayback(false); }
                @Override public void onCastGaveUp() { resumeFilmAfterCast(); }
            });
        }
        return castSender;
    }
    private void removeCastListeners() {
        CastSender cs = castSender;
        if (cs != null) cs.removeListeners();
    }
    private void startCastDiscovery() {
        CastSender cs = ensureCastSender();
        if (cs != null) cs.startDiscovery();
    }
    private void stopCastDiscovery() {
        CastSender cs = castSender;
        if (cs != null) cs.stopDiscovery();
    }
    private boolean castActive() {
        CastSender cs = castSender;
        return cs != null && cs.isActive();
    }
    // Cast whatever the native player is currently showing (VOD only). Captures the live position so
    // the receiver resumes where the phone left off.
    private void castCurrentNativeVideo() {
        CastSender cs = ensureCastSender();
        if (cs == null || !cs.isAvailable()) { pushCastError("Casting is not available on this device"); return; }
        if (castRequestJson() == null) { pushCastError("No stream to cast"); return; }
        cs.handleRequest(null); // it asks again once a TV is picked; the film may be another one by then
    }
    private String castRequestJson() {
        if (nativePlayer == null || !"video".equals(nativeMode)) return null;
        String url = "";
        try {
            androidx.media3.common.MediaItem mi = nativePlayer.getCurrentMediaItem();
            if (mi != null && mi.localConfiguration != null && mi.localConfiguration.uri != null) url = mi.localConfiguration.uri.toString();
        } catch (Throwable ignored) {}
        // A Chromecast cannot play most film files (HEVC, MKV with Dolby, 5.1 AAC). Send the server's
        // converted streams instead, best one first; CastSender starts them at the right minute.
        androidx.media3.common.Format picture = nativePlayer.getVideoFormat();
        boolean safe = picture != null && !"transcode".equals(nativeKind)
                && CastPlan.pictureIsSafe(picture.sampleMimeType, picture.codecs, picture.height)
                && CastPlan.lightEnough(nativePlaybackSizeBytes, nativeDurSeconds());
        java.util.List<String> streams = CastPlan.streams(nativeRemuxLink, nativeTranscodeLink, url, safe, castAudioTrack());
        if (streams.isEmpty()) return null;
        String title = (nativePlaybackTitle != null && !nativePlaybackTitle.trim().isEmpty()) ? nativePlaybackTitle : "Triboon";
        org.json.JSONObject j = new org.json.JSONObject();
        try {
            j.put("streams", new org.json.JSONArray(streams));
            j.put("title", title);
            j.put("poster", nativePlaybackBackdropUrl == null ? "" : nativePlaybackBackdropUrl);
            j.put("position", nativePosSeconds());
            j.put("duration", nativeDurSeconds());
            j.put("contentType", "video/mp4");
        } catch (Throwable ignored) {}
        return j.toString();
    }
    // The sound track playing now, counted the server's way; -1 lets the server choose.
    private int castAudioTrack() {
        int inUrl = CastPlan.audioInUrl(nativeUrl);
        if (inUrl >= 0) return inUrl;
        try {
            java.util.List<NativeAudioRows.Entry> entries = nativeAudioRowEntries();
            if (entries != null) for (NativeAudioRows.Entry e : entries) if (e.selected) return e.row.index;
        } catch (Throwable ignored) {}
        return -1;
    }
    private boolean castHeldFilm;
    private double holdFilmForCast(String device) {
        castHeldFilm = false;
        if (nativePlayer == null || !"video".equals(nativeMode)) return -1;
        Toast.makeText(this, device == null || device.isEmpty() ? "Starting on your TV…" : "Starting on " + device + "…", Toast.LENGTH_LONG).show();
        double at = nativePosSeconds();
        if (nativeWantsPause() || nativeHoldWillAutoPlay()) {
            castHeldFilm = true;
            nativeUserPause("the film moves to the TV");
        }
        return at;
    }
    private void resumeFilmAfterCast() {
        boolean play = castHeldFilm;
        castHeldFilm = false;
        if (play && nativePlayer != null && "video".equals(nativeMode) && nativePlayerOpen() && !nativeWantsPause()) resumeNativeVideoInPlace();
        updateNativeCastButton();
    }
    private void handleCastRequest(String json) {
        CastSender cs = ensureCastSender();
        if (cs == null) { pushCastError("Casting is not available on this device"); return; }
        cs.handleRequest(json == null ? "{}" : json);
    }
    private void detachCastMediaListeners() {
        CastSender cs = castSender;
        if (cs != null) cs.detachMediaListeners();
    }
    private void handleCastControl(String action) {
        CastSender cs = castSender;
        if (cs != null) cs.handleControl(action);
    }
    private void handleCastStop() {
        CastSender cs = castSender;
        if (cs != null) cs.handleStop();
    }
    private void pushCastError(String msg) {
        if (web == null) return;
        final String m = msg == null ? "" : msg;
        // The page is hidden behind the film, so its own message would not be seen.
        if (nativePlayerOpen()) runOnUiThread(() -> Toast.makeText(this, "Cast: " + m, Toast.LENGTH_LONG).show());
        runOnUiThread(() -> { if (web != null) web.evaluateJavascript("window.__tvCastError && __tvCastError(" + org.json.JSONObject.quote(m) + ")", null); });
    }

    // ---------- first-run / connection-error screen ----------
    private void buildSetupScreen() {
        setupScroll = new ScrollView(this);
        setupScroll.setFillViewport(true);
        setupScroll.setBackgroundColor(0xFF0B0812);

        setup = new LinearLayout(this);
        setup.setOrientation(LinearLayout.VERTICAL);
        setup.setGravity(android.view.Gravity.CENTER);
        setup.setBackgroundColor(0xFF0B0812);
        int pad = (int) (24 * getResources().getDisplayMetrics().density);
        int contentWidth = Math.max(dp(260), Math.min(getResources().getDisplayMetrics().widthPixels - (pad * 2), dp(520)));
        setup.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText(R.string.setup_title);
        title.setTextColor(Color.WHITE);
        title.setTextSize(26);
        title.setPadding(0, 0, 0, pad / 2);
        setup.addView(title, new LinearLayout.LayoutParams(contentWidth, ViewGroup.LayoutParams.WRAP_CONTENT));

        setupMsg = new TextView(this);
        setupMsg.setTextColor(0xFFFB8B3C); // --coral
        setupMsg.setTextSize(15);
        setupMsg.setPadding(0, 0, 0, pad / 2);
        setup.addView(setupMsg, new LinearLayout.LayoutParams(contentWidth, ViewGroup.LayoutParams.WRAP_CONTENT));

        addr = new EditText(this);
        addr.setHint(R.string.setup_hint);
        addr.setTextColor(Color.WHITE);
        addr.setHintTextColor(0x66FFFFFF);
        addr.setSingleLine(true);
        setup.addView(addr, new LinearLayout.LayoutParams(contentWidth, ViewGroup.LayoutParams.WRAP_CONTENT));

        Button go = new Button(this);
        go.setText(R.string.setup_connect);
        go.setOnClickListener(v -> connect());
        addr.setOnEditorActionListener((v, id, ev) -> { connect(); return true; });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = pad / 2;
        setup.addView(go, lp);

        TextView help = new TextView(this);
        help.setText(R.string.setup_help);
        help.setTextColor(0x99FFFFFF);
        help.setTextSize(13);
        help.setPadding(0, pad / 2, 0, 0);
        setup.addView(help, new LinearLayout.LayoutParams(contentWidth, ViewGroup.LayoutParams.WRAP_CONTENT));

        setupScroll.addView(setup, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        setSetupVisible(false);
        root.addView(setupScroll, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Delayed non-blocking feedback shown only if initial server load takes >2.2s (0 ms overhead on healthy servers).
        connectingOverlay = new LinearLayout(this);
        connectingOverlay.setOrientation(LinearLayout.VERTICAL);
        connectingOverlay.setGravity(android.view.Gravity.CENTER);
        connectingOverlay.setBackgroundColor(0xFF0B0812);
        connectingOverlay.setPadding(pad, pad, pad, pad);

        ProgressBar spinner = new ProgressBar(this);
        spinner.setIndeterminate(true);
        connectingOverlay.addView(spinner, new LinearLayout.LayoutParams(dp(40), dp(40)));

        TextView connectingLabel = new TextView(this);
        connectingLabel.setText(R.string.setup_connecting);
        connectingLabel.setTextColor(Color.WHITE);
        connectingLabel.setTextSize(17);
        LinearLayout.LayoutParams lblLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lblLp.topMargin = dp(16);
        connectingOverlay.addView(connectingLabel, lblLp);

        connectingCancelBtn = new Button(this);
        connectingCancelBtn.setText(R.string.setup_change_server);
        connectingCancelBtn.setOnClickListener(v -> cancelPendingConnect());
        LinearLayout.LayoutParams cancelLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cancelLp.topMargin = dp(20);
        connectingOverlay.addView(connectingCancelBtn, cancelLp);

        connectingOverlay.setVisibility(View.GONE);
        root.addView(connectingOverlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        connectionScreen = new ConnectionScreen(this, isTvDevice(), new ConnectionScreen.Host() {
            @Override public void retryConnection() { probeServer(true); }
            @Override public void changeServerFromConnection() {
                if (web != null) {
                    try { web.stopLoading(); } catch (Throwable ignored) {}
                    web.setVisibility(View.GONE);
                }
                showSetup(null);
                formOpenedFromConnection = true;
            }
            @Override public void openNetworkSettings() { MainActivity.this.openNetworkSettings(); }
        });
        root.addView(connectionScreen, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    // ---------- connection screen (the saved server cannot be opened) ----------
    private boolean connectionScreenVisible() {
        return connectionScreen != null && connectionScreen.isShowing();
    }

    /**
     * The page can fail to reload behind a running video. The video keeps the remote and Back; the
     * screen is there when it ends.
     */
    private boolean connectionScreenInFront() {
        return connectionScreenVisible() && !nativePlayerOpen();
    }

    private void hideConnectionScreen() {
        connectionProbeSeq++;
        openingFromConnection = false;
        if (web != null) web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        if (!connectionScreenVisible()) return;
        connectionScreen.hide();
        if (web != null && !nativePlayerOpen()) {
            web.setVisibility(View.VISIBLE);
            if (isTvDevice()) web.requestFocus();
        }
    }

    private void onServerPageFailed(int httpStatus) {
        mainFrameFailed = true;
        // Change server or Cancel already moved the user to the form; a late error must not cover it.
        if (setup != null && setup.getVisibility() == View.VISIBLE) return;
        resetWebPageState();
        if (connectingFromForm) {
            connectingFromForm = false;
            showSetup("Couldn't reach the server — check the address and that Triboon is running.");
            return;
        }
        // A first load can fail long after the screen took over. It has nothing new to say.
        if (connectionScreenVisible() && !openingFromConnection) return;
        showConnectionScreen(httpStatus);
    }

    private void showConnectionScreen(int httpStatus) {
        connectionProbeSeq++;
        openingFromConnection = false;
        clearConnectingServer();
        // Screen readers must not find WebView's own error page behind this screen.
        if (web != null) web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        boolean inFront = !nativePlayerOpen();
        connectionScreen.show(ConnectionState.classify(hasNetworkLink(), httpStatus), inFront);
        if (inFront) connectionScreen.bringToFront(); // the Live TV guide raises the page above it
    }

    /** A connected network of any kind. Not "internet works": the server may be in the same house. */
    private boolean hasNetworkLink() {
        try {
            android.net.ConnectivityManager cm =
                    (android.net.ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null || cm.getActiveNetwork() != null) return true;
            for (android.net.Network n : cm.getAllNetworks()) {
                android.net.NetworkCapabilities caps = cm.getNetworkCapabilities(n);
                if (caps != null && (caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)
                        || caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET))) return true;
            }
            return false;
        } catch (Throwable ignored) {
            return true;
        }
    }

    /**
     * Asks the server for a sign of life away from the WebView, whose own connect timeout can take
     * minutes on a silent address. The page loads only once something other than a proxy answers.
     */
    private void probeServer(boolean fromScreen) {
        String server = normalizeServerUrl(prefs().getString(KEY_SERVER, ""));
        if (server.isEmpty()) return;
        final int seq = ++connectionProbeSeq;
        if (fromScreen) connectionScreen.showTrying();
        Thread probe = new Thread(() -> {
            int status = ConnectionState.NO_ANSWER;
            java.net.HttpURLConnection c = null;
            try {
                c = (java.net.HttpURLConnection) new java.net.URL(server + "/api/server").openConnection();
                c.setConnectTimeout(6000);
                c.setReadTimeout(8000);
                c.setUseCaches(false);
                status = c.getResponseCode();
            } catch (Throwable ignored) {
            } finally {
                if (c != null) try { c.disconnect(); } catch (Throwable ignored) {}
            }
            final int answer = status;
            new Handler(Looper.getMainLooper()).post(() -> onProbeResult(seq, answer, fromScreen, server));
        }, "TriboonServerProbe");
        probe.setDaemon(true);
        probe.start();
    }

    private void onProbeResult(int seq, int status, boolean fromScreen, String server) {
        if (seq != connectionProbeSeq || isFinishing() || web == null) return;
        boolean away = status <= 0 || ConnectionState.serverIsAway(status);
        if (away) {
            // The first load may still be waiting on a silent address. It keeps running: if it does
            // finish, onPageFinished takes this screen down again.
            if (fromScreen || (connectingServer && !pageReady)) showConnectionScreen(Math.max(0, status));
            return;
        }
        if (!fromScreen) return; // the first load is on its way
        if (!nativePlayerOpen()) web.setVisibility(View.VISIBLE);
        openingFromConnection = true;
        web.loadUrl(server);
        // A page that neither finishes nor fails goes back to counting down.
        final int loadSeq = connectionProbeSeq;
        root.postDelayed(() -> {
            if (loadSeq == connectionProbeSeq && connectionScreenVisible() && !pageReady) {
                showConnectionScreen(ConnectionState.NO_ANSWER);
            }
        }, 25000);
    }

    private void openNetworkSettings() {
        for (String action : new String[] {android.provider.Settings.ACTION_WIFI_SETTINGS,
                android.provider.Settings.ACTION_SETTINGS}) {
            try {
                startActivity(new Intent(action));
                return;
            } catch (Throwable ignored) {}
        }
        probeServer(true);
    }

    private void revealConnectingOverlay() {
        if (!connectingServer || pageReady || connectingOverlay == null) return;
        if (setup != null && setup.getVisibility() == View.VISIBLE) return;
        if (connectionScreenVisible()) return;
        connectingOverlay.setVisibility(View.VISIBLE);
        if (isTvDevice() && connectingCancelBtn != null) connectingCancelBtn.requestFocus();
        if (!connectingFromForm) probeServer(false);
    }

    private void beginConnectingServer() {
        connectingServer = true;
        if (root != null) {
            root.removeCallbacks(showConnectingOverlay);
            root.postDelayed(showConnectingOverlay, CONNECTING_OVERLAY_DELAY_MS);
        }
    }

    private void clearConnectingServer() {
        connectingServer = false;
        if (root != null) root.removeCallbacks(showConnectingOverlay);
        if (connectingOverlay != null) connectingOverlay.setVisibility(View.GONE);
    }

    private void cancelPendingConnect() {
        clearConnectingServer();
        pageReady = false;
        if (web != null) {
            try { web.stopLoading(); } catch (Throwable ignored) {}
            web.setVisibility(View.GONE);
        }
        showSetup(getString(R.string.setup_cancelled));
    }

    private void setSetupVisible(boolean visible) {
        int vis = visible ? View.VISIBLE : View.GONE;
        if (setupScroll != null) setupScroll.setVisibility(vis);
        if (setup != null) setup.setVisibility(vis);
        if (root != null) root.requestApplyInsets();
    }

    private void showSetup(String message) {
        pendingInsecureServer = null;
        clearConnectingServer();
        connectionProbeSeq++;
        formOpenedFromConnection = false;
        openingFromConnection = false;
        if (connectionScreen != null) connectionScreen.hide();
        setupMsg.setText(message == null ? "" : message);
        String saved = prefs().getString(KEY_SERVER, "");
        if (!saved.isEmpty()) addr.setText(saved);
        setSetupVisible(true);
        if (isTvDevice()) {
            addr.requestFocus();
        } else {
            root.requestFocus();
        }
    }

    private void connect() {
        String url = normalizeServerUrl(addr.getText().toString());
        if (url.isEmpty()) return;
        String serverError = serverUrlValidationError(url);
        if (!serverError.isEmpty()) {
            // The only overridable failure is remote plain-HTTP: this is a self-hosted product, so if
            // the user insists we let them through — but only after one explicit second tap on the same
            // address, since cleartext over the public internet exposes their login and stream token.
            if (isRemoteCleartextServer(url)) {
                if (!url.equals(pendingInsecureServer)) {
                    pendingInsecureServer = url;
                    setupMsg.setText(R.string.insecure_remote_confirmation);
                    addr.requestFocus();
                    return;
                }
                // Confirmed — remember consent for this exact URL so cold starts don't re-prompt.
                prefs().edit().putString(KEY_ALLOW_INSECURE, url).apply();
            } else {
                pendingInsecureServer = null;
                setupMsg.setText(serverError);
                addr.requestFocus();
                return;
            }
        } else {
            // A secure/local address supersedes any prior insecure consent.
            prefs().edit().remove(KEY_ALLOW_INSECURE).apply();
        }
        pendingInsecureServer = null;
        prefs().edit().putString(KEY_SERVER, url).apply();
        if (!isTvDevice()) {
            hidePhoneKeyboard(addr);
            addr.clearFocus();
            root.requestFocus();
        }
        setSetupVisible(false);
        if (!ensureWebViewReady()) {
            showSetup(webViewUnavailableMessage());
            return;
        }
        web.setVisibility(View.VISIBLE);
        if (isTvDevice()) web.requestFocus();
        connectingFromForm = true;
        web.loadUrl(url);
        beginConnectingServer();
        if (!isTvDevice()) clearPhoneInitialWebInputFocus();
    }

    // ---------- keys: BACK + media transport ----------
    @Override
    @SuppressLint("GestureBackNavigation")
    public boolean dispatchKeyEvent(KeyEvent e) {
        int code = e.getKeyCode();

        // Setup screen keeps stock behavior (IME owns BACK, D-pad walks the fields).
        if (setup.getVisibility() == View.VISIBLE) {
            if (code == KeyEvent.KEYCODE_BACK && e.getAction() == KeyEvent.ACTION_UP
                    && !prefs().getString(KEY_SERVER, "").isEmpty() && pageReady) {
                setSetupVisible(false);
                web.requestFocus();
                return true;
            }
            return super.dispatchKeyEvent(e);
        }

        // The connection screen has ordinary native buttons; the page under it must not see keys.
        if (connectionScreenInFront()) {
            if (code == KeyEvent.KEYCODE_BACK) {
                if (e.getAction() == KeyEvent.ACTION_UP) handleSystemBack();
                return true;
            }
            return super.dispatchKeyEvent(e);
        }

        if (nativePlayerOpen()) {
            if (nativeGuideMode) {
                if (code == KeyEvent.KEYCODE_BACK) {
                    return handleNativeBackKey(e);
                }
                if (e.getAction() == KeyEvent.ACTION_DOWN && nativePlayer != null) {
                    boolean repeat = e.getRepeatCount() > 0;
                    switch (code) {
                        case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
                            if (!repeat) nativeTogglePlayPause();
                            return true;
                        case KeyEvent.KEYCODE_MEDIA_PLAY:
                            if (!repeat) { nativeResumeCause = "the remote sent play"; resumeNativeVideoInPlace(); }
                            return true;
                        case KeyEvent.KEYCODE_MEDIA_PAUSE:
                            if (!repeat) nativeUserPause("the remote sent pause");
                            return true;
                        case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
                            nativeSeekBy(30000);
                            return true;
                        case KeyEvent.KEYCODE_MEDIA_REWIND:
                            nativeSeekBy(-30000);
                            return true;
                        case KeyEvent.KEYCODE_MEDIA_STOP:
                            if (!repeat) closeNativePlayback(true); return true;
                    }
                }
                String guideDomKey = domKeyFor(code);
                boolean guideDpad = code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN
                        || code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT
                        || code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER;
                if (guideDomKey != null && (!pageInputFocused || guideDpad)) {
                    if (e.getAction() == KeyEvent.ACTION_DOWN) jsKey("keydown", guideDomKey, e.getRepeatCount() > 0);
                    else if (e.getAction() == KeyEvent.ACTION_UP) jsKey("keyup", guideDomKey, false);
                    return true;
                }
                return super.dispatchKeyEvent(e);
            }
            if (code == KeyEvent.KEYCODE_BACK) {
                return handleNativeBackKey(e);
            }
            if (handleNativeSurfaceKey(e)) return true;
            if (e.getAction() == KeyEvent.ACTION_DOWN && nativePlayer != null) {
                boolean repeat = e.getRepeatCount() > 0;
                switch (code) {
                    case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
                        if (!repeat) nativeTogglePlayPause();
                        return true;
                    case KeyEvent.KEYCODE_MEDIA_PLAY:
                        if (!repeat) { nativeResumeCause = "the remote sent play"; resumeNativeVideoInPlace(); }
                        return true;
                    case KeyEvent.KEYCODE_MEDIA_PAUSE:
                        if (!repeat) nativeUserPause("the remote sent pause");
                        return true;
                    case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
                        nativeSeekBy(30000);
                        return true;
                    case KeyEvent.KEYCODE_MEDIA_REWIND:
                        nativeSeekBy(-30000);
                        return true;
                    case KeyEvent.KEYCODE_MEDIA_STOP:
                        if (!repeat) closeNativePlayback(true); return true;
                }
            }
            return super.dispatchKeyEvent(e);
        }

        if (code == KeyEvent.KEYCODE_BACK) {
            if (e.getAction() == KeyEvent.ACTION_UP) handleSystemBack();
            return true; // never let the WebView do raw history.back()
        }

        if (connectingOverlay != null && connectingOverlay.getVisibility() == View.VISIBLE) {
            return super.dispatchKeyEvent(e);
        }

        // The shell OWNS the D-pad: every arrow/OK press becomes a synthetic DOM key event
        // (keydown with the repeat flag + keyup, which the web app's long-press OK needs).
        // Letting the WebView see them would ALSO run its built-in spatial navigation —
        // two focus systems fighting is exactly the "D-pad is a mess" failure mode.
        // Exception: while the page has a text field/dropdown focused, native handling
        // (caret movement, IME, select pickers) must win — the JS bridge tells us.
        String domKey = domKeyFor(code);
        boolean dpadArrow = code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN
                || code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT;
        if (domKey != null && (!pageInputFocused || dpadArrow) && setup.getVisibility() != View.VISIBLE) {
            if (e.getAction() == KeyEvent.ACTION_DOWN) jsKey("keydown", domKey, e.getRepeatCount() > 0);
            else if (e.getAction() == KeyEvent.ACTION_UP) jsKey("keyup", domKey, false);
            return true;
        }

        if (e.getAction() == KeyEvent.ACTION_DOWN) {
            boolean repeat = e.getRepeatCount() > 0;
            switch (code) {
                case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
                    if (!repeat) jsMusicTransport("toggle"); return true;
                case KeyEvent.KEYCODE_MEDIA_PLAY:
                    if (!repeat) jsMusicTransport("play"); return true;
                case KeyEvent.KEYCODE_MEDIA_PAUSE:
                    if (!repeat) jsMusicTransport("pause"); return true;
                case KeyEvent.KEYCODE_MEDIA_NEXT:
                    if (!repeat) jsMusicTransport("next"); return true;
                case KeyEvent.KEYCODE_MEDIA_PREVIOUS:
                    if (!repeat) jsMusicTransport("prev"); return true;
                case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
                    jsKey("keydown", "ArrowRight", false); return true; // player view: +30s
                case KeyEvent.KEYCODE_MEDIA_REWIND:
                    jsKey("keydown", "ArrowLeft", false); return true;  // player view: -10s
                case KeyEvent.KEYCODE_MEDIA_STOP:
                    if (!repeat) jsMusicTransport("stop"); return true;
                case KeyEvent.KEYCODE_SEARCH:
                    if (!repeat && setup.getVisibility() != View.VISIBLE) {
                        evalJs("(() => { const b = document.querySelector('#rail .railBtn[data-nav=\"search\"]'); if (b) b.click(); })()", null);
                    }
                    return true;
            }
        }
        return super.dispatchKeyEvent(e);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (nativePlayerOpen() && handleNativeSurfaceKey(event)) return true;
        return super.onKeyDown(keyCode, event);
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (nativePlayerOpen() && handleNativeSurfaceKey(event)) return true;
        return super.onKeyUp(keyCode, event);
    }

    @Override
    @SuppressWarnings("deprecation")
    @SuppressLint("GestureBackNavigation")
    public void onBackPressed() {
        handleSystemBack();
    }

    private static String domKeyFor(int code) {
        switch (code) {
            case KeyEvent.KEYCODE_DPAD_UP: return "ArrowUp";
            case KeyEvent.KEYCODE_DPAD_DOWN: return "ArrowDown";
            case KeyEvent.KEYCODE_DPAD_LEFT: return "ArrowLeft";
            case KeyEvent.KEYCODE_DPAD_RIGHT: return "ArrowRight";
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_NUMPAD_ENTER:
            case KeyEvent.KEYCODE_BUTTON_A: return "Enter";
            default: return null;
        }
    }

    private void jsKey(String type, String key, boolean repeat) {
        if (!pageTvReady && !"keyup".equals(type)) {
            queuePendingTvKey(key, repeat);
            return;
        }
        evalJs(
                "document.dispatchEvent(new KeyboardEvent('" + type + "',{key:'" + key
                        + "',repeat:" + repeat + ",bubbles:true,cancelable:true}))",
                null);
    }

    private void queuePendingTvKey(String key, boolean repeat) {
        if (key == null || repeat) return;
        if (pendingTvKeys.size() >= 8) pendingTvKeys.remove(0);
        pendingTvKeys.add(key);
    }

    private void flushPendingTvKeys() {
        if (web == null || pendingTvKeys.isEmpty()) return;
        java.util.ArrayList<String> copy = new java.util.ArrayList<>(pendingTvKeys);
        pendingTvKeys.clear();
        for (String key : copy) {
            web.evaluateJavascript(
                    "document.dispatchEvent(new KeyboardEvent('keydown',{key:'" + key
                            + "',repeat:false,bubbles:true,cancelable:true}));"
                            + "document.dispatchEvent(new KeyboardEvent('keyup',{key:'" + key
                            + "',repeat:false,bubbles:true,cancelable:true}))",
                    null);
        }
    }

    private void jsMusicTransport(String action) {
        if (web == null) return;
        web.evaluateJavascript("window.__tvMusicTransport && window.__tvMusicTransport('"
                + action + "')", null);
    }

    // ---- MusicService bridge: hardware/lock-screen controls ----
    // Native VOD wins while it is open; otherwise the command falls back to WebView audio.
    static boolean hasActiveInstance() { return active != null; }

    static void dispatchMediaTransport(String action) {
        MainActivity a = active;
        if (a != null) a.runOnUiThread(() -> {
            if (a.handleNativeMediaTransport(action)) return;
            a.jsMusicTransport(action);
        });
    }

    private boolean handleNativeMediaTransport(String action) {
        if (!nativePlayerOpen() || nativePlayer == null || !"video".equals(nativeMode)) return false;
        switch (action) {
            case "toggle":
                nativeTogglePlayPause();
                return true;
            case "play":
                nativeResumeCause = "a media key sent play";
                resumeNativeVideoInPlace();
                return true;
            case "pause":
                nativeUserPause("a media key sent pause");
                return true;
            case "fast_forward":
                nativeSeekBy(30000L);
                return true;
            case "rewind":
                nativeSeekBy(-30000L);
                return true;
            case "next":
                if (nativeHasNext) playNativeNextEpisode();
                return true;
            case "prev":
                nativeSeekToDisplayPosition(0L);
                return true;
            case "stop":
                closeNativePlayback(true);
                return true;
            default:
                return false;
        }
    }

    static void dispatchMediaSeek(long positionMs) {
        MainActivity a = active;
        if (a != null) a.runOnUiThread(() -> {
            if (a.nativePlayerOpen() && a.nativePlayer != null && "video".equals(a.nativeMode)) {
                a.nativeSeekToDisplayPosition(Math.max(0L, positionMs));
                return;
            }
            if (a.web != null) a.web.evaluateJavascript(
                "window.__tvMusicSeek && window.__tvMusicSeek(" + (positionMs / 1000) + ")", null);
        });
    }
    private void updateMusicService(org.json.JSONObject j, boolean playing) {
        try {
            ensureNotificationPermission();
            Intent i = new Intent(this, MusicService.class).setAction(MusicService.ACTION_UPDATE)
                .putExtra("playing", playing)
                .putExtra("title", j.optString("title", "Music"))
                .putExtra("artist", j.optString("artist", ""))
                .putExtra("album", j.optString("album", ""))
                .putExtra("artwork", j.optString("artwork", ""))
                .putExtra("duration", j.optLong("duration", 0))
                .putExtra("position", j.optLong("position", 0))
                .putExtra("speed", (float) j.optDouble("speed", 1.0));
            if (!musicServiceUp && playing) {
                // First start happens while the user is in the app (they pressed play), so a
                // foreground-service start is permitted. Subsequent updates use startService — the
                // service is already running, avoiding the Android-12+ background-FGS-start block.
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(i);
                else startService(i);
                musicServiceUp = true;
            } else if (musicServiceUp) {
                startService(i);
            }
        } catch (Throwable t) { Log.w(TAG, "music service update failed", t); }
    }
    private void stopMusicService() {
        if (!musicServiceUp) return;
        musicServiceUp = false;
        try { startService(new Intent(this, MusicService.class).setAction(MusicService.ACTION_STOP)); }
        catch (Throwable ignored) {}
    }
    private void ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return;
        try {
            if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{ android.Manifest.permission.POST_NOTIFICATIONS }, REQ_NOTIF);
            }
        } catch (Throwable ignored) {}
    }

    private void exitFullscreenVideo(boolean notifyCallback) {
        View view = fullscreenVideo;
        WebChromeClient.CustomViewCallback cb = fullscreenVideoCallback;
        fullscreenVideo = null;
        fullscreenVideoCallback = null;
        if (view != null && root != null) {
            try { root.removeView(view); } catch (Exception ignored) {}
        }
        if (notifyCallback && cb != null) {
            try { cb.onCustomViewHidden(); } catch (Exception ignored) {}
        }
        if (web != null) {
            web.setVisibility(View.VISIBLE);
            web.requestFocus();
        }
        // Exit fullscreen video → restore phone orientation + bring the bars back.
        setPhonePlaybackOrientation(false);
    }

    // BACK walks up through the web app (player → detail → home). The page's __tvBack()
    // answers 'exit' only at the home root; then BACK-twice within 2s leaves the app.
    private void handleSystemBack() {
        long now = SystemClock.uptimeMillis();
        if (now - lastSystemBackAt < 160) return;
        lastSystemBackAt = now;

        if (setup != null && setup.getVisibility() == View.VISIBLE) {
            if (!prefs().getString(KEY_SERVER, "").isEmpty() && pageReady) {
                setSetupVisible(false);
                web.requestFocus();
            } else if (formOpenedFromConnection) {
                formOpenedFromConnection = false;
                setSetupVisible(false);
                showConnectionScreen(ConnectionState.NO_ANSWER);
                probeServer(true);
            } else finish();
            return;
        }

        if (connectionScreenInFront()) {
            finish();
            return;
        }

        if (fullscreenVideo != null) {
            exitFullscreenVideo(true);
            return;
        }

        if (nativePlayerOpen()) {
            if (nativeGuideMode) closeNativeGuideMode();
            else if (nativeUpNextVisible) dismissNativeUpNext(true);
            else if (nativeSheetOpen()) hideNativeSheet();
            else if (nativeRecentBarOpen) closeNativeRecentBar();
            else if (nativeSkipVisible) dismissNativeSkipSegment();
            else if (nativeAboutOpen) hideNativeTitleInfo();
            else if (nativeEpisodeStripOpen) closeNativeEpisodeStrip();
            else if (!dismissNativeChromeForBack()) closeNativePlayback(true);
            // Android 13 and later can send the same press twice, and closing takes longer than the guard above.
            // The late copy went to the page: it left the chosen Live TV category for the first one.
            lastSystemBackAt = SystemClock.uptimeMillis();
            return;
        }

        if (voiceListening && !voiceActivityInFlight) {
            cancelVoiceFlow(true);
            return;
        }

        handleBack();
    }

    private void handleBack() {
        if (!pageReady) {
            if (connectingServer) { cancelPendingConnect(); return; }
            finish();
            return;
        }
        web.evaluateJavascript("window.__tvBack ? window.__tvBack() : 'exit'", result -> {
            if (result != null && result.contains("exit")) {
                long now = System.currentTimeMillis();
                if (now - lastBackAtRoot < 2000) finish();
                else {
                    lastBackAtRoot = now;
                    Toast.makeText(this, R.string.press_back_again, Toast.LENGTH_SHORT).show();
                }
            }
        });
    }

    // ---------- voice search ----------
    // The WebView has no speech backend. On TV the RecognizerIntent ACTIVITY typically
    // resolves to the launcher's GLOBAL search (Katniss) — it opens, but never returns a
    // transcript to us, which is exactly the "voice didn't work" symptom. The reliable path
    // is the in-app SpeechRecognizer SERVICE; it needs RECORD_AUDIO granted at runtime.
    private void destroySpeechLater(final android.speech.SpeechRecognizer old) {
        if (old == null) return;
        voiceHandler.post(() -> {
            try { old.cancel(); } catch (Throwable ignored) {}
            try { old.destroy(); } catch (Throwable ignored) {}
        });
    }

    private void clearPendingVoiceTimers() {
        if (voiceWatchdog != null) {
            voiceHandler.removeCallbacks(voiceWatchdog);
            voiceWatchdog = null;
        }
        if (voiceStartRunnable != null) {
            voiceHandler.removeCallbacks(voiceStartRunnable);
            voiceStartRunnable = null;
        }
    }

    private void armVoiceWatchdog(final int gen, long timeoutMs) {
        if (voiceWatchdog != null) voiceHandler.removeCallbacks(voiceWatchdog);
        voiceWatchdog = () -> {
            if (gen != voiceSessionGen || !voiceListening || voiceActivityInFlight) return;
            String partial = voiceLastPartial != null ? voiceLastPartial.trim() : "";
            cancelVoiceFlow(false);
            voiceResult(partial);
        };
        voiceHandler.postDelayed(voiceWatchdog, timeoutMs);
    }

    private void cancelVoiceFlow(boolean notifyWeb) {
        voiceSessionGen++;
        // Remove ONLY our watchdog/start timers — NEVER removeCallbacksAndMessages(null),
        // because that drops pending destroySpeechLater(old) cleanups and leaks SpeechRecognizer
        // service bindings after a few consecutive voice searches on Android TV.
        clearPendingVoiceTimers();
        voiceListening = false;
        voicePending = false;
        voiceActivityInFlight = false;
        voiceLastPartial = "";
        restoreNativePlaybackAfterVoice();
        if (speech != null) {
            android.speech.SpeechRecognizer old = speech;
            speech = null;
            lastVoiceEndedAt = SystemClock.uptimeMillis();
            try { old.cancel(); } catch (Throwable ignored) {}
            try { old.destroy(); } catch (Throwable ignored) {}
        }
        if (notifyWeb) voiceResult("");
    }

    private void startVoiceFlow() {
        boolean hadActive = speech != null || voiceListening;
        if (hadActive) cancelVoiceFlow(false);
        voiceListening = true;
        voiceLastPartial = "";
        final int gen = ++voiceSessionGen;
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
                   != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            voicePending = true; // so the grant callback resumes the voice session
            requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            return; // resumes in onRequestPermissionsResult
        }
        if (android.speech.SpeechRecognizer.isRecognitionAvailable(this)) {
            long sinceEnd = lastVoiceEndedAt > 0 ? Math.max(0L, SystemClock.uptimeMillis() - lastVoiceEndedAt) : 1000L;
            long settleMs = hadActive ? 180L : Math.max(0L, 320L - sinceEnd);
            if (settleMs > 0L) {
                // Brief settle window so the previous SpeechRecognizer service finishes unbinding
                // before a back-to-back voice search starts (prevents ERROR_RECOGNIZER_BUSY).
                armVoiceWatchdog(gen, 15000L);
                voiceStartRunnable = () -> {
                    voiceStartRunnable = null;
                    if (gen == voiceSessionGen && voiceListening) listenInApp(gen, 0);
                };
                voiceHandler.postDelayed(voiceStartRunnable, settleMs);
            } else {
                listenInApp(gen, 0);
            }
            return;
        }
        // Last resort: some boxes ship a recognizer activity that DOES return results.
        try {
            duckNativePlaybackForVoice();
            voiceActivityInFlight = true;
            android.content.Intent i = new android.content.Intent(android.speech.RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            i.putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                    android.speech.RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            startActivityForResult(i, REQ_VOICE);
        } catch (Exception ex) {
            voiceActivityInFlight = false;
            restoreNativePlaybackAfterVoice();
            voiceListening = false;
            Toast.makeText(this, "Voice input isn't available on this device", Toast.LENGTH_SHORT).show();
            voiceResult("");
        }
    }

    private void listenInApp(final int gen, final int busyAttempt) {
        final boolean retriedBusy = busyAttempt >= 2;
        if (gen != voiceSessionGen || !voiceListening) return;
        if (speech != null) {
            android.speech.SpeechRecognizer old = speech;
            speech = null;
            lastVoiceEndedAt = SystemClock.uptimeMillis();
            try { old.cancel(); } catch (Throwable ignored) {}
            try { old.destroy(); } catch (Throwable ignored) {}
        }
        duckNativePlaybackForVoice();
        armVoiceWatchdog(gen, 15000L);
        try {
            speech = android.speech.SpeechRecognizer.createSpeechRecognizer(this);
            android.content.Intent i = new android.content.Intent(android.speech.RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            i.putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                    android.speech.RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            i.putExtra(android.speech.RecognizerIntent.EXTRA_CALLING_PACKAGE, getPackageName());
            i.putExtra(android.speech.RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
            speech.setRecognitionListener(new android.speech.RecognitionListener() {
                private void finish(String text) {
                    if (gen != voiceSessionGen) return;
                    voiceSessionGen++;
                    clearPendingVoiceTimers();
                    voiceListening = false;
                    voiceLastPartial = "";
                    lastVoiceEndedAt = SystemClock.uptimeMillis();
                    restoreNativePlaybackAfterVoice();
                    android.speech.SpeechRecognizer old = speech;
                    speech = null;
                    destroySpeechLater(old);
                    voiceResult(text);
                }
                @Override public void onResults(Bundle b) {
                    if (gen != voiceSessionGen) return;
                    java.util.ArrayList<String> r = b != null
                            ? b.getStringArrayList(android.speech.SpeechRecognizer.RESULTS_RECOGNITION) : null;
                    String text = (r != null && !r.isEmpty() && r.get(0) != null) ? r.get(0).trim() : "";
                    if (text.isEmpty() && voiceLastPartial != null) text = voiceLastPartial.trim();
                    finish(text);
                }
                @Override public void onError(int code) {
                    if (gen != voiceSessionGen) return;
                    if (code == android.speech.SpeechRecognizer.ERROR_RECOGNIZER_BUSY && !retriedBusy) {
                        android.speech.SpeechRecognizer old = speech;
                        speech = null;
                        lastVoiceEndedAt = SystemClock.uptimeMillis();
                        destroySpeechLater(old);
                        long retryDelayMs = busyAttempt == 0 ? 240L : 480L;
                        voiceStartRunnable = () -> {
                            voiceStartRunnable = null;
                            if (gen == voiceSessionGen && voiceListening) listenInApp(gen, busyAttempt + 1);
                        };
                        voiceHandler.postDelayed(voiceStartRunnable, retryDelayMs);
                        return;
                    }
                    String partial = voiceLastPartial != null ? voiceLastPartial.trim() : "";
                    if ((code == android.speech.SpeechRecognizer.ERROR_NO_MATCH
                            || code == android.speech.SpeechRecognizer.ERROR_SPEECH_TIMEOUT)
                            && !partial.isEmpty()) {
                        finish(partial);
                        return;
                    }
                    Log.w(TAG, "voice search error code=" + code);
                    if (code != android.speech.SpeechRecognizer.ERROR_NO_MATCH
                            && code != android.speech.SpeechRecognizer.ERROR_SPEECH_TIMEOUT
                            && code != android.speech.SpeechRecognizer.ERROR_CLIENT) {
                        Toast.makeText(MainActivity.this, "Voice search failed — try again", Toast.LENGTH_SHORT).show();
                    }
                    finish("");
                }
                @Override public void onReadyForSpeech(Bundle b) {}
                @Override public void onBeginningOfSpeech() {
                    if (gen == voiceSessionGen && voiceListening) armVoiceWatchdog(gen, 15000L);
                }
                @Override public void onRmsChanged(float rms) {}
                @Override public void onBufferReceived(byte[] buf) {}
                @Override public void onEndOfSpeech() {
                    if (gen == voiceSessionGen && voiceListening) armVoiceWatchdog(gen, 7000L);
                }
                @Override public void onPartialResults(Bundle b) {
                    if (gen != voiceSessionGen || b == null) return;
                    java.util.ArrayList<String> r = b.getStringArrayList(android.speech.SpeechRecognizer.RESULTS_RECOGNITION);
                    if (r != null && !r.isEmpty() && r.get(0) != null && !r.get(0).trim().isEmpty()) {
                        voiceLastPartial = r.get(0).trim();
                    }
                }
                @Override public void onEvent(int type, Bundle b) {}
            });
            speech.startListening(i);
        } catch (Throwable t) {
            Log.w(TAG, "listenInApp failed", t);
            cancelVoiceFlow(false);
            Toast.makeText(this, "Voice input isn't available on this device", Toast.LENGTH_SHORT).show();
            voiceResult("");
        }
    }

    // Empty text = cancelled/failed: the page just stops the mic pulse animation.
    private void voiceResult(String text) {
        if (web == null) return;
        web.evaluateJavascript("window.__tvVoice && __tvVoice(" + org.json.JSONObject.quote(text) + ")", null);
    }

    private void duckNativePlaybackForVoice() {
        if (nativePlayer == null || nativeVoiceDucked) return;
        try {
            nativePlayer.setVolume(0.25f);
            nativeVoiceDucked = true;
        } catch (Exception ignored) {
        }
    }

    private void restoreNativePlaybackAfterVoice() {
        if (nativePlayer == null || !nativeVoiceDucked) {
            nativeVoiceDucked = false;
            return;
        }
        try {
            nativePlayer.setVolume(1f);
        } catch (Exception ignored) {
        }
        nativeVoiceDucked = false;
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] grants) {
        super.onRequestPermissionsResult(req, perms, grants);
        if (req != REQ_MIC) return;
        boolean fromVoiceTap = voicePending; voicePending = false;
        boolean granted = grants.length > 0 && grants[0] == android.content.pm.PackageManager.PERMISSION_GRANTED;
        // Only a mic-button tap continues into a live voice session — the first-launch ask
        // must never start listening (or nag) on its own.
        if (!fromVoiceTap) return;
        if (granted) startVoiceFlow();
        else {
            voiceListening = false;
            Toast.makeText(this, "Microphone permission is needed for voice search", Toast.LENGTH_SHORT).show();
            voiceResult("");
        }
    }

    @Override
    protected void onActivityResult(int req, int res, android.content.Intent data) {
        super.onActivityResult(req, res, data);
        if (req != REQ_VOICE) return;
        String text = "";
        if (res == RESULT_OK && data != null) {
            java.util.ArrayList<String> r = data.getStringArrayListExtra(android.speech.RecognizerIntent.EXTRA_RESULTS);
            if (r != null && !r.isEmpty() && r.get(0) != null) text = r.get(0);
        }
        voiceActivityInFlight = false;
        voiceListening = false;
        restoreNativePlaybackAfterVoice();
        final String finalText = text;
        // Post after onResume() unpauses WebView timers so doSearch() timers run reliably.
        voiceHandler.post(() -> voiceResult(finalText));
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (connectionScreen != null) connectionScreen.pause();
        // Android's own "allow the microphone?" question pauses this screen too. Cancelling there made
        // the first mic press do nothing after the person tapped Allow.
        if (!voicePending) {
            if (voiceListening && !voiceActivityInFlight) cancelVoiceFlow(true);
        }
        stopCastDiscovery(); // foreground-only scan; a live cast SESSION is intentionally left running
        boolean inPip = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode();
        // The app switcher pauses this screen while the film is still on show, and Android shrinks the
        // film only after another app was picked. Stopping here switched that off. onStop() stops the
        // film if the small window never came (screen off, for example).
        if (nativePipAutoEnterOn) inPip = true;
        if (nativePlayer != null && !inPip) {
            // Remember the moment a call or home-press stopped the show, so Play
            // after a long gap starts a fresh stream instead of the dead one.
            if (nativeWantsPause() || nativeHoldWillAutoPlay()) nativeUserPause("the app left the screen");
            else {
                nativePauseCause = "the app left the screen";
                nativePlayer.pause();
            }
        }
        if (web != null) {
            // Update the hidden WebView with ExoPlayer's exact position, then issue keepalive watch
            // checkpoints for the main player and Multiview before WebView timers are suspended.
            String checkpoint = "";
            if (nativePlayer != null && "video".equals(nativeMode) && !nativePercentResumePending) {
                rememberNativeVideoPosition();
                checkpoint = "window.__tvNativeVideoProgress&&__tvNativeVideoProgress("
                        + nativePosSecondsPrecise() + "," + nativeDurSeconds() + "," + nativePlaybackToken + ");";
            }
            checkpoint += "window.__tvPlaybackBackgrounded&&window.__tvPlaybackBackgrounded();"
                    + "document.querySelectorAll('video').forEach(v=>v.pause())";
            // Keep the WebView + its timers alive while music is playing (or during PiP) so audio
            // continues in the background; only <video> was paused above. Otherwise suspend as usual.
            // A film on a Chromecast keeps them too: the page saves how far the TV has come.
            if (castActive()) inPip = true;
            if (!inPip && !musicPlaying) {
                final int pauseEpoch = ++webPauseEpoch;
                Runnable suspendWeb = new Runnable() {
                    private boolean done;
                    @Override public void run() {
                        if (done || pauseEpoch != webPauseEpoch || web == null) return;
                        done = true;
                        web.onPause();
                        web.pauseTimers();
                    }
                };
                // Suspend after the checkpoint script has at least started its keepalive fetches.
                // The short fallback prevents a wedged renderer callback from keeping WebView awake.
                web.evaluateJavascript(checkpoint, ignored -> suspendWeb.run());
                web.postDelayed(suspendWeb, 250L);
            } else {
                web.evaluateJavascript(checkpoint, null);
            }
        }
    }

    // The same order as in onPause(): save first, then sleep.
    private void suspendWebAfter(String checkpoint) {
        final int pauseEpoch = ++webPauseEpoch;
        final Runnable sleep = new Runnable() {
            private boolean done;
            @Override public void run() {
                if (done || pauseEpoch != webPauseEpoch || web == null) return;
                done = true;
                web.onPause();
                web.pauseTimers();
            }
        };
        web.evaluateJavascript(checkpoint, ignored -> sleep.run());
        web.postDelayed(sleep, 250L);
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW) {
            trimAndroidMemoryCaches(level >= android.content.ComponentCallbacks2.TRIM_MEMORY_MODERATE);
        }
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        enterNativePictureInPictureIfUseful();
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        if (isInPictureInPictureMode) {
            if (nativeSheetOpen()) hideNativeSheet();
            if (nativeAboutOpen) hideNativeTitleInfo(false);
            if (nativeEpisodeStripOpen) closeNativeEpisodeStrip();
            hideNativeUpNextCard();
            hideNativeChromeNow();
        } else if (offScreen) {
            // The X on the small window. Android 16 stops this screen first and only then says the small
            // window is gone, so onStop() still believed in it and the sound went on with no picture.
            stopPlaybackOffScreen();
        } else {
            // Back to full screen: the next trip out must shrink again, and no player event comes to say so.
            syncNativePipAutoEnter();
            if (nativePlayerOpen()) showNativeChrome(false);
        }
    }

    // A film or channel that is running (or only waiting for bytes) belongs in the small window.
    private boolean nativePipUseful() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || isTvDevice()) return false;
        if (!nativePlayerOpen() || nativePlayer == null || nativeGuideMode) return false;
        if (!("live".equals(nativeMode) ? nativeLiveStarted : nativeVideoStarted)) return false;
        return nativeWantsPause() || nativeHoldWillAutoPlay();
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.O)
    private PictureInPictureParams.Builder nativePipParams() {
        PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder()
                .setAspectRatio(new Rational(16, 9));
        Rect sourceRect = new Rect();
        if (nativePlayerView != null && nativePlayerView.getGlobalVisibleRect(sourceRect)) {
            builder.setSourceRectHint(sourceRect);
        }
        return builder;
    }

    // Android 12+ shrinks the player by itself, but only when this was switched on BEFORE the person
    // leaves. Switching it on inside onUserLeaveHint was too late, and Android then also refused our
    // own request ("Skip client enterPictureInPictureMode request while pausing, auto-enter-pip is
    // enabled"), so going Home or opening a text stopped the film instead of shrinking it.
    private void syncNativePipAutoEnter() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || isTvDevice()) return;
        boolean want = nativePipUseful();
        if (want == nativePipAutoEnterOn) return;
        if (!want) { clearNativePipAutoEnter(); return; }
        try {
            setPictureInPictureParams(nativePipParams().setAutoEnterEnabled(true).build());
            nativePipAutoEnterOn = true;
        } catch (Exception e) {
            Log.w(TAG, "Small window could not be switched on: " + nativeThrowableMessage(e));
        }
    }

    private boolean enterNativePictureInPictureIfUseful() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            syncNativePipAutoEnter();
            return nativePipAutoEnterOn;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || !nativePipUseful()) return false;
        try {
            return enterPictureInPictureMode(nativePipParams().build());
        } catch (Exception ignored) {
            return false;
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        // If the user dismissed the PiP window (X or swipe away), Android jumps straight to onStop()
        // without onPause(). Pause ExoPlayer, flush final progress, and stop background timers so
        // audio doesn't keep playing invisibly and the 1s progress loop doesn't drain battery.
        offScreen = true;
        boolean inPip = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode();
        if (!inPip) stopPlaybackOffScreen();
    }

    @Override
    protected void onStart() {
        super.onStart();
        offScreen = false;
    }

    private boolean offScreen;

    private void stopPlaybackOffScreen() {
        nativeProgress.removeCallbacksAndMessages(null);
        nativeProgressRunning = false;
        String checkpoint = "";
        if (nativePlayer != null) {
            if ("video".equals(nativeMode) && !nativePercentResumePending) {
                rememberNativeVideoPosition();
                checkpoint = "window.__tvNativeVideoProgress && __tvNativeVideoProgress("
                        + nativeSafePosPrecise() + "," + nativeDurSeconds() + "," + nativePlaybackToken + ");"
                        + "window.__tvPlaybackBackgrounded && window.__tvPlaybackBackgrounded();";
            }
            if (nativeWantsPause() || nativeHoldWillAutoPlay()) {
                try { nativeUserPause("playback dismissed"); } catch (Throwable ignored) {}
            }
        }
        if (web == null) return;
        // The small window's X comes without a fresh onPause(), so this is the last save: let it start first.
        if (!musicServiceUp && !castActive()) suspendWebAfter(checkpoint);
        else if (!checkpoint.isEmpty()) evalJs(checkpoint, null);
    }

    private void clearNativePipAutoEnter() {
        nativePipAutoEnterOn = false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || isTvDevice()) return;
        try {
            setPictureInPictureParams(new PictureInPictureParams.Builder().setAutoEnterEnabled(false).build());
        } catch (Throwable ignored) {}
    }

    private void trimAndroidMemoryCaches(boolean aggressive) {
        personalIptvHostSafetyCache.clear();
        if (nativeStillCache != null) nativeStillCache.evictAll();
        if (nativeLoadingBackdrop != null) nativeLoadingBackdrop.setImageDrawable(null);
        if (web != null) {
            web.evaluateJavascript("window.__tvTrimMemory && window.__tvTrimMemory()", null);
            if (aggressive) {
                web.clearCache(false);
                web.freeMemory();
            }
        }
        if (aggressive) System.gc();
    }

    @Override
    protected void onDestroy() {
        focusRecoveryEpoch++; // neutralize any pending postDelayed focus-recovery so it can't touch a dead Activity
        clearConnectingServer();
        connectionProbeSeq++;
        if (connectionScreen != null) connectionScreen.hide();
        AudioManager audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        if (audioManager != null) audioManager.unregisterAudioDeviceCallback(nativeAudioOutputCallback);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && backInvokedCallback != null) {
            try { getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backInvokedCallback); } catch (Exception ignored) {}
            backInvokedCallback = null;
        }
        clearNativePipAutoEnter();
        releaseNativePlayer(false);
        if (nativeStillPool != null) {
            try { nativeStillPool.shutdownNow(); } catch (Throwable ignored) {}
            nativeStillPool = null;
        }
        if (nativeStillCache != null) nativeStillCache.evictAll();
        setPhonePlaybackOrientation(false);
        // Detach Cast listeners so the framework doesn't hold this Activity (do NOT end the session —
        // the user expects the TV to keep playing after leaving the app).
        stopCastDiscovery();
        detachCastMediaListeners();
        removeCastListeners();
        disposeWebView(web, false);
        cancelVoiceFlow(false);
        stopMusicService(); // tear down the media notification + foreground service with the app
        if (active == this) active = null;
        super.onDestroy();
    }
}
