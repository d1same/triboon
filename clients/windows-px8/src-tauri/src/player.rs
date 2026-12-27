//! Native Windows playback.
//!
//! libmpv is created and touched by exactly one actor thread.  Tauri commands validate their
//! caller and payload, then send typed messages to that actor.  The persistent `player` window is
//! reused for source changes and episode handoffs; `main` is revealed only for an explicit close.

use crate::{
    parse_http_url, require_catalog_origin, require_player_or_catalog, AppState, HttpUrl,
    CONNECT_WINDOW_LABEL, PLAYER_WINDOW_LABEL,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[path = "cast.rs"]
mod cast;
use tauri::{Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const MAX_TEXT: usize = 512;
const MAX_URL: usize = 8192;
const MAX_CHOICES: usize = 250;
const MAX_PLAYBACK_SECONDS: f64 = 14.0 * 24.0 * 60.0 * 60.0;
const VOD_STARTUP_TIMEOUT: Duration = Duration::from_secs(28);
const VOD_REBUFFER_TIMEOUT: Duration = Duration::from_secs(32);
const LIVE_STARTUP_TIMEOUT: Duration = Duration::from_secs(9);
const LIVE_REBUFFER_TIMEOUT: Duration = Duration::from_secs(14);
// Live must start on first frames. The VOD clamp (8–300s) made mpv prefetch a
// movie-sized buffer before showing a channel. Keep Live back-buffer tiny too so
// watching a live channel never retains mpv's 50 MiB default rewind history.
const LIVE_READAHEAD_SECS: i64 = 5;
const LIVE_CACHE_MAX_BYTES: i64 = 16 * 1024 * 1024;
const LIVE_CACHE_BACK_BYTES: i64 = 4 * 1024 * 1024;

pub(crate) fn native_chrome_version() -> u32 {
    if cfg!(all(feature = "player", target_os = "windows")) {
        4
    } else {
        0
    }
}

pub(crate) fn native_playback_caps() -> Value {
    json!({
        "available": native_chrome_version() > 0,
        "player": "libmpv",
        "videoOutput": "gpu-next",
        "gpuApi": "d3d11",
        "hwdecRequested": "auto-safe",
        "hwdecMeasured": true,
        "softwareFallback": true,
        "hdr": "display-capability-dependent",
        "audioPassthrough": false,
        "nativeLive": true,
        "subtitles": true,
        "fileSubtitles": true,
        "episodeHandoff": true,
        "progressIntervalMs": 1000,
        "statsIntervalMs": 2000
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadingPayload {
    #[serde(default = "default_title")]
    title: String,
    #[serde(default)]
    backdrop_url: String,
    #[serde(default)]
    playback_token: u64,
    #[serde(default)]
    hot: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MediaChoice {
    #[serde(default)]
    url: String,
    #[serde(default)]
    mime: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VodPayload {
    #[serde(default = "default_title")]
    title: String,
    #[serde(default)]
    episode_label: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    delivery: String,
    url: String,
    #[serde(default)]
    backdrop_url: String,
    #[serde(default)]
    start: f64,
    #[serde(default)]
    start_offset: f64,
    #[serde(default = "default_kind")]
    kind: String,
    #[serde(default)]
    mime: String,
    #[serde(default)]
    quality_label: String,
    #[serde(default)]
    transcode_height: u32,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    duration: f64,
    #[serde(default)]
    start_fraction: f64,
    #[serde(default)]
    buffer_goal_sec: u32,
    #[serde(default)]
    playback_token: u64,
    #[serde(default)]
    quality_choices: bool,
    #[serde(default)]
    has_next: bool,
    #[serde(default)]
    subtitle_rel: String,
    #[serde(default)]
    subtitle_url: String,
    #[serde(default)]
    subtitle_lang: String,
    #[serde(default)]
    subtitle_label: String,
    #[serde(default)]
    subtitle_shift: f64,
    #[serde(default)]
    subtitle_size: String,
    #[serde(default)]
    subtitle_file: Option<Value>,
    #[serde(default)]
    subtitle_choices: Vec<Value>,
    #[serde(default)]
    episode_choices: Vec<Value>,
    #[serde(default)]
    quiet_seek: bool,
    #[serde(default)]
    percent_resume: bool,
    #[serde(default)]
    preferred_audio_language: String,
    #[serde(default)]
    file_subtitles_active: bool,
    #[serde(default)]
    audio_choices: Vec<Value>,
    #[serde(default)]
    audio_track_rows: Vec<Value>,
    #[serde(default)]
    remux_url: String,
    #[serde(default)]
    transcode_url: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePayload {
    #[serde(default)]
    windows_live_id: u64,
    #[serde(default = "default_live_title")]
    title: String,
    #[serde(default)]
    source: String,
    url: String,
    #[serde(default)]
    mime: String,
    #[serde(default)]
    fallback_url: String,
    #[serde(default)]
    fallback_mime: String,
    #[serde(default)]
    fallbacks: Vec<MediaChoice>,
    #[serde(default)]
    guide: bool,
    #[serde(default)]
    catchup: bool,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ActiveSubtitlePayload {
    #[serde(default)]
    subtitle_rel: String,
    #[serde(default)]
    subtitle_url: String,
    #[serde(default)]
    subtitle_lang: String,
    #[serde(default)]
    subtitle_label: String,
    #[serde(default)]
    subtitle_shift: f64,
    #[serde(default)]
    subtitle_size: String,
    #[serde(default)]
    subtitle_startup: bool,
    #[serde(default)]
    subtitle_file: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuideRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    #[serde(default)]
    vw: f64,
    #[serde(default)]
    vh: f64,
}

impl GuideRect {
    fn default_slot(client_w: f64, client_h: f64) -> Self {
        let pad = 24.0;
        let width = (client_w * 0.27)
            .clamp(260.0, 430.0)
            .min((client_w - pad * 2.0).max(120.0));
        let height = (width * 9.0 / 16.0).min((client_h - pad * 2.0).max(68.0));
        Self {
            x: pad,
            y: pad,
            width,
            height,
            vw: client_w.max(1.0),
            vh: client_h.max(1.0),
        }
    }
}

fn scale_guide_rect(
    payload: &GuideRect,
    origin_x: f64,
    origin_y: f64,
    client_w: f64,
    client_h: f64,
) -> Option<(f64, f64, f64, f64)> {
    if !payload.x.is_finite()
        || !payload.y.is_finite()
        || !payload.width.is_finite()
        || !payload.height.is_finite()
        || payload.width <= 1.0
        || payload.height <= 1.0
        || client_w <= 1.0
        || client_h <= 1.0
    {
        return None;
    }
    let vw = if payload.vw > 1.0 { payload.vw } else { client_w };
    let vh = if payload.vh > 1.0 { payload.vh } else { client_h };
    let scale_x = client_w / vw;
    let scale_y = client_h / vh;
    let width = (payload.width * scale_x)
        .max(120.0)
        .min(client_w.max(120.0));
    let height = (payload.height * scale_y)
        .max(68.0)
        .min(client_h.max(68.0));
    let left = (payload.x * scale_x)
        .max(0.0)
        .min((client_w - width).max(0.0));
    let top = (payload.y * scale_y)
        .max(0.0)
        .min((client_h - height).max(0.0));
    Some((origin_x + left, origin_y + top, width, height))
}

fn default_title() -> String {
    "Triboon".into()
}

fn default_live_title() -> String {
    "Live TV".into()
}

fn default_kind() -> String {
    "direct".into()
}

fn validate_text(value: &str, field: &str, max: usize) -> Result<(), String> {
    if value.len() > max || value.chars().any(|c| c == '\0') {
        return Err(format!("{field} is too long or invalid"));
    }
    Ok(())
}

fn finite_seconds(value: f64, field: &str) -> Result<f64, String> {
    if !value.is_finite() || !(0.0..=MAX_PLAYBACK_SECONDS).contains(&value) {
        return Err(format!("{field} is outside the supported range"));
    }
    Ok(value)
}

/// How long after "ready" (and while playing) the libmpv session checks its picture and sound.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
const PLAYBACK_HEALTH_DELAY: Duration = Duration::from_secs(3);
/// The mpv warning log rotates past this size (one older file is kept).
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
const MPV_LOG_MAX_BYTES: u64 = 512 * 1024;

/// A play that mpv calls healthy can still show no picture or play no sound (the readiness check
/// accepts any clock movement). Given what the file holds and what mpv set up, name what is missing.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn playback_health_issue(
    has_video: bool,
    vo_configured: bool,
    has_audio: bool,
    current_ao: &str,
    aid: &str,
) -> Option<String> {
    let mut missing = Vec::new();
    if has_video && !vo_configured {
        missing.push("no picture: the video output was not configured (vo-configured=no)".to_string());
    }
    let aid = aid.trim();
    if has_audio && (aid.is_empty() || aid == "no") {
        missing.push("no sound: the file has audio but no audio track is selected (aid=no)".to_string());
    } else if has_audio && current_ao.trim().is_empty() {
        missing.push("no sound: no audio output is open (current-ao is empty)".to_string());
    }
    (!missing.is_empty()).then(|| format!("Windows libmpv: {}", missing.join("; ")))
}

/// The sound state a fresh VOD play starts with: unmuted, and audible (a volume at or near 0
/// becomes 100). Any other volume the viewer chose is kept.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn fresh_play_audio_state(current_volume: f64) -> (bool, f64) {
    let volume = if current_volume.is_finite() && current_volume >= 1.0 {
        current_volume.min(130.0)
    } else {
        100.0
    };
    (false, volume)
}

/// Strip what must never reach a log file: URL queries (stream tokens ride `?t=`) and any bare
/// `t=`/`token=` value left outside a URL.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn scrub_log_line(line: &str) -> String {
    let mut out = redact_url_query(line);
    for key in ["t=", "token="] {
        let mut scrubbed = String::with_capacity(out.len());
        let mut rest = out.as_str();
        while let Some(at) = rest.find(key) {
            let boundary = at == 0 || !rest[..at].ends_with(|c: char| c.is_ascii_alphanumeric() || c == '_');
            scrubbed.push_str(&rest[..at + key.len()]);
            rest = &rest[at + key.len()..];
            if boundary {
                let end = rest
                    .find(|c: char| c.is_whitespace() || matches!(c, '&' | '"' | '\'' | ',' | ';'))
                    .unwrap_or(rest.len());
                if end > 0 {
                    scrubbed.push_str("[redacted]");
                }
                rest = &rest[end..];
            }
        }
        scrubbed.push_str(rest);
        out = scrubbed;
    }
    out
}

#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
static MPV_LOG_PATH: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
static MPV_LOG_WRITER: Mutex<Option<(std::io::BufWriter<std::fs::File>, u64)>> = Mutex::new(None);

/// `<app local data>/logs/mpv.log`: mpv warnings and errors plus Triboon's health notes, so a
/// "no sound" report has evidence. Rotates to mpv.log.1 past MPV_LOG_MAX_BYTES. Best effort.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn init_mpv_log(app: &tauri::AppHandle) {
    if let Ok(dir) = app.path().app_local_data_dir() {
        let dir = dir.join("logs");
        if std::fs::create_dir_all(&dir).is_ok() {
            let _ = MPV_LOG_PATH.set(dir.join("mpv.log"));
        }
    }
}

#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn mpv_log_line(line: &str) {
    use std::io::Write;
    let Some(path) = MPV_LOG_PATH.get() else { return };
    let clean = scrub_log_line(line);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let entry = format!("{stamp} {}\n", clean.trim_end());
    let Ok(mut guard) = MPV_LOG_WRITER.lock() else { return };
    let need_rotate = guard
        .as_ref()
        .map(|(_, size)| *size >= MPV_LOG_MAX_BYTES)
        .unwrap_or_else(|| std::fs::metadata(path).map(|m| m.len() >= MPV_LOG_MAX_BYTES).unwrap_or(false));
    if need_rotate {
        if let Some((mut w, _)) = guard.take() {
            let _ = w.flush();
        }
        let old = path.with_extension("log.1");
        let _ = std::fs::remove_file(&old);
        let _ = std::fs::rename(path, &old);
    }
    if guard.is_none() {
        if let Ok(file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let len = file.metadata().map(|m| m.len()).unwrap_or(0);
            *guard = Some((std::io::BufWriter::with_capacity(8192, file), len));
        }
    }
    if let Some((writer, size)) = guard.as_mut() {
        if writer.write_all(entry.as_bytes()).is_ok() {
            let _ = writer.flush();
            *size = size.saturating_add(entry.len() as u64);
        } else {
            *guard = None;
        }
    }
}

#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn write_rotating_log(path: &std::path::Path, line: &str, max_bytes: u64) {
    use std::io::Write;
    if std::fs::metadata(path).map(|m| m.len() >= max_bytes).unwrap_or(false) {
        let old = path.with_extension("log.1");
        let _ = std::fs::remove_file(&old);
        let _ = std::fs::rename(path, &old);
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{stamp} {}", line.trim_end());
    }
}

fn redact_url_query(message: &str) -> String {
    let mut safe = String::with_capacity(message.len());
    let mut rest = message;
    while let Some(start) = [rest.find("http://"), rest.find("https://")]
        .into_iter()
        .flatten()
        .min()
    {
        safe.push_str(&rest[..start]);
        let candidate = &rest[start..];
        let end = candidate
            .char_indices()
            .find_map(|(index, ch)| {
                (index > 0 && (ch.is_whitespace() || matches!(ch, '"' | '\'' | '<' | '>' | '`')))
                    .then_some(index)
            })
            .unwrap_or(candidate.len());
        let url = &candidate[..end];
        if let Some(query) = url.find('?') {
            safe.push_str(&url[..query]);
            safe.push_str("?[redacted]");
        } else {
            safe.push_str(url);
        }
        rest = &candidate[end..];
    }
    safe.push_str(rest);
    safe
}

fn url_path(url: &HttpUrl) -> &str {
    url.path_and_query
        .split_once('?')
        .map(|(path, _)| path)
        .unwrap_or(url.path_and_query.as_str())
}

pub(crate) fn vod_path_allowed(path: &str) -> bool {
    [
        "/api/stream/",
        "/api/remux/",
        "/api/transcode/",
        "/api/hls/",
        "/api/local/",
    ]
    .iter()
    .any(|prefix| path.starts_with(prefix))
}

fn subtitle_path_allowed(path: &str) -> bool {
    ["/api/subtitle/", "/api/releasesub/", "/api/ossubs/", "/api/filesub/"]
        .iter()
        .any(|prefix| path.starts_with(prefix))
}

fn live_server_path_allowed(path: &str) -> bool {
    [
        "/api/iptv/",
        "/api/stream/",
        "/api/remux/",
        "/api/transcode/",
        "/api/hls/",
        "/api/local/",
    ]
    .iter()
    .any(|prefix| path.starts_with(prefix))
}

fn ipv4_bytes_forbidden(octets: [u8; 4]) -> bool {
    let first = octets[0];
    let second = octets[1];
    first == 0
        || first == 10
        || first == 127
        || (first == 100 && (64..=127).contains(&second))
        || (first == 169 && second == 254)
        || (first == 172 && (16..=31).contains(&second))
        || (first == 192 && matches!(second, 0 | 168))
        || (first == 198 && matches!(second, 18 | 19))
        || first >= 224
}

fn external_ip_forbidden(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => ipv4_bytes_forbidden(ip.octets()),
        IpAddr::V6(ip) => {
            let bytes = ip.octets();
            let first = ip.segments()[0];
            if ip.is_unspecified()
                || ip.is_loopback()
                || ip.is_multicast()
                || first & 0xfe00 == 0xfc00
                || first & 0xffc0 == 0xfe80
                || first & 0xffc0 == 0xfec0
                || first == 0x2002
                || (first == 0x2001 && ip.segments()[1] == 0)
            {
                return true;
            }

            let mapped =
                bytes[..10].iter().all(|byte| *byte == 0) && bytes[10] == 0xff && bytes[11] == 0xff;
            let compatible = bytes[..12].iter().all(|byte| *byte == 0);
            let nat64 = bytes[..4] == [0x00, 0x64, 0xff, 0x9b];
            (mapped || compatible || nat64)
                && ipv4_bytes_forbidden([bytes[12], bytes[13], bytes[14], bytes[15]])
        }
    }
}

fn external_host_forbidden(host: &str) -> bool {
    let clean = host.trim_matches(['[', ']']).to_ascii_lowercase();
    clean == "localhost"
        || clean.ends_with(".localhost")
        || clean.ends_with(".local")
        || clean == "metadata.google.internal"
        || clean
            .parse::<IpAddr>()
            .map(external_ip_forbidden)
            .unwrap_or(false)
}

fn artwork_host_forbidden(host: &str) -> bool {
    external_host_forbidden(host)
}

fn validated_same_origin_url(
    raw: &str,
    server: &str,
    allowed_path: fn(&str) -> bool,
    field: &str,
) -> Result<String, String> {
    if raw.is_empty() || raw.len() > MAX_URL {
        return Err(format!("{field} URL is missing or too long"));
    }
    let parsed = parse_http_url(raw).map_err(|_| format!("{field} URL is invalid"))?;
    if parsed.origin() != server || !allowed_path(url_path(&parsed)) {
        return Err(format!(
            "{field} URL is outside the configured Triboon server routes"
        ));
    }
    Ok(parsed.normalized_url())
}

fn validated_optional_artwork(raw: &str, server: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Ok(String::new());
    }
    if raw.len() > MAX_URL {
        return Err("artwork URL is too long".into());
    }
    let parsed = parse_http_url(raw).map_err(|_| "artwork URL is invalid".to_string())?;
    if parsed.origin() != server && artwork_host_forbidden(&parsed.host) {
        return Err("artwork URL targets a protected local address".into());
    }
    Ok(parsed.normalized_url())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ValidatedLiveUrl {
    connect_url: String,
    host_header: String,
}

fn host_header_for(url: &HttpUrl) -> String {
    let default_port =
        (url.scheme == "http" && url.port == 80) || (url.scheme == "https" && url.port == 443);
    if default_port {
        url.host.clone()
    } else {
        format!("{}:{}", url.host, url.port)
    }
}

fn pinned_url(url: &HttpUrl, address: IpAddr) -> String {
    let host = match address {
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => format!("[{ip}]"),
    };
    let default_port =
        (url.scheme == "http" && url.port == 80) || (url.scheme == "https" && url.port == 443);
    let authority = if default_port {
        host
    } else {
        format!("{host}:{}", url.port)
    };
    format!("{}://{}{}", url.scheme, authority, url.path_and_query)
}

fn validated_live_url_with_resolver<F>(
    raw: &str,
    server: &str,
    field: &str,
    resolver: F,
) -> Result<ValidatedLiveUrl, String>
where
    F: FnOnce(&str, u16) -> Result<Vec<IpAddr>, String>,
{
    if raw.is_empty() || raw.len() > MAX_URL {
        return Err(format!("{field} URL is missing or too long"));
    }
    let parsed = parse_http_url(raw).map_err(|_| format!("{field} URL is invalid"))?;
    if parsed.origin() == server {
        if !live_server_path_allowed(url_path(&parsed)) {
            return Err(format!("{field} uses an unsupported Triboon route"));
        }
        return Ok(ValidatedLiveUrl {
            connect_url: parsed.normalized_url(),
            host_header: String::new(),
        });
    }

    if external_host_forbidden(&parsed.host) {
        return Err(format!("{field} targets a protected local address"));
    }
    let clean_host = parsed.host.trim_matches(['[', ']']);
    let literal = clean_host.parse::<IpAddr>().ok();
    if parsed.scheme == "https" && literal.is_none() {
        return Err(format!(
            "{field} HTTPS host cannot preserve certificate identity after DNS pinning"
        ));
    }
    let addresses = match literal {
        Some(address) => vec![address],
        None => resolver(clean_host, parsed.port)
            .map_err(|_| format!("{field} host could not be resolved"))?,
    };
    if addresses.is_empty() {
        return Err(format!("{field} host could not be resolved"));
    }
    if addresses.iter().copied().any(external_ip_forbidden) {
        return Err(format!("{field} targets a protected local address"));
    }
    let host_header = host_header_for(&parsed);
    if host_header.is_empty()
        || !host_header
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']'))
    {
        return Err(format!("{field} host is invalid"));
    }
    Ok(ValidatedLiveUrl {
        connect_url: pinned_url(&parsed, addresses[0]),
        host_header,
    })
}

fn validated_live_url(raw: &str, server: &str, field: &str) -> Result<ValidatedLiveUrl, String> {
    validated_live_url_with_resolver(raw, server, field, |host, port| {
        (host, port)
            .to_socket_addrs()
            .map(|addresses| addresses.map(|address| address.ip()).collect())
            .map_err(|_| "host resolution failed".to_string())
    })
}

// Brief 137 step 4: a subtitle inside the file, named by its place among the file's subtitle tracks
// (ffprobe s:N, equal to mpv's internal sub order on the files checked) plus the facts to verify.
#[derive(Debug, Clone, Default, PartialEq)]
struct FileSubtitle {
    ordinal: i64,
    lang: String,
    codec: String,
}

fn file_subtitle_from(value: Option<&Value>) -> Option<FileSubtitle> {
    let v = value?;
    let ordinal = v.get("ordinal").and_then(Value::as_i64)?;
    if !(0..=200).contains(&ordinal) {
        return None;
    }
    Some(FileSubtitle {
        ordinal,
        lang: v.get("lang").and_then(Value::as_str).unwrap_or("").chars().take(16).collect(),
        codec: v.get("codec").and_then(Value::as_str).unwrap_or("").chars().take(32).collect(),
    })
}

fn sub_codec_key(codec: &str) -> String {
    match codec.trim().to_ascii_lowercase().as_str() {
        "srt" => "subrip".into(),
        "ssa" => "ass".into(),
        "pgs" | "pgssub" => "hdmv_pgs_subtitle".into(),
        "vobsub" | "dvdsub" => "dvd_subtitle".into(),
        other => other.to_string(),
    }
}

// mpv's internal (not side-loaded) subtitle tracks in file order as (id, lang, codec). The asked
// ordinal must match in language and codec, or nothing is picked and the page goes online.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn pick_file_subtitle(tracks: &[(i64, String, String)], file: &FileSubtitle) -> Option<i64> {
    let (id, lang, codec) = tracks.get(usize::try_from(file.ordinal).ok()?)?;
    let want_lang = audio_row_lang_key(&file.lang);
    let have_lang = audio_row_lang_key(lang);
    if !want_lang.is_empty() && !have_lang.is_empty() && want_lang != have_lang {
        return None;
    }
    if sub_codec_key(codec) != sub_codec_key(&file.codec) {
        return None;
    }
    Some(*id)
}

#[derive(Debug, Clone)]
struct SubtitleRequest {
    rel: String,
    url: String,
    lang: String,
    label: String,
    shift: f64,
    size: String,
    startup: bool,
    file: Option<FileSubtitle>,
}

impl SubtitleRequest {
    fn is_off(&self) -> bool {
        self.url.is_empty() && self.file.is_none()
    }
}

#[derive(Debug, Clone)]
struct VodRequest {
    title: String,
    episode_label: String,
    source: String,
    delivery: String,
    url: String,
    backdrop_url: String,
    start: f64,
    start_offset: f64,
    kind: String,
    quality_label: String,
    transcode_height: u32,
    size: u64,
    duration: f64,
    start_fraction: f64,
    buffer_goal_sec: u32,
    token: u64,
    quality_choices: bool,
    has_next: bool,
    subtitle: SubtitleRequest,
    subtitle_choices: Vec<Value>,
    episode_choices: Vec<Value>,
    quiet_seek: bool,
    percent_resume: bool,
    preferred_audio_language: String,
    file_subtitles_active: bool,
    audio_choices: Vec<Value>,
    audio_track_rows: Vec<Value>,
    remux_url: String,
    transcode_url: String,
}

#[derive(Debug, Clone)]
struct PlaybackCandidate {
    url: String,
    host_header: String,
}

#[derive(Debug, Clone)]
struct LiveRequest {
    windows_live_id: u64,
    title: String,
    source: String,
    candidates: Vec<PlaybackCandidate>,
    guide: bool,
    catchup: bool,
}

fn active_transcode_height(kind: &str, height: u32, url: &str) -> u32 {
    if kind != "transcode" {
        return 0;
    }
    // Older web clients sent the requested height only on the playback URL.
    let height = if height == 0 {
        url::Url::parse(url)
            .ok()
            .and_then(|u| u.query_pairs().find(|(key, _)| key == "height")?.1.parse().ok())
            .unwrap_or(0)
    } else {
        height
    };
    // Match the server's transcode ladder and default.
    match height {
        480 | 720 | 1080 => height,
        _ => 1080,
    }
}

fn validate_vod(payload: VodPayload, server: &str) -> Result<VodRequest, String> {
    for (field, value) in [
        ("title", payload.title.as_str()),
        ("episode label", payload.episode_label.as_str()),
        ("source", payload.source.as_str()),
        ("delivery", payload.delivery.as_str()),
        ("quality label", payload.quality_label.as_str()),
        ("subtitle label", payload.subtitle_label.as_str()),
    ] {
        validate_text(value, field, MAX_TEXT)?;
    }
    validate_text(&payload.mime, "media MIME type", 128)?;
    let kind = payload.kind.to_ascii_lowercase();
    if !matches!(kind.as_str(), "direct" | "remux" | "transcode") {
        return Err("unsupported playback path".into());
    }
    if payload.subtitle_choices.len() > MAX_CHOICES || payload.episode_choices.len() > MAX_CHOICES {
        return Err("player choices exceed the supported limit".into());
    }
    let url = validated_same_origin_url(&payload.url, server, vod_path_allowed, "video")?;
    let subtitle_url = if payload.subtitle_url.is_empty() {
        String::new()
    } else {
        validated_same_origin_url(
            &payload.subtitle_url,
            server,
            subtitle_path_allowed,
            "subtitle",
        )?
    };
    if !payload.subtitle_shift.is_finite() || payload.subtitle_shift.abs() > 600.0 {
        return Err("subtitle shift is outside the supported range".into());
    }
    if !payload.start_fraction.is_finite() || !(0.0..=0.96).contains(&payload.start_fraction) {
        return Err("resume percentage is outside the supported range".into());
    }
    Ok(VodRequest {
        title: payload.title,
        episode_label: payload.episode_label,
        source: payload.source,
        delivery: payload.delivery,
        transcode_height: active_transcode_height(&kind, payload.transcode_height, &url),
        url,
        backdrop_url: validated_optional_artwork(&payload.backdrop_url, server)?,
        start: finite_seconds(payload.start, "start position")?,
        start_offset: finite_seconds(payload.start_offset, "stream offset")?,
        kind,
        quality_label: payload.quality_label,
        size: payload.size,
        duration: finite_seconds(payload.duration, "duration")?,
        start_fraction: payload.start_fraction,
        buffer_goal_sec: payload.buffer_goal_sec.min(300),
        token: payload.playback_token,
        quality_choices: payload.quality_choices,
        has_next: payload.has_next,
        subtitle: SubtitleRequest {
            rel: payload.subtitle_rel.chars().take(256).collect(),
            url: subtitle_url,
            lang: payload.subtitle_lang.chars().take(32).collect(),
            label: payload.subtitle_label,
            shift: payload.subtitle_shift,
            size: payload.subtitle_size.chars().take(16).collect(),
            startup: true,
            file: file_subtitle_from(payload.subtitle_file.as_ref()),
        },
        subtitle_choices: payload.subtitle_choices,
        episode_choices: payload
            .episode_choices
            .into_iter()
            .map(|mut ep| {
                if let Some(obj) = ep.as_object_mut() {
                    if let Some(raw_still) = obj.get("still").and_then(Value::as_str).map(str::to_string) {
                        let safe = validated_optional_artwork(&raw_still, server).unwrap_or_default();
                        obj.insert("still".into(), Value::String(safe));
                    }
                }
                ep
            })
            .collect(),
        quiet_seek: payload.quiet_seek,
        percent_resume: payload.percent_resume,
        preferred_audio_language: payload.preferred_audio_language.chars().take(16).collect(),
        file_subtitles_active: payload.file_subtitles_active,
        audio_choices: payload.audio_choices.into_iter().take(MAX_CHOICES).collect(),
        audio_track_rows: payload.audio_track_rows.into_iter().take(64).collect(),
        remux_url: optional_vod_url(&payload.remux_url, server, "remux")?,
        transcode_url: optional_vod_url(&payload.transcode_url, server, "transcode")?,
    })
}

fn optional_vod_url(raw: &str, server: &str, field: &str) -> Result<String, String> {
    if raw.trim().is_empty() {
        return Ok(String::new());
    }
    validated_same_origin_url(raw, server, vod_path_allowed, field)
}

fn validate_live(payload: LivePayload, server: &str) -> Result<LiveRequest, String> {
    validate_text(&payload.title, "title", MAX_TEXT)?;
    validate_text(&payload.source, "source", MAX_TEXT)?;
    if payload.fallbacks.len() > 8 {
        return Err("too many live fallbacks".into());
    }
    let mut raw_candidates = vec![(payload.url, payload.mime, "live stream".to_string())];
    if !payload.fallback_url.is_empty() {
        raw_candidates.push((
            payload.fallback_url,
            payload.fallback_mime,
            "live fallback".to_string(),
        ));
    }
    raw_candidates.extend(
        payload
            .fallbacks
            .into_iter()
            .enumerate()
            .map(|(index, candidate)| {
                (
                    candidate.url,
                    candidate.mime,
                    format!("live fallback {index}"),
                )
            }),
    );
    let mut candidates = Vec::new();
    for (raw, _mime, label) in raw_candidates {
        // A provider-native URL can use syntax the security boundary deliberately rejects (for
        // example URL userinfo). Keep walking so the safe same-origin server-remux fallback can
        // still play instead of failing the whole channel request.
        let Ok(validated) = validated_live_url(&raw, server, &label) else {
            continue;
        };
        if !candidates.iter().any(|known: &PlaybackCandidate| {
            known.url == validated.connect_url && known.host_header == validated.host_header
        }) {
            candidates.push(PlaybackCandidate {
                url: validated.connect_url,
                host_header: validated.host_header,
            });
        }
    }
    if candidates.is_empty() {
        return Err("no safe Live TV candidate is available".into());
    }
    Ok(LiveRequest {
        windows_live_id: payload.windows_live_id,
        title: payload.title,
        source: payload.source,
        candidates,
        guide: payload.guide,
        catchup: payload.catchup,
    })
}

#[derive(Debug, Clone)]
enum ControlAction {
    Play,
    Pause,
    Toggle,
    Close,
    SeekAbsolute(f64),
    SeekRelative(f64),
    Next,
    UpNextDismiss,
    Quality(String),
    Episode(usize),
    Subtitle(SubtitleRequest),
    SubtitleShowAll,
    SubtitleVersions(String),
    SubtitleShift(f64),
    Audio(String),
    OtherVersion(String),
    Volume(f64),
    Mute(bool),
    Retry,
    ToggleFullscreen,
    Minimize,
    LiveFavoriteToggle,
    LiveZap(i32),
    LivePrev,
    LiveDigit(u8),
    LiveMultiview,
    Aspect(String),
    ControlsVisible(bool),
    RequestState,
    OpenGuide,
    CloseGuide,
    Cast,
    CastStop,
    CastTo {
        host: String,
        port: u16,
        name: String,
        server: String,
    },
    Toast(String),
}

fn number_from_payload(payload: &Value, names: &[&str]) -> Option<f64> {
    if let Some(number) = payload.as_f64() {
        return Some(number);
    }
    names
        .iter()
        .find_map(|name| payload.get(*name).and_then(Value::as_f64))
}

fn string_from_payload(payload: &Value, names: &[&str]) -> Option<String> {
    fn value_as_string(value: &Value) -> Option<String> {
        if let Some(text) = value.as_str() {
            return Some(text.to_string());
        }
        if let Some(number) = value.as_i64() {
            return Some(number.to_string());
        }
        value.as_u64().map(|number| number.to_string())
    }
    if let Some(value) = value_as_string(payload) {
        return Some(value);
    }
    names
        .iter()
        .find_map(|name| payload.get(*name).and_then(value_as_string))
}

fn parse_control(
    action: &str,
    payload: Value,
    server: Option<&str>,
) -> Result<ControlAction, String> {
    match action.trim().to_ascii_lowercase().as_str() {
        "play" | "resume" => Ok(ControlAction::Play),
        "pause" => Ok(ControlAction::Pause),
        "toggle" | "play_pause" => Ok(ControlAction::Toggle),
        "stop" | "close" | "back" => Ok(ControlAction::Close),
        "seek" | "seek_absolute" => {
            let value = number_from_payload(&payload, &["seconds", "position", "value"])
                .ok_or_else(|| "seek position is missing".to_string())?;
            Ok(ControlAction::SeekAbsolute(finite_seconds(
                value,
                "seek position",
            )?))
        }
        "seek_relative" | "skip" => {
            let value = number_from_payload(&payload, &["seconds", "delta", "value"])
                .ok_or_else(|| "seek delta is missing".to_string())?;
            if !value.is_finite() || value.abs() > 3600.0 {
                return Err("seek delta is outside the supported range".into());
            }
            Ok(ControlAction::SeekRelative(value))
        }
        "next" => Ok(ControlAction::Next),
        "up_next_dismiss" | "dismiss_up_next" => Ok(ControlAction::UpNextDismiss),
        "quality" => Ok(ControlAction::Quality(
            string_from_payload(&payload, &["quality", "value"])
                .unwrap_or_else(|| "orig".into())
                .chars()
                .take(32)
                .collect(),
        )),
        "episode" | "episode_select" => {
            let index = number_from_payload(&payload, &["index", "value"])
                .ok_or_else(|| "episode index is missing".to_string())?;
            if !index.is_finite() || index < 0.0 || index > MAX_CHOICES as f64 {
                return Err("episode index is invalid".into());
            }
            Ok(ControlAction::Episode(index as usize))
        }
        "subtitle" | "subtitle_select" => {
            let rel = string_from_payload(&payload, &["rel", "value"])
                .unwrap_or_default()
                .chars()
                .take(256)
                .collect::<String>();
            let raw_url = payload
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let url = if raw_url.is_empty() {
                String::new()
            } else {
                validated_same_origin_url(
                    raw_url,
                    server.ok_or_else(|| "no server configured".to_string())?,
                    subtitle_path_allowed,
                    "subtitle",
                )?
            };
            let shift = number_from_payload(&payload, &["shift", "subtitleShift"]).unwrap_or(0.0);
            if !shift.is_finite() || shift.abs() > 600.0 {
                return Err("subtitle shift is outside the supported range".into());
            }
            Ok(ControlAction::Subtitle(SubtitleRequest {
                rel,
                url,
                lang: string_from_payload(&payload, &["lang", "subtitleLang"])
                    .unwrap_or_default()
                    .chars()
                    .take(32)
                    .collect(),
                label: string_from_payload(&payload, &["label", "subtitleLabel"])
                    .unwrap_or_else(|| "Triboon subtitles".into())
                    .chars()
                    .take(MAX_TEXT)
                    .collect(),
                shift,
                size: string_from_payload(&payload, &["size", "subtitleSize"])
                    .unwrap_or_else(|| "M".into())
                    .chars()
                    .take(16)
                    .collect(),
                startup: false,
                file: file_subtitle_from(payload.get("file")),
            }))
        }
        "subtitle_show_all" => Ok(ControlAction::SubtitleShowAll),
        "subtitle_versions" => Ok(ControlAction::SubtitleVersions(
            string_from_payload(&payload, &["lang", "value"])
                .unwrap_or_else(|| "en".into())
                .chars()
                .take(16)
                .collect(),
        )),
        "subtitle_shift" => {
            let value = number_from_payload(&payload, &["shift", "value"])
                .ok_or_else(|| "subtitle shift is missing".to_string())?;
            if !value.is_finite() || value.abs() > 600.0 {
                return Err("subtitle shift is outside the supported range".into());
            }
            Ok(ControlAction::SubtitleShift(value))
        }
        "other_version" => {
            let key = string_from_payload(&payload, &["pickKey", "value"]).unwrap_or_default();
            if key.is_empty() || key.chars().count() > 512 {
                return Err("other version is missing".into());
            }
            Ok(ControlAction::OtherVersion(key))
        }
        "audio" | "audio_select" => Ok(ControlAction::Audio(
            string_from_payload(&payload, &["id", "value"])
                .unwrap_or_default()
                .chars()
                .take(32)
                .collect(),
        )),
        "volume" => {
            let value = number_from_payload(&payload, &["volume", "value"])
                .ok_or_else(|| "volume is missing".to_string())?;
            if !value.is_finite() || !(0.0..=100.0).contains(&value) {
                return Err("volume is outside the supported range".into());
            }
            Ok(ControlAction::Volume(value))
        }
        "mute" => Ok(ControlAction::Mute(
            payload
                .as_bool()
                .or_else(|| payload.get("muted").and_then(Value::as_bool))
                .unwrap_or(true),
        )),
        "retry" => Ok(ControlAction::Retry),
        "fullscreen" | "toggle_fullscreen" => Ok(ControlAction::ToggleFullscreen),
        "minimize" => Ok(ControlAction::Minimize),
        "favorite" | "live_favorite_toggle" => Ok(ControlAction::LiveFavoriteToggle),
        "live_zap" => {
            let direction = number_from_payload(&payload, &["direction", "value"]).unwrap_or(1.0);
            Ok(ControlAction::LiveZap(if direction < 0.0 { -1 } else { 1 }))
        }
        "live_prev" => Ok(ControlAction::LivePrev),
        "live_digit" => {
            let d = number_from_payload(&payload, &["digit", "value"]).unwrap_or(-1.0);
            if (0.0..=9.0).contains(&d) {
                Ok(ControlAction::LiveDigit(d as u8))
            } else {
                Err("invalid live digit".to_string())
            }
        }
        "live_multiview" => Ok(ControlAction::LiveMultiview),
        "aspect" => {
            let mode = string_from_payload(&payload, &["mode", "value"]).unwrap_or_else(|| "fit".to_string());
            let clean = match mode.as_str() {
                "fill" | "16:9" | "4:3" => mode,
                _ => "fit".to_string(),
            };
            Ok(ControlAction::Aspect(clean))
        }
        "controls_visible" => Ok(ControlAction::ControlsVisible(
            payload
                .as_bool()
                .or_else(|| payload.get("visible").and_then(Value::as_bool))
                .unwrap_or(false),
        )),
        "request_state" => Ok(ControlAction::RequestState),
        "open_guide" => Ok(ControlAction::OpenGuide),
        "close_guide" => Ok(ControlAction::CloseGuide),
        "cast" | "start_cast" => Ok(ControlAction::Cast),
        "cast_stop" | "stop_cast" => Ok(ControlAction::CastStop),
        "cast_to" | "cast_device" => {
            let host = string_from_payload(&payload, &["host", "ip"])
                .unwrap_or_default()
                .chars()
                .take(64)
                .collect::<String>();
            if !cast::is_private_cast_host(&host) {
                return Err("that TV address is not allowed".into());
            }
            let port = number_from_payload(&payload, &["port"])
                .unwrap_or(8009.0)
                .round() as i64;
            if !(1024..=65535).contains(&port) {
                return Err("that TV port is not allowed".into());
            }
            let name = string_from_payload(&payload, &["name", "device"])
                .unwrap_or_else(|| "TV".into())
                .chars()
                .take(80)
                .collect();
            Ok(ControlAction::CastTo {
                host,
                port: port as u16,
                name,
                server: server.unwrap_or("").to_string(),
            })
        }
        "toast" => Ok(ControlAction::Toast(
            string_from_payload(&payload, &["message", "text", "value"])
                .unwrap_or_default()
                .chars()
                .take(180)
                .collect(),
        )),
        _ => Err("unknown player action".into()),
    }
}

#[derive(Debug, Clone)]
enum UpdateAction {
    SubtitleChoices(Vec<Value>),
    AudioChoices {
        tracks: Vec<Value>,
        active_id: String,
        active_label: String,
        other_versions: Option<Vec<Value>>,
    },
    OtherVersions(Vec<Value>),
    ActiveSubtitle(SubtitleRequest),
    Duration(f64),
    EpisodeChoices {
        choices: Vec<Value>,
        focus_index: usize,
    },
    TitleInfo(Value),
    UpNext(Value),
    UpNextHide,
    SkipSegments(Vec<Value>),
    LiveEpg(Vec<Value>),
    LiveFavorite(bool),
}

// "Other versions" rows from the page: at most 3, each a pick key and a short label.
fn other_version_rows(rows: Vec<Value>) -> Vec<Value> {
    rows.into_iter()
        .filter_map(|row| {
            let key = row.get("pickKey").and_then(Value::as_str)?.to_string();
            let label = row.get("label").and_then(Value::as_str)?.trim().to_string();
            if key.is_empty() || key.chars().count() > 512 || label.is_empty() || label.chars().count() > 160 {
                return None;
            }
            Some(json!({ "pickKey": key, "label": label }))
        })
        .take(3)
        .collect()
}

fn sanitize_title_info(payload: Value, server: &str) -> Value {
    let take_str = |obj: &serde_json::Map<String, Value>, key: &str, max: usize| -> String {
        obj.get(key)
            .and_then(Value::as_str)
            .map(|s| s.trim().chars().take(max).collect())
            .unwrap_or_default()
    };
    let take_url = |obj: &serde_json::Map<String, Value>, key: &str| -> String {
        let raw = take_str(obj, key, 1024);
        validated_optional_artwork(&raw, server).unwrap_or_default()
    };
    let Some(obj) = payload.as_object() else {
        return Value::Null;
    };
    let cast: Vec<Value> = obj
        .get("cast")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let row = item.as_object()?;
                    let name = take_str(row, "name", 120);
                    if name.is_empty() {
                        return None;
                    }
                    Some(json!({
                        "name": name,
                        "character": take_str(row, "character", 120),
                        "photo": take_url(row, "photo"),
                    }))
                })
                .take(40)
                .collect()
        })
        .unwrap_or_default();
    let crew: Vec<Value> = obj
        .get("crew")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let row = item.as_object()?;
                    let name = take_str(row, "name", 120);
                    if name.is_empty() {
                        return None;
                    }
                    Some(json!({
                        "name": name,
                        "job": take_str(row, "job", 64),
                    }))
                })
                .take(12)
                .collect()
        })
        .unwrap_or_default();
    let has_people = obj.get("hasPeople").and_then(Value::as_bool).unwrap_or(false)
        || !cast.is_empty()
        || !crew.is_empty();
    let mut out = json!({
        "title": take_str(obj, "title", 200),
        "subline": take_str(obj, "subline", 200),
        "year": take_str(obj, "year", 16),
        "runtime": take_str(obj, "runtime", 32),
        "cert": take_str(obj, "cert", 24),
        "rating": take_str(obj, "rating", 16),
        "overview": take_str(obj, "overview", 1600),
        "poster": take_url(obj, "poster"),
        "cast": cast,
        "crew": crew,
        "hasPeople": has_people,
    });
    if let Some(open) = obj.get("open").and_then(Value::as_bool) {
        out["open"] = Value::Bool(open);
    }
    out
}

fn value_choices(payload: Value, key: &str) -> Result<Vec<Value>, String> {
    let array = if let Some(value) = payload.get(key) {
        value.as_array().cloned()
    } else {
        payload.as_array().cloned()
    }
    .ok_or_else(|| format!("{key} must be an array"))?;
    if array.len() > MAX_CHOICES {
        return Err(format!("too many {key}"));
    }
    Ok(array)
}

fn parse_update(kind: &str, payload: Value, server: &str) -> Result<UpdateAction, String> {
    match kind.trim().to_ascii_lowercase().as_str() {
        "subtitle_choices" => Ok(UpdateAction::SubtitleChoices(value_choices(
            payload, "choices",
        )?)),
        "audio_choices" => {
            let choices = payload
                .get("choices")
                .and_then(Value::as_array)
                .map(|rows| rows.as_slice())
                .unwrap_or(&[]);
            let (tracks, active_id, active_label) = parse_server_audio_choices(choices);
            let other_versions = payload
                .get("otherVersions")
                .and_then(Value::as_array)
                .map(|rows| other_version_rows(rows.clone()));
            Ok(UpdateAction::AudioChoices {
                tracks,
                active_id,
                active_label,
                other_versions,
            })
        }
        "other_versions" => Ok(UpdateAction::OtherVersions(other_version_rows(value_choices(
            payload, "choices",
        )?))),
        "active_subtitle" => {
            let parsed: ActiveSubtitlePayload = serde_json::from_value(payload)
                .map_err(|_| "invalid subtitle update".to_string())?;
            let url = if parsed.subtitle_url.is_empty() {
                String::new()
            } else {
                validated_same_origin_url(
                    &parsed.subtitle_url,
                    server,
                    subtitle_path_allowed,
                    "subtitle",
                )?
            };
            if !parsed.subtitle_shift.is_finite() || parsed.subtitle_shift.abs() > 600.0 {
                return Err("subtitle shift is outside the supported range".into());
            }
            Ok(UpdateAction::ActiveSubtitle(SubtitleRequest {
                rel: parsed.subtitle_rel.chars().take(256).collect(),
                url,
                lang: parsed.subtitle_lang.chars().take(32).collect(),
                label: parsed.subtitle_label.chars().take(MAX_TEXT).collect(),
                shift: parsed.subtitle_shift,
                size: parsed.subtitle_size.chars().take(16).collect(),
                startup: parsed.subtitle_startup,
                file: file_subtitle_from(parsed.subtitle_file.as_ref()),
            }))
        }
        "duration" => {
            let duration = number_from_payload(&payload, &["duration", "seconds", "value"])
                .or_else(|| payload.as_str().and_then(|s| s.parse::<f64>().ok()))
                .ok_or_else(|| "duration is missing".to_string())?;
            Ok(UpdateAction::Duration(finite_seconds(
                duration, "duration",
            )?))
        }
        "episode_choices" => {
            let focus_index = payload
                .get("focusIndex")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(MAX_CHOICES as u64) as usize;
            let mut choices = value_choices(payload, "episodes")?;
            for ep in &mut choices {
                if let Some(obj) = ep.as_object_mut() {
                    if let Some(raw_still) = obj.get("still").and_then(Value::as_str).map(str::to_string) {
                        let safe = validated_optional_artwork(&raw_still, server).unwrap_or_default();
                        obj.insert("still".into(), Value::String(safe));
                    }
                }
            }
            Ok(UpdateAction::EpisodeChoices {
                choices,
                focus_index,
            })
        }
        "title_info" => Ok(UpdateAction::TitleInfo(sanitize_title_info(payload, server))),
        "up_next" => Ok(UpdateAction::UpNext(payload)),
        "up_next_hide" => Ok(UpdateAction::UpNextHide),
        "skip_segments" => Ok(UpdateAction::SkipSegments(value_choices(payload, "segments")?)),
        "live_epg" => Ok(UpdateAction::LiveEpg(value_choices(payload, "programs")?)),
        "live_favorite" => Ok(UpdateAction::LiveFavorite(
            payload
                .as_bool()
                .or_else(|| payload.get("on").and_then(Value::as_bool))
                .unwrap_or(false),
        )),
        _ => Err("unknown player update".into()),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlayerUiState {
    #[serde(rename = "type")]
    event_type: String,
    token: u64,
    title: String,
    episode_label: String,
    source: String,
    delivery: String,
    backdrop_url: String,
    is_live: bool,
    playing: bool,
    paused: bool,
    buffering: bool,
    pos: f64,
    duration: f64,
    buffered: f64,
    volume: f64,
    muted: bool,
    kind: String,
    quality_label: String,
    transcode_height: u32,
    source_size: u64,
    subtitle_rel: String,
    subtitle_label: String,
    audio_tracks: Vec<Value>,
    // Brief 137: the web's probe rows for this file ("English · TrueHD 7.1 · Atmos"). They only
    // relabel mpv's own audio list, paired by order + language + channels; never sent to the UI.
    #[serde(skip)]
    audio_rows: Vec<Value>,
    other_versions: Vec<Value>,
    audio_id: String,
    audio_label: String,
    hwdec: String,
    hwdec_active: bool,
    video_codec: String,
    audio_codec: String,
    width: i64,
    height: i64,
    fps: f64,
    dropped_frames: i64,
    bitrate: i64,
    subtitle_choices: Vec<Value>,
    episode_choices: Vec<Value>,
    episode_focus_index: usize,
    title_info: Value,
    up_next: Value,
    skip_segments: Vec<Value>,
    live_epg: Vec<Value>,
    live_favorite: bool,
    guide: bool,
    has_next: bool,
    has_quality_choices: bool,
    message: String,
    hot: bool,
    #[serde(skip)]
    server_audio_tracks: bool,
}

impl Default for PlayerUiState {
    fn default() -> Self {
        Self {
            event_type: "idle".into(),
            token: 0,
            title: "Triboon".into(),
            episode_label: String::new(),
            source: String::new(),
            delivery: String::new(),
            backdrop_url: String::new(),
            is_live: false,
            playing: false,
            paused: false,
            buffering: false,
            pos: 0.0,
            duration: 0.0,
            buffered: 0.0,
            volume: 100.0,
            muted: false,
            kind: default_kind(),
            quality_label: String::new(),
            transcode_height: 0,
            source_size: 0,
            subtitle_rel: String::new(),
            subtitle_label: String::new(),
            audio_tracks: Vec::new(),
            audio_rows: Vec::new(),
            other_versions: Vec::new(),
            audio_id: String::new(),
            audio_label: String::new(),
            hwdec: String::new(),
            hwdec_active: false,
            video_codec: String::new(),
            audio_codec: String::new(),
            width: 0,
            height: 0,
            fps: 0.0,
            dropped_frames: 0,
            bitrate: 0,
            subtitle_choices: Vec::new(),
            episode_choices: Vec::new(),
            episode_focus_index: 0,
            title_info: Value::Null,
            up_next: Value::Null,
            skip_segments: Vec::new(),
            live_epg: Vec::new(),
            live_favorite: false,
            guide: false,
            has_next: false,
            has_quality_choices: false,
            message: String::new(),
            hot: false,
            server_audio_tracks: false,
        }
    }
}

impl PlayerUiState {
    fn loading(payload: &LoadingPayload) -> Self {
        Self {
            event_type: "loading".into(),
            token: payload.playback_token,
            title: payload.title.clone(),
            backdrop_url: payload.backdrop_url.clone(),
            buffering: true,
            hot: payload.hot,
            ..Self::default()
        }
    }
}

#[derive(Debug)]
enum PlayerCommand {
    ShowLoading(PlayerUiState),
    PlayVod(VodRequest),
    PlayLive(LiveRequest),
    Control(ControlAction),
    Update(UpdateAction),
    Close { notify: bool },
    Shutdown,
}

struct ActorHandle {
    tx: Sender<PlayerCommand>,
    join: Option<thread::JoinHandle<()>>,
}

#[derive(Debug, Clone, Copy)]
struct WindowedBounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

pub(crate) struct PlayerController {
    // Native ordering is independent of the catalog page's callback IDs.
    // Closing the player window must also cancel a tune awaiting DNS.
    playback_intent: AtomicU64,
    actor: Mutex<Option<ActorHandle>>,
    last_ui: Arc<Mutex<PlayerUiState>>,
    guide_pip: Arc<Mutex<Option<GuideRect>>>,
    cast_stop: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    windowed_bounds: Arc<Mutex<Option<WindowedBounds>>>,
}

impl Default for PlayerController {
    fn default() -> Self {
        Self {
            playback_intent: AtomicU64::new(0),
            actor: Mutex::new(None),
            last_ui: Arc::new(Mutex::new(PlayerUiState::default())),
            guide_pip: Arc::new(Mutex::new(None)),
            cast_stop: Arc::new(Mutex::new(None)),
            windowed_bounds: Arc::new(Mutex::new(None)),
        }
    }
}

impl PlayerController {
    fn next_playback_intent(&self) -> u64 {
        self.playback_intent
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1)
    }

    fn finish_live_validation(
        &self,
        intent: u64,
        result: Result<LiveRequest, String>,
        start: impl FnOnce(LiveRequest) -> Result<(), String>,
    ) -> Result<(), String> {
        if self.playback_intent.load(Ordering::SeqCst) != intent {
            return Ok(());
        }
        result.and_then(start)
    }

    fn publish_ui(&self, app: &tauri::AppHandle, state: PlayerUiState) {
        publish_ui(app, &self.last_ui, state);
    }

    fn enter_loading(&self, app: &tauri::AppHandle, state: PlayerUiState) -> Result<(), String> {
        self.publish_ui(app, state.clone());
        // Pre-spawn the libmpv D3D11 actor during loading so GPU/mpv initialization overlaps with
        // /api/play instead of paying 200-400ms serially after the stream URL arrives.
        if let Err(_e) = self.send(app, PlayerCommand::ShowLoading(state), true) {
            // Loading UI is already published; any init error will surface cleanly on PlayVod/Live.
        }
        Ok(())
    }

    fn send(
        &self,
        app: &tauri::AppHandle,
        command: PlayerCommand,
        start_if_needed: bool,
    ) -> Result<(), String> {
        let mut actor = self
            .actor
            .lock()
            .map_err(|_| "native player state is unavailable".to_string())?;
        let command = if let Some(handle) = actor.as_ref() {
            match handle.tx.send(command) {
                Ok(()) => return Ok(()),
                Err(disconnected) => {
                    *actor = None;
                    disconnected.0
                }
            }
        } else {
            command
        };
        if actor.is_none() && start_if_needed {
            let window = ensure_player_window(app)?;
            let surface = player_surface_id(&window)?;
            let (tx, rx) = mpsc::channel();
            let thread_tx = tx.clone();
            let app_handle = app.clone();
            let last_ui = Arc::clone(&self.last_ui);
            let cast_stop = Arc::clone(&self.cast_stop);
            let cmd_tx = tx.clone();
            let join = thread::Builder::new()
                .name("triboon-libmpv".into())
                .spawn(move || actor_loop(app_handle, surface, rx, last_ui, cast_stop, cmd_tx))
                .map_err(|e| format!("could not start native player: {e}"))?;
            *actor = Some(ActorHandle {
                tx: thread_tx,
                join: Some(join),
            });
        }
        let Some(handle) = actor.as_ref() else {
            return Err("native player is not active".into());
        };
        handle.tx.send(command).map_err(|_| {
            *actor = None;
            "native player stopped unexpectedly".to_string()
        })
    }

    pub(crate) fn close(&self, app: &tauri::AppHandle, notify: bool) -> Result<(), String> {
        self.next_playback_intent();
        if self
            .send(app, PlayerCommand::Close { notify }, false)
            .is_err()
        {
            close_without_engine(app, &self.last_ui, notify);
        }
        Ok(())
    }

    pub(crate) fn shutdown(&self, app: &tauri::AppHandle) {
        self.next_playback_intent();
        let _ = self.send(app, PlayerCommand::Shutdown, false);
        let handle = self.actor.lock().ok().and_then(|mut actor| actor.take());
        if let Some(mut handle) = handle {
            drop(handle.tx);
            if let Some(join) = handle.join.take() {
                // Join off the Win32 UI thread so mpv_destroy/window teardown never AB-BA deadlocks.
                let _ = thread::Builder::new()
                    .name("triboon-mpv-shutdown".into())
                    .spawn(move || {
                        let _ = join.join();
                    });
            }
        }
    }
}

fn ensure_player_window(app: &tauri::AppHandle) -> Result<WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(PLAYER_WINDOW_LABEL) {
        return Ok(window);
    }
    let window = WebviewWindowBuilder::new(
        app,
        PLAYER_WINDOW_LABEL,
        WebviewUrl::App("player.html".into()),
    )
    .title("Triboon")
    .decorations(true)
    .inner_size(1280.0, 800.0)
    .min_inner_size(880.0, 560.0)
    .fullscreen(false)
    .visible(false)
    // libmpv draws into this HWND. The WebView must stay transparent so the
    // picture shows through; chrome and the black loader sit on top. An opaque
    // window paints ink over the video (sound and buttons still work).
    .transparent(true)
    .on_navigation(|url| crate::is_internal_app_url(url.as_str()))
    .build()
    .map_err(|e| format!("could not create the native player window: {e}"))?;

    let close_app = app.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            if let Some(controller) = close_app.try_state::<PlayerController>() {
                let _ = controller.close(&close_app, true);
            }
        }
    });
    Ok(window)
}

/// Build the hidden local player WebView while Tauri is still in its setup callback. Creating a
/// second WebView lazily from a synchronous remote-origin IPC command can deadlock WebView2's UI
/// dispatcher on Windows, leaving the catalog waiting forever before the player is shown.
pub(crate) fn initialize_player_window(app: &tauri::AppHandle) -> Result<(), String> {
    ensure_player_window(app).map(|_| ())
}

#[cfg(target_os = "windows")]
fn player_surface_id(window: &WebviewWindow) -> Result<i64, String> {
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    // mpv's Win32 contract requires HWND to be passed through uint32_t; signed/pointer-sized casts
    // can turn a valid handle into a negative value that mpv rejects.
    let surface = hwnd.0 as usize as u32;
    if surface == 0 {
        return Err("native player window handle is unavailable".into());
    }
    Ok(i64::from(surface))
}

#[cfg(not(target_os = "windows"))]
fn player_surface_id(_window: &WebviewWindow) -> Result<i64, String> {
    Err("native player surfaces are available only on Windows".into())
}

fn restore_windowed_player(app: &tauri::AppHandle, player: &WebviewWindow) {
    let _ = player.set_always_on_top(false);
    let _ = player.set_fullscreen(false);
    let _ = player.set_min_size(Some(tauri::LogicalSize::new(880.0, 560.0)));
    // Play stays windowed. The OS title bar must stay so the owner can drag,
    // minimize, and maximize. Exclusive fullscreen (F) hides decorations.
    let _ = player.set_decorations(true);
    if let Some(main) = app.get_webview_window(CONNECT_WINDOW_LABEL) {
        if let (Ok(pos), Ok(size)) = (main.outer_position(), main.outer_size()) {
            let _ = player.set_position(pos);
            let _ = player.set_size(tauri::PhysicalSize::new(
                size.width.max(880),
                size.height.max(560),
            ));
            return;
        }
    }
    let _ = player.set_size(tauri::PhysicalSize::new(1280, 800));
}

fn remember_windowed_bounds(app: &tauri::AppHandle, player: &WebviewWindow) {
    if player.is_maximized().unwrap_or(false) {
        return;
    }
    let Ok(pos) = player.outer_position() else {
        return;
    };
    let Ok(size) = player.inner_size() else {
        return;
    };
    if size.width < 880 || size.height < 560 {
        return;
    }
    let Some(bounds) = app
        .try_state::<PlayerController>()
        .map(|controller| Arc::clone(&controller.windowed_bounds))
    else {
        return;
    };
    if let Ok(mut slot) = bounds.lock() {
        *slot = Some(WindowedBounds {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
        });
    };
}

fn apply_windowed_bounds(app: &tauri::AppHandle, player: &WebviewWindow) -> bool {
    let Some(slot) = app
        .try_state::<PlayerController>()
        .map(|controller| Arc::clone(&controller.windowed_bounds))
    else {
        return false;
    };
    let Some(bounds) = slot.lock().ok().and_then(|guard| *guard) else {
        return false;
    };
    let _ = player.set_position(tauri::PhysicalPosition::new(bounds.x, bounds.y));
    let _ = player.set_size(tauri::PhysicalSize::new(
        bounds.width.max(880),
        bounds.height.max(560),
    ));
    true
}

fn toggle_player_fullscreen(app: &tauri::AppHandle) -> Result<(), String> {
    if stored_guide_pip(app).is_some() {
        clear_guide_pip(app);
        if let Some(main) = app.get_webview_window(CONNECT_WINDOW_LABEL) {
            let _ = main.hide();
        }
        if let Some(player) = app.get_webview_window(PLAYER_WINDOW_LABEL) {
            let _ = player.set_always_on_top(false);
            player.set_fullscreen(true).map_err(|e| e.to_string())?;
            player.show().map_err(|e| e.to_string())?;
            let _ = player.set_focus();
        }
        return Ok(());
    }
    let Some(player) = app.get_webview_window(PLAYER_WINDOW_LABEL) else {
        return Ok(());
    };
    let fullscreen = player.is_fullscreen().unwrap_or(false);
    if fullscreen {
        let _ = player.set_always_on_top(false);
        player.set_fullscreen(false).map_err(|e| e.to_string())?;
        let _ = player.set_decorations(true);
        if !apply_windowed_bounds(app, &player) {
            restore_windowed_player(app, &player);
        }
    } else {
        remember_windowed_bounds(app, &player);
        let _ = player.set_always_on_top(false);
        player.set_fullscreen(true).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn show_player(app: &tauri::AppHandle) -> Result<WebviewWindow, String> {
    // A leftover Live TV guide slot must not steal the next VOD/live session into PiP.
    // Play stays windowed; exclusive fullscreen is only the F / fullscreen button.
    // Cover the catalog first, then hide it — hiding first flashes the desktop.
    let was_pip = stored_guide_pip(app).is_some();
    clear_guide_pip(app);
    let player = ensure_player_window(app)?;
    if !player.is_visible().unwrap_or(false) || was_pip {
        restore_windowed_player(app, &player);
    }
    player.show().map_err(|e| e.to_string())?;
    let _ = player.set_focus();
    if let Some(main) = app.get_webview_window(CONNECT_WINDOW_LABEL) {
        let _ = main.hide();
    }
    eval_callback(app, "__tvNativePlaybackSurfaceReady", Vec::new());
    Ok(player)
}

fn show_catalog(app: &tauri::AppHandle) {
    clear_guide_pip(app);
    if let Some(player) = app.get_webview_window(PLAYER_WINDOW_LABEL) {
        let _ = player.set_always_on_top(false);
        let _ = player.hide();
    }
    if let Some(main) = app.get_webview_window(CONNECT_WINDOW_LABEL) {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

fn eval_player_state(window: &WebviewWindow, state: &PlayerUiState) {
    let Ok(payload) = serde_json::to_string(state) else {
        return;
    };
    // The local player intentionally has no global Tauri API. Deliver its validated state through
    // one callback instead of granting the much broader core:event permission.
    let script = format!(
        "(()=>{{const f=window.__triboonWindowsPlayerEvent;if(typeof f==='function')f({payload});}})()"
    );
    let _ = window.eval(script);
}

fn publish_ui(app: &tauri::AppHandle, shared: &Arc<Mutex<PlayerUiState>>, state: PlayerUiState) {
    if let Ok(mut current) = shared.lock() {
        *current = state.clone();
    }
    if let Some(window) = app.get_webview_window(PLAYER_WINDOW_LABEL) {
        eval_player_state(&window, &state);
    }
}

fn publish_current_ui(app: &tauri::AppHandle, shared: &Arc<Mutex<PlayerUiState>>) {
    let current = shared.lock().map(|state| state.clone()).unwrap_or_default();
    if let Some(window) = app.get_webview_window(PLAYER_WINDOW_LABEL) {
        eval_player_state(&window, &current);
    }
}

fn close_without_engine(app: &tauri::AppHandle, shared: &Arc<Mutex<PlayerUiState>>, notify: bool) {
    let snapshot = shared.lock().map(|state| state.clone()).unwrap_or_default();
    // Hidden WebView2 drops eval. Show the catalog first so the close checkpoint actually runs.
    show_catalog(app);
    if notify {
        if snapshot.token > 0 {
            eval_callback(
                app,
                "__tvNativeVideoClosed",
                vec![
                    json!(snapshot.pos),
                    json!(snapshot.duration),
                    json!(false),
                    json!(snapshot.token),
                ],
            );
        } else if snapshot.is_live {
            eval_callback(app, "__tvNativeLiveClosed", Vec::new());
        }
    }
    publish_ui(
        app,
        shared,
        PlayerUiState {
            event_type: "closed".into(),
            ..PlayerUiState::default()
        },
    );
}

fn eval_player_toast(app: &tauri::AppHandle, message: &str) {
    let Some(player) = app.get_webview_window(PLAYER_WINDOW_LABEL) else {
        return;
    };
    let Ok(message_json) = serde_json::to_string(message) else {
        return;
    };
    let script = format!(
        "(()=>{{const f=window.__triboonShowToast;if(typeof f==='function')f({message_json});}})()"
    );
    let _ = player.eval(script);
}

fn eval_cast_devices(app: &tauri::AppHandle, devices: &[cast::CastDevice]) {
    let Some(player) = app.get_webview_window(PLAYER_WINDOW_LABEL) else {
        return;
    };
    let payload = Value::Array(devices.iter().map(cast::CastDevice::to_json).collect());
    let Ok(payload_json) = serde_json::to_string(&payload) else {
        return;
    };
    let script = format!(
        "(()=>{{const f=window.__triboonCastDevices;if(typeof f==='function')f({payload_json});}})()"
    );
    let _ = player.eval(script);
}

static CAST_DISCOVERY_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

fn start_cast_discovery(app: tauri::AppHandle) {
    if CAST_DISCOVERY_IN_FLIGHT.swap(true, Ordering::AcqRel) {
        return;
    }
    struct DiscoveryGuard;
    impl Drop for DiscoveryGuard {
        fn drop(&mut self) {
            CAST_DISCOVERY_IN_FLIGHT.store(false, Ordering::Release);
        }
    }
    if thread::Builder::new()
        .name("triboon-cast-discover".into())
        .spawn(move || {
            let _guard = DiscoveryGuard;
            let devices = cast::discover(Duration::from_millis(4000));
            if devices.is_empty() {
                eval_player_toast(
                    &app,
                    "No Cast devices found. Use the phone app, or a Chromecast / Android TV.",
                );
            }
            eval_cast_devices(&app, &devices);
        })
        .is_err()
    {
        CAST_DISCOVERY_IN_FLIGHT.store(false, Ordering::Release);
    }
}

fn replace_cast_stop(slot: &Arc<Mutex<Option<Arc<AtomicBool>>>>) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    if let Ok(mut current) = slot.lock() {
        if let Some(previous) = current.replace(Arc::clone(&stop)) {
            previous.store(true, Ordering::SeqCst);
        }
    }
    stop
}

fn clear_cast_stop(slot: &Arc<Mutex<Option<Arc<AtomicBool>>>>) {
    if let Ok(mut current) = slot.lock() {
        if let Some(previous) = current.take() {
            previous.store(true, Ordering::SeqCst);
        }
    }
}

static LAST_NATIVE_SUB_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn eval_callback(app: &tauri::AppHandle, name: &str, args: Vec<Value>) {
    let sub_seq = if name == "__tvNativeFileSubtitleFailed" || name == "__tvNativeSubtitleSelect" {
        let cur = LAST_NATIVE_SUB_SEQ.load(std::sync::atomic::Ordering::Relaxed);
        (cur > 0).then_some(cur)
    } else {
        None
    };
    eval_callback_with_sub_seq(app, name, sub_seq, args);
}

fn eval_callback_with_sub_seq(app: &tauri::AppHandle, name: &str, sub_seq: Option<u64>, args: Vec<Value>) {
    if let Some(s) = sub_seq {
        LAST_NATIVE_SUB_SEQ.store(s, std::sync::atomic::Ordering::Relaxed);
    }
    let Some(main) = app.get_webview_window(CONNECT_WINDOW_LABEL) else {
        return;
    };
    let state = app.state::<AppState>();
    if require_catalog_origin(&main, &state).is_err() {
        return;
    }
    let Ok(name_json) = serde_json::to_string(name) else {
        return;
    };
    let args = args
        .into_iter()
        .map(|value| serde_json::to_string(&value).unwrap_or_else(|_| "null".into()))
        .collect::<Vec<_>>()
        .join(",");
    let seq_prefix = sub_seq
        .map(|s| format!("window.__tvNativeLastSubSeq={s};"))
        .unwrap_or_default();
    let script = format!(
        "(()=>{{{seq_prefix}const f=window[{name_json}];if(typeof f==='function')return f({args});}})()"
    );
    let _ = main.eval(script);
}

#[tauri::command]
pub fn windows_player_show_loading(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    controller: State<'_, PlayerController>,
    mut payload: LoadingPayload,
) -> Result<(), String> {
    let server = require_catalog_origin(&window, &state)?;
    controller.next_playback_intent();
    validate_text(&payload.title, "title", MAX_TEXT)?;
    payload.backdrop_url = validated_optional_artwork(&payload.backdrop_url, &server)?;
    show_player(&app)?;
    controller.enter_loading(&app, PlayerUiState::loading(&payload))
}

#[tauri::command]
pub fn windows_player_play_vod(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    controller: State<'_, PlayerController>,
    payload: VodPayload,
) -> Result<(), String> {
    let server = require_catalog_origin(&window, &state)?;
    controller.next_playback_intent();
    let request = validate_vod(payload, &server)?;
    show_player(&app)?;
    controller.send(&app, PlayerCommand::PlayVod(request), true)
}

#[tauri::command]
pub fn windows_player_play_live(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    controller: State<'_, PlayerController>,
    payload: LivePayload,
) -> Result<(), String> {
    let server = require_catalog_origin(&window, &state)?;
    // Reserve in IPC arrival order, before scheduling any work. DNS resolution
    // stays off the UI thread. Commit the winner on the main thread so Back,
    // VOD and subsequent tunes cannot interleave with the window transition.
    let intent = controller.next_playback_intent();
    let live_id = payload.windows_live_id;
    tauri::async_runtime::spawn_blocking(move || {
        if app.state::<PlayerController>().playback_intent.load(Ordering::SeqCst) != intent {
            return;
        }
        let result = validate_live(payload, &server);
        let handle = app.clone();
        let _ = handle.run_on_main_thread(move || {
            let controller = app.state::<PlayerController>();
            let started = controller.finish_live_validation(intent, result, |mut request| {
                if require_catalog_origin(&window, &app.state::<AppState>())? != server {
                    return Ok(());
                }
                // Opening the guide stays on windows_player_open_guide. A channel
                // pick always plays full size, not in a leftover PiP slot.
                if request.guide {
                    request.guide = false;
                    eval_callback(&app, "__tvNativeGuideClosed", vec![json!(0)]);
                }
                show_player(&app)?;
                controller.send(&app, PlayerCommand::PlayLive(request), true)
            });
            if started.is_err() {
                live_error(&app, live_id, "Windows player could not start Live TV");
            }
        });
    });
    Ok(())
}

fn live_error(app: &tauri::AppHandle, live_id: u64, message: &str) {
    if live_id == 0 {
        eval_callback(app, "__tvNativeLiveError", vec![json!(message)]);
    } else {
        eval_callback(
            app,
            "__triboonWindowsLiveError",
            vec![json!(live_id), json!(message)],
        );
    }
}

#[tauri::command]
pub fn windows_player_control(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    controller: State<'_, PlayerController>,
    action: String,
    payload: Value,
) -> Result<(), String> {
    let server = require_player_or_catalog(&window, &state)?;
    let parsed = parse_control(&action, payload, server.as_deref())?;
    match &parsed {
        ControlAction::RequestState => {
            publish_current_ui(&app, &controller.last_ui);
            return Ok(());
        }
        ControlAction::Close => return controller.close(&app, true),
        ControlAction::ToggleFullscreen => {
            toggle_player_fullscreen(&app)?;
            return Ok(());
        }
        ControlAction::Minimize => {
            if let Some(player) = app.get_webview_window(PLAYER_WINDOW_LABEL) {
                player.minimize().map_err(|e| e.to_string())?;
            }
            return Ok(());
        }
        ControlAction::Cast => {
            eval_player_toast(&app, "Looking for TVs…");
            start_cast_discovery(app.clone());
            return Ok(());
        }
        ControlAction::Toast(message) => {
            eval_player_toast(&app, &message);
            return Ok(());
        }
        ControlAction::Aspect(mode) => remember_live_picture(mode),
        _ => {}
    }
    if matches!(parsed, ControlAction::OpenGuide) {
        enter_guide_mode(&app)?;
    } else if matches!(parsed, ControlAction::CloseGuide) {
        leave_guide_mode(&app)?;
    }
    controller.send(&app, PlayerCommand::Control(parsed), false)
}

#[tauri::command]
pub fn windows_player_update(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    controller: State<'_, PlayerController>,
    kind: String,
    payload: Value,
) -> Result<(), String> {
    let server = require_catalog_origin(&window, &state)?;
    let update = parse_update(&kind, payload, &server)?;
    controller.send(&app, PlayerCommand::Update(update), false)
}

fn catalog_client_metrics(app: &tauri::AppHandle) -> Option<(f64, f64, f64, f64, f64)> {
    let main = app.get_webview_window(CONNECT_WINDOW_LABEL)?;
    let scale = main.scale_factor().unwrap_or(1.0).max(0.1);
    let position = main.inner_position().ok()?;
    let size = main.inner_size().ok()?;
    Some((
        position.x as f64 / scale,
        position.y as f64 / scale,
        size.width as f64 / scale,
        size.height as f64 / scale,
        scale,
    ))
}

fn remember_guide_pip(app: &tauri::AppHandle, rect: GuideRect) {
    if let Some(controller) = app.try_state::<PlayerController>() {
        if let Ok(mut slot) = controller.guide_pip.lock() {
            *slot = Some(rect);
        }
    }
}

fn clear_guide_pip(app: &tauri::AppHandle) {
    if let Some(controller) = app.try_state::<PlayerController>() {
        if let Ok(mut slot) = controller.guide_pip.lock() {
            *slot = None;
        }
    }
}

fn stored_guide_pip(app: &tauri::AppHandle) -> Option<GuideRect> {
    app.try_state::<PlayerController>()
        .and_then(|controller| controller.guide_pip.lock().ok().and_then(|slot| slot.clone()))
}

fn apply_stored_guide_pip(app: &tauri::AppHandle) -> Result<(), String> {
    let Some(payload) = stored_guide_pip(app) else {
        return Ok(());
    };
    if let Some(main) = app.get_webview_window(CONNECT_WINDOW_LABEL) {
        if main.is_minimized().unwrap_or(false) || !main.is_visible().unwrap_or(true) {
            if let Some(player) = app.get_webview_window(PLAYER_WINDOW_LABEL) {
                let _ = player.set_always_on_top(false);
                let _ = player.hide();
            }
            return Ok(());
        }
    }
    let Some((origin_x, origin_y, client_w, client_h, scale)) = catalog_client_metrics(app) else {
        return Ok(());
    };
    let Some((x, y, width, height)) = scale_guide_rect(&payload, origin_x, origin_y, client_w, client_h)
    else {
        return Ok(());
    };
    let player = ensure_player_window(app)?;
    let _ = player.set_fullscreen(false);
    let _ = player.set_decorations(false);
    let _ = player.set_min_size(None::<tauri::LogicalSize<f64>>);
    let _ = player.set_position(tauri::PhysicalPosition::new(
        (x * scale).round() as i32,
        (y * scale).round() as i32,
    ));
    let _ = player.set_size(tauri::PhysicalSize::new(
        (width * scale).round().max(1.0) as u32,
        (height * scale).round().max(1.0) as u32,
    ));
    let _ = player.set_always_on_top(true);
    let _ = player.show();
    Ok(())
}

fn schedule_guide_pip_reapply(app: tauri::AppHandle) {
    thread::spawn(move || {
        for _ in 0..3 {
            thread::sleep(Duration::from_millis(90));
            let _ = apply_stored_guide_pip(&app);
        }
    });
}

pub(crate) fn reapply_guide_pip(app: &tauri::AppHandle) {
    if stored_guide_pip(app).is_none() {
        return;
    }
    if let Some(player) = app.get_webview_window(PLAYER_WINDOW_LABEL) {
        if player.is_fullscreen().unwrap_or(false) {
            return;
        }
    }
    let _ = apply_stored_guide_pip(app);
}

fn enter_guide_mode(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(main) = app.get_webview_window(CONNECT_WINDOW_LABEL) {
        main.show().map_err(|e| e.to_string())?;
        let _ = main.unminimize();
        let _ = main.set_focus();
    }
    if stored_guide_pip(app).is_none() {
        if let Some((_, _, client_w, client_h, _)) = catalog_client_metrics(app) {
            remember_guide_pip(app, GuideRect::default_slot(client_w, client_h));
        }
    }
    apply_stored_guide_pip(app)?;
    schedule_guide_pip_reapply(app.clone());
    Ok(())
}

fn leave_guide_mode(app: &tauri::AppHandle) -> Result<(), String> {
    clear_guide_pip(app);
    if let Some(player) = app.get_webview_window(PLAYER_WINDOW_LABEL) {
        restore_windowed_player(app, &player);
        player.show().map_err(|e| e.to_string())?;
        let _ = player.set_focus();
    }
    if let Some(main) = app.get_webview_window(CONNECT_WINDOW_LABEL) {
        let _ = main.hide();
    }
    Ok(())
}

#[tauri::command]
pub fn windows_player_open_guide(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    controller: State<'_, PlayerController>,
) -> Result<(), String> {
    require_player_or_catalog(&window, &state)?;
    enter_guide_mode(&app)?;
    controller.send(
        &app,
        PlayerCommand::Control(ControlAction::OpenGuide),
        false,
    )?;
    let epoch = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(9_007_199_254_740_991) as u64)
        .unwrap_or(0);
    eval_callback(&app, "__tvNativeLiveGuide", vec![json!(epoch)]);
    Ok(())
}

#[tauri::command]
pub fn windows_player_close_guide(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    controller: State<'_, PlayerController>,
) -> Result<(), String> {
    require_player_or_catalog(&window, &state)?;
    leave_guide_mode(&app)?;
    eval_callback(&app, "__tvNativeGuideClosed", vec![json!(0)]);
    controller.send(
        &app,
        PlayerCommand::Control(ControlAction::CloseGuide),
        false,
    )
}

#[tauri::command]
pub fn windows_player_set_guide_pip_rect(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    payload: GuideRect,
) -> Result<(), String> {
    require_catalog_origin(&window, &state)?;
    for value in [payload.x, payload.y, payload.width, payload.height] {
        if !value.is_finite() || value.abs() > 100_000.0 {
            return Err("guide rectangle is invalid".into());
        }
    }
    remember_guide_pip(&app, payload);
    apply_stored_guide_pip(&app)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionMode {
    Vod,
    Live,
}

#[derive(Debug)]
struct NativeSession {
    mode: SessionMode,
    token: u64,
    windows_live_id: u64,
    kind: String,
    candidates: Vec<PlaybackCandidate>,
    candidate_index: usize,
    start: f64,
    start_offset: f64,
    start_fraction: f64,
    percent_resume_remounting: bool,
    pending_percent_seek_target: Option<f64>,
    is_catchup: bool,
    duration_hint: f64,
    buffer_goal_sec: u32,
    subtitle: SubtitleRequest,
    preferred_audio_language: String,
    // Brief 137 step 4: file subtitles are in play for this stream, so no subtitle means sid=no.
    file_subtitles_active: bool,
    remux_url: String,
    transcode_url: String,
    ready: bool,
    start_seen: bool,
    file_loaded: bool,
    playback_restarted: bool,
    video_reconfigured: bool,
    subtitle_attached: bool,
    subtitle_seq: u64,
    ended: bool,
    error_sent: bool,
    requested_playing: bool,
    last_raw_pos: f64,
    last_position: f64,
    last_duration: f64,
    last_paused: Option<bool>,
    loaded_at: Instant,
    // When this session turned ready, and whether its sound/picture health was checked (F5).
    ready_at: Option<Instant>,
    health_checked: bool,
    // A fresh VOD play (not a seek restart or source swap) starts with a known sound state (F6).
    reset_audio_state: bool,
    side_sub_reloads: u8,
    last_side_sub_reload: Option<Instant>,
    buffering_since: Option<Instant>,
    last_progress: Instant,
    last_stats: Instant,
    // Audio Description is never the start track (brief 121): checked once per loaded file; a
    // viewer's own audio pick is never moved.
    audio_description_checked: bool,
    user_picked_audio: bool,
    ui: PlayerUiState,
}

fn parse_server_audio_choices(choices: &[Value]) -> (Vec<Value>, String, String) {
    let mut tracks = Vec::new();
    let mut active_id = String::new();
    let mut active_label = String::new();
    for row in choices.iter().take(MAX_CHOICES) {
        let Some(obj) = row.as_object() else { continue };
        let Some(idx) = obj.get("index").and_then(Value::as_i64) else { continue };
        let label = obj
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .chars()
            .take(180)
            .collect::<String>();
        if label.is_empty() {
            continue;
        }
        let id = format!("web:{idx}");
        if obj.get("selected").and_then(Value::as_bool) == Some(true) {
            active_id = id.clone();
            active_label = label.clone();
        }
        tracks.push(json!({ "id": id, "label": label }));
    }
    if active_label.is_empty() {
        if let Some(first) = tracks.first() {
            active_label = first
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
        }
    }
    (tracks, active_id, active_label)
}

impl NativeSession {
    fn from_vod(request: VodRequest) -> Self {
        let fresh_play = !request.quiet_seek;
        let is_server_seek = matches!(request.kind.as_str(), "remux" | "transcode");
        let (server_tracks, server_audio_id, server_audio_label) = if is_server_seek {
            parse_server_audio_choices(&request.audio_choices)
        } else {
            (Vec::new(), String::new(), String::new())
        };
        let has_server_audio_tracks = server_tracks.len() > 1;
        let episode_focus_index = request
            .episode_choices
            .iter()
            .position(|episode| episode.get("current").and_then(Value::as_bool) == Some(true))
            .unwrap_or(0);
        let ui = PlayerUiState {
            event_type: if request.quiet_seek {
                "source_replacing".into()
            } else {
                "session".into()
            },
            token: request.token,
            title: request.title,
            episode_label: request.episode_label,
            source: request.source,
            delivery: request.delivery,
            backdrop_url: request.backdrop_url,
            is_live: false,
            buffering: true,
            kind: request.kind.clone(),
            quality_label: request.quality_label,
            transcode_height: request.transcode_height,
            source_size: request.size,
            subtitle_rel: request.subtitle.rel.clone(),
            subtitle_label: request.subtitle.label.clone(),
            subtitle_choices: request.subtitle_choices,
            episode_choices: request.episode_choices,
            episode_focus_index,
            has_next: request.has_next,
            has_quality_choices: request.quality_choices,
            audio_tracks: if has_server_audio_tracks {
                server_tracks
            } else {
                Vec::new()
            },
            audio_id: if has_server_audio_tracks {
                server_audio_id
            } else {
                String::new()
            },
            audio_label: if has_server_audio_tracks {
                server_audio_label
            } else {
                String::new()
            },
            server_audio_tracks: has_server_audio_tracks,
            audio_rows: request.audio_track_rows.clone(),
            message: if request.percent_resume {
                "Resuming".into()
            } else {
                String::new()
            },
            ..PlayerUiState::default()
        };
        Self {
            mode: SessionMode::Vod,
            token: request.token,
            windows_live_id: 0,
            kind: request.kind,
            candidates: vec![PlaybackCandidate {
                url: request.url,
                host_header: String::new(),
            }],
            candidate_index: 0,
            start: request.start,
            start_offset: request.start_offset,
            start_fraction: request.start_fraction,
            percent_resume_remounting: false,
            pending_percent_seek_target: None,
            is_catchup: false,
            duration_hint: request.duration,
            buffer_goal_sec: request.buffer_goal_sec,
            subtitle: request.subtitle,
            preferred_audio_language: request.preferred_audio_language,
            file_subtitles_active: request.file_subtitles_active,
            remux_url: request.remux_url,
            transcode_url: request.transcode_url,
            ready: false,
            start_seen: false,
            file_loaded: false,
            playback_restarted: false,
            video_reconfigured: false,
            subtitle_attached: false,
            subtitle_seq: 0,
            ended: false,
            error_sent: false,
            requested_playing: true,
            last_raw_pos: 0.0,
            last_position: request.start.max(request.start_offset),
            last_duration: request.duration,
            last_paused: None,
            loaded_at: Instant::now(),
            ready_at: None,
            health_checked: false,
            reset_audio_state: fresh_play,
            side_sub_reloads: 0,
            last_side_sub_reload: None,
            buffering_since: None,
            last_progress: Instant::now(),
            last_stats: Instant::now(),
            audio_description_checked: false,
            user_picked_audio: false,
            ui,
        }
    }

    fn from_live(request: LiveRequest) -> Self {
        let is_catchup = request.catchup
            || request
                .candidates
                .first()
                .is_some_and(|c| c.url.contains("/api/iptv/catchup-"));
        Self {
            mode: SessionMode::Live,
            token: 0,
            windows_live_id: request.windows_live_id,
            kind: "live".into(),
            candidates: request.candidates,
            candidate_index: 0,
            start: 0.0,
            start_offset: 0.0,
            start_fraction: 0.0,
            percent_resume_remounting: false,
            pending_percent_seek_target: None,
            is_catchup,
            duration_hint: 0.0,
            buffer_goal_sec: LIVE_READAHEAD_SECS as u32,
            subtitle: SubtitleRequest {
                rel: String::new(),
                url: String::new(),
                lang: String::new(),
                label: String::new(),
                shift: 0.0,
                size: String::new(),
                startup: false,
                file: None,
            },
            preferred_audio_language: String::new(),
            file_subtitles_active: false,
            subtitle_seq: 0,
            remux_url: String::new(),
            transcode_url: String::new(),
            ready: false,
            start_seen: false,
            file_loaded: false,
            playback_restarted: false,
            video_reconfigured: false,
            subtitle_attached: true,
            ended: false,
            error_sent: false,
            requested_playing: true,
            last_raw_pos: 0.0,
            last_position: 0.0,
            last_duration: 0.0,
            last_paused: None,
            loaded_at: Instant::now(),
            ready_at: None,
            health_checked: false,
            reset_audio_state: false,
            side_sub_reloads: 0,
            last_side_sub_reload: None,
            buffering_since: None,
            last_progress: Instant::now(),
            last_stats: Instant::now(),
            audio_description_checked: false,
            user_picked_audio: false,
            ui: PlayerUiState {
                event_type: "session".into(),
                title: request.title,
                source: request.source,
                is_live: true,
                buffering: true,
                quality_label: "LIVE".into(),
                guide: request.guide,
                ..PlayerUiState::default()
            },
        }
    }

    fn server_seek(&self) -> bool {
        self.mode == SessionMode::Vod && matches!(self.kind.as_str(), "remux" | "transcode")
    }

    fn display_position(&self, raw: f64) -> f64 {
        if self.server_seek() {
            self.start_offset + raw
        } else {
            raw
        }
    }

    /// How far the subtitle cues (movie-absolute) sit ahead of mpv's clock. A remux or
    /// transcode that started at 41:10 plays from 0:00 on mpv's clock; direct play keeps
    /// movie time. Same rule as `display_position`, seen from the caption side.
    fn subtitle_stream_offset(&self) -> f64 {
        if self.server_seek() {
            self.start_offset
        } else {
            0.0
        }
    }

    const MIN_PERCENT_RESUME_DURATION: f64 = 30.0;

    fn is_hls_candidate(&self) -> bool {
        self.candidates
            .get(self.candidate_index)
            .map(|c| c.url.contains("/api/hls/") || c.url.to_ascii_lowercase().contains(".m3u8"))
            .unwrap_or(false)
    }

    fn reliable_percent_resume_duration(&self) -> Option<f64> {
        // Server-seek/HLS streams initially report provisional duration (~8s of generated fragments).
        // Wait for a trustworthy catalog/probe duration >= 30s before consuming start_fraction (Issue 15).
        let dur = if self.server_seek() || self.is_hls_candidate() {
            self.duration_hint
        } else {
            self.duration_hint.max(self.last_duration)
        };
        if dur.is_finite() && dur >= Self::MIN_PERCENT_RESUME_DURATION {
            Some(dur)
        } else {
            None
        }
    }

    fn take_percent_resume_target(&mut self) -> Option<(f64, f64)> {
        if self.mode != SessionMode::Vod || !(self.start_fraction > 0.0) {
            return None;
        }
        if self.last_position > 30.0 {
            self.start_fraction = 0.0;
            return None;
        }
        let dur = self.reliable_percent_resume_duration()?;
        let target = (self.start_fraction * dur).clamp(0.0, dur);
        self.start_fraction = 0.0;
        Some((target, dur))
    }

    fn should_preserve_server_audio_tracks(&self) -> bool {
        self.server_seek() && self.ui.server_audio_tracks && self.ui.audio_tracks.len() > 1
    }

    fn display_duration(&self, raw_duration: f64) -> f64 {
        if self.duration_hint > 0.0 {
            self.duration_hint
        } else if self.server_seek() && raw_duration > 0.0 {
            self.start_offset + raw_duration
        } else {
            raw_duration
        }
    }
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn actor_loop(
    app: tauri::AppHandle,
    surface: i64,
    rx: Receiver<PlayerCommand>,
    shared: Arc<Mutex<PlayerUiState>>,
    cast_stop: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    cmd_tx: Sender<PlayerCommand>,
) {
    init_mpv_log(&app);
    let mpv = match create_mpv(surface) {
        Ok(mpv) => mpv,
        Err(error) => {
            mpv_log_line(&format!("[init] {error}"));
            actor_init_failed(&app, rx, &shared, &error);
            return;
        }
    };
    request_warning_logs(&mpv);
    let mut session: Option<NativeSession> = None;
    loop {
        let received = if session.is_none() {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        } else {
            let poll_ms = if session.as_ref().is_some_and(|s| !s.ready) {
                25
            } else {
                200
            };
            rx.recv_timeout(Duration::from_millis(poll_ms))
        };
        match received {
            Ok(PlayerCommand::ShowLoading(state)) => {
                clear_cast_stop(&cast_stop);
                flush_progress(&app, session.as_mut());
                let _ = mpv.command("stop", &[]);
                session = None;
                publish_ui(&app, &shared, state);
            }
            Ok(PlayerCommand::PlayVod(request)) => {
                clear_cast_stop(&cast_stop);
                flush_progress(&app, session.as_mut());
                let mut next = NativeSession::from_vod(request);
                if let Err(error) = load_session(&mpv, &mut next) {
                    mpv_log_line(&format!("[play] native playback failed: {error}"));
                    notify_error(&app, &mut next, "Playback could not start — try another source.");
                }
                publish_ui(&app, &shared, next.ui.clone());
                session = Some(next);
            }
            Ok(PlayerCommand::PlayLive(request)) => {
                clear_cast_stop(&cast_stop);
                flush_progress(&app, session.as_mut());
                let mut next = NativeSession::from_live(request);
                if let Err(error) = load_session(&mpv, &mut next) {
                    if !try_live_fallback(&mpv, &mut next) {
                        mpv_log_line(&format!("[live] live playback failed: {error}"));
                        notify_error(&app, &mut next, "Live TV stream is unavailable.");
                    }
                }
                publish_ui(&app, &shared, next.ui.clone());
                session = Some(next);
            }
            Ok(PlayerCommand::Control(action)) => {
                if handle_control(
                    &app,
                    &mpv,
                    &mut session,
                    action,
                    &shared,
                    &cast_stop,
                    &cmd_tx,
                ) {
                    break;
                }
            }
            Ok(PlayerCommand::Update(update)) => {
                handle_update(&app, &mpv, session.as_mut(), update, &shared);
            }
            Ok(PlayerCommand::Close { notify }) => {
                clear_cast_stop(&cast_stop);
                close_session(&app, &mpv, &mut session, notify, &shared);
            }
            Ok(PlayerCommand::Shutdown) => {
                clear_cast_stop(&cast_stop);
                flush_progress(&app, session.as_mut());
                let _ = mpv.command("stop", &[]);
                break;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                flush_progress(&app, session.as_mut());
                let _ = mpv.command("stop", &[]);
                break;
            }
        }
        let mut close_catchup_eof = false;
        if let Some(active) = session.as_mut() {
            tick_session(&app, &mpv, active, &shared);
            if should_close_catchup_after_eof(active) {
                close_catchup_eof = true;
            }
        }
        if close_catchup_eof {
            close_session(&app, &mpv, &mut session, true, &shared);
        }
    }
}

#[cfg(not(all(feature = "player", target_os = "windows")))]
fn actor_loop(
    app: tauri::AppHandle,
    _surface: i64,
    rx: Receiver<PlayerCommand>,
    shared: Arc<Mutex<PlayerUiState>>,
    _cast_stop: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    _cmd_tx: Sender<PlayerCommand>,
) {
    while let Ok(command) = rx.recv() {
        match command {
            PlayerCommand::ShowLoading(state) => publish_ui(&app, &shared, state),
            PlayerCommand::PlayVod(request) => {
                let mut state = NativeSession::from_vod(request).ui;
                state.event_type = "error".into();
                state.message = "native libmpv support is not included in this build".into();
                eval_callback(
                    &app,
                    "__tvNativeVideoError",
                    vec![json!(state.message), json!(0), json!(0), json!(state.token)],
                );
                publish_ui(&app, &shared, state);
            }
            PlayerCommand::PlayLive(request) => {
                let live_id = request.windows_live_id;
                let mut state = NativeSession::from_live(request).ui;
                state.event_type = "error".into();
                state.message = "native libmpv support is not included in this build".into();
                live_error(&app, live_id, &state.message);
                publish_ui(&app, &shared, state);
            }
            PlayerCommand::Close { notify } => close_without_engine(&app, &shared, notify),
            PlayerCommand::Shutdown => break,
            PlayerCommand::Control(ControlAction::Close) => {
                close_without_engine(&app, &shared, true)
            }
            PlayerCommand::Control(_) | PlayerCommand::Update(_) => {}
        }
    }
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn create_mpv(surface: i64) -> Result<libmpv2::Mpv, String> {
    let attempts: &[(&str, Option<&str>, &str)] = &[
        ("gpu-next", Some("d3d11"), "auto-safe"),
        ("gpu", Some("d3d11"), "auto-safe"),
        ("gpu", Some("auto"), "auto-safe"),
        ("direct3d", None, "auto-safe"),
        ("gpu", None, "no"),
        ("direct3d", None, "no"),
    ];
    let mut last_err = String::new();
    for (vo, gpu_api, hwdec) in attempts {
        let res = libmpv2::Mpv::with_initializer(|init| {
            init.set_option("wid", surface)?;
            init.set_option("vo", *vo)?;
            if let Some(api) = gpu_api {
                init.set_option("gpu-api", *api)?;
            }
            init.set_option("hwdec", *hwdec)?;
            init.set_option("hwdec-codecs", "all")?;
            init.set_option("target-colorspace-hint", "auto")?;
            init.set_option("keep-open", "yes")?;
            init.set_option("keep-open-pause", "no")?;
            init.set_option("osc", "no")?;
            init.set_option("input-default-bindings", "no")?;
            init.set_option("input-vo-keyboard", "no")?;
            init.set_option("input-cursor-passthrough", "yes")?;
            init.set_option("terminal", "no")?;
            init.set_option("msg-level", "all=no")?;
            init.set_option("cache", "yes")?;
            init.set_option("sub-margin-y", 34_i64)?;
            init.set_option("audio-client-name", "Triboon")?;
            Ok(())
        });
        match res {
            Ok(mpv) => return Ok(mpv),
            Err(e) => last_err = format!("libmpv initialization ({vo}): {e}"),
        }
    }
    Err(last_err)
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn actor_init_failed(
    app: &tauri::AppHandle,
    rx: Receiver<PlayerCommand>,
    shared: &Arc<Mutex<PlayerUiState>>,
    error: &str,
) {
    let safe = if error.to_ascii_lowercase().contains("version") {
        "The bundled libmpv version is incompatible with this Triboon build"
    } else {
        "The native video engine could not start"
    };
    loop {
        match rx.recv_timeout(Duration::from_secs(2)) {
            Ok(PlayerCommand::ShowLoading(state)) => publish_ui(app, shared, state),
            Ok(PlayerCommand::PlayVod(request)) => {
                let mut state = NativeSession::from_vod(request).ui;
                eval_callback(
                    app,
                    "__tvNativeVideoError",
                    vec![json!(safe), json!(0), json!(0), json!(state.token)],
                );
                state.event_type = "error".into();
                state.message = safe.into();
                publish_ui(app, shared, state);
            }
            Ok(PlayerCommand::PlayLive(request)) => {
                live_error(app, request.windows_live_id, safe);
                let mut state = NativeSession::from_live(request).ui;
                state.event_type = "error".into();
                state.message = safe.into();
                publish_ui(app, shared, state);
            }
            Ok(PlayerCommand::Close { notify }) => {
                close_without_engine(app, shared, notify);
                return;
            }
            Ok(PlayerCommand::Shutdown) => return,
            Ok(PlayerCommand::Control(ControlAction::Close)) => {
                close_without_engine(app, shared, true);
                return;
            }
            Ok(PlayerCommand::Control(_)) | Ok(PlayerCommand::Update(_)) => {}
            Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => return,
        }
    }
}

fn likely_heavy_vod(source_size: u64, quality_label: &str) -> bool {
    const HEAVY_SIZE: u64 = 18 * 1024 * 1024 * 1024;
    let quality = quality_label.to_ascii_lowercase();
    source_size >= HEAVY_SIZE
        || quality.contains("2160")
        || quality.contains("4k")
        || quality.contains("uhd")
}

fn cache_bytes(
    goal_seconds: u32,
    source_size: u64,
    duration_seconds: f64,
    quality_label: &str,
) -> i64 {
    const MIB: f64 = 1024.0 * 1024.0;
    const MIN_BYTES: f64 = 64.0 * MIB;
    const MAX_BYTES: f64 = 768.0 * MIB;
    let seconds = goal_seconds.clamp(8, 300) as f64;
    let heavy = likely_heavy_vod(source_size, quality_label);
    let measured = source_size > 0 && duration_seconds.is_finite() && duration_seconds > 0.0;
    let target = if measured {
        seconds * source_size as f64 / duration_seconds
    } else {
        // Match the Android player's conservative first-play estimates when the server has not yet
        // supplied enough metadata to calculate the real bitrate: about 48 Mbps for 4K and 13 Mbps
        // for ordinary HD, while retaining a useful baseline buffer for each tier.
        let estimated_bytes_per_second = if heavy { 6.0 * MIB } else { 1.6 * MIB };
        let baseline = if heavy { 384.0 * MIB } else { 96.0 * MIB };
        (seconds * estimated_bytes_per_second).max(baseline)
    };
    target.ceil().clamp(MIN_BYTES, MAX_BYTES) as i64
}

fn back_cache_bytes(forward_bytes: i64) -> i64 {
    const MIB: i64 = 1024 * 1024;
    (forward_bytes / 6).clamp(16 * MIB, 64 * MIB)
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn apply_session_buffer(mpv: &libmpv2::Mpv, session: &NativeSession) -> Result<(), String> {
    if session.mode == SessionMode::Live {
        // Only the demuxer caps. Other cache knobs stay on the shared mpv
        // and would follow a later movie (black or stutter).
        mpv.set_property("demuxer-max-bytes", LIVE_CACHE_MAX_BYTES)
            .map_err(|e| e.to_string())?;
        mpv.set_property("demuxer-max-back-bytes", LIVE_CACHE_BACK_BYTES)
            .map_err(|e| e.to_string())?;
        mpv.set_property("demuxer-readahead-secs", LIVE_READAHEAD_SECS)
            .map_err(|e| e.to_string())?;
    } else {
        let forward = cache_bytes(
            session.buffer_goal_sec,
            session.ui.source_size,
            session.duration_hint,
            &session.ui.quality_label,
        );
        mpv.set_property("demuxer-max-bytes", forward)
            .map_err(|e| e.to_string())?;
        mpv.set_property("demuxer-max-back-bytes", back_cache_bytes(forward))
            .map_err(|e| e.to_string())?;
        mpv.set_property(
            "demuxer-readahead-secs",
            session.buffer_goal_sec.clamp(8, 300) as i64,
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn loadfile_options(start: f64, host_header: &str) -> Option<String> {
    let mut options = Vec::new();
    if start > 0.0 {
        options.push(format!("start={start:.3}"));
    }
    if !host_header.is_empty() {
        options.push(format!("http-header-fields=Host:{host_header}"));
    }
    (!options.is_empty()).then(|| options.join(","))
}

// mpv picks the FIRST audio track unless alang is set. ITA.ENG files would start in Italian.
fn mpv_alang(pref: &str) -> String {
    let s = pref.trim().to_ascii_lowercase();
    if s.is_empty() || s == "en" || s == "eng" || s == "english" {
        "eng,en".into()
    } else {
        format!("{s},eng,en")
    }
}

// The picture size chosen on the Live TV bar. Kept here because one shared mpv plays everything.
static LIVE_PICTURE: Mutex<String> = Mutex::new(String::new());

fn remember_live_picture(mode: &str) {
    if let Ok(mut saved) = LIVE_PICTURE.lock() {
        *saved = mode.to_string();
    }
}

/// mpv `panscan` and `video-aspect-override` for a picture size. Only Live TV has the button, so
/// movies and episodes always keep their own shape.
fn picture_shape(session: SessionMode, mode: &str) -> (f64, &'static str) {
    if session != SessionMode::Live {
        return (0.0, "-1");
    }
    match mode {
        "fill" => (1.0, "-1"),
        "16:9" => (0.0, "16:9"),
        "4:3" => (0.0, "4:3"),
        _ => (0.0, "-1"),
    }
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn apply_picture_shape(mpv: &libmpv2::Mpv, session: SessionMode, mode: &str) {
    let (panscan, aspect) = picture_shape(session, mode);
    let _ = mpv.set_property("panscan", panscan);
    let _ = mpv.set_property("video-aspect-override", aspect);
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn load_session(mpv: &libmpv2::Mpv, session: &mut NativeSession) -> Result<(), String> {
    let candidate = session
        .candidates
        .get(session.candidate_index)
        .ok_or_else(|| "no media candidate".to_string())?;
    // Drop lifecycle events belonging to the previous file before arming this session. `loadfile`
    // is asynchronous; the new StartFile/FileLoaded sequence below is the generation boundary.
    while let Some(event) = mpv.wait_event(0.0) {
        if let Ok(libmpv2::events::Event::LogMessage { prefix, level, text, .. }) = event {
            mpv_log_line(&format!("[{level}] {prefix}: {text}"));
        }
    }
    session.start_seen = false;
    session.file_loaded = false;
    session.playback_restarted = false;
    session.video_reconfigured = false;
    session.subtitle_attached = session.subtitle.is_off() && !session.file_subtitles_active;
    session.side_sub_reloads = 0;
    session.last_side_sub_reload = None;
    session.audio_description_checked = false;
    // Reset sticky track/timing properties on the shared libmpv instance so picking audio/subtitles
    // or a subtitle delay on a previous movie never silences or corrupts the next title / Live TV.
    let _ = mpv.set_property("aid", "auto");
    let _ = mpv.set_property("sid", "no");
    let _ = mpv.set_property("sub-delay", 0.0_f64);
    let live_picture = LIVE_PICTURE.lock().map(|saved| saved.clone()).unwrap_or_default();
    apply_picture_shape(mpv, session.mode, &live_picture);
    apply_session_buffer(mpv, session)?;
    if session.reset_audio_state {
        // The shared mpv keeps `mute` (and a volume of 0) from the previous title, so a new film
        // could start silent with nothing on screen saying why. A fresh play starts unmuted and
        // audible; the viewer's own volume above 0 is kept. Seek restarts keep the current state.
        session.reset_audio_state = false;
        let current = property::<f64>(mpv, "volume").unwrap_or(100.0);
        let (muted, volume) = fresh_play_audio_state(current);
        let _ = mpv.set_property("mute", muted);
        let _ = mpv.set_property("volume", volume);
        session.ui.muted = muted;
        session.ui.volume = volume;
    }
    mpv.set_property("force-media-title", session.ui.title.as_str())
        .map_err(|e| e.to_string())?;
    mpv.set_property("alang", mpv_alang(&session.preferred_audio_language).as_str())
        .map_err(|e| e.to_string())?;
    let mut start = session.start;
    if session.mode == SessionMode::Vod
        && !session.server_seek()
        && start <= 0.0
        && session.start_fraction > 0.0
        && session.duration_hint >= NativeSession::MIN_PERCENT_RESUME_DURATION
    {
        start = session.start_fraction * session.duration_hint;
        session.start_fraction = 0.0;
    }
    if let Some(options) = loadfile_options(start, &candidate.host_header) {
        mpv.command(
            "loadfile",
            &[candidate.url.as_str(), "replace", "-1", options.as_str()],
        )
        .map_err(|e| e.to_string())?;
    } else {
        mpv.command("loadfile", &[candidate.url.as_str(), "replace"])
            .map_err(|e| e.to_string())?;
    }
    mpv.set_property("pause", false)
        .map_err(|e| e.to_string())?;
    session.ready = false;
    session.ended = false;
    session.error_sent = false;
    session.requested_playing = true;
    session.loaded_at = Instant::now();
    session.buffering_since = None;
    session.last_paused = None;
    if session.ui.event_type != "source_replacing" {
        session.ui.event_type = "loading".into();
    }
    session.ui.buffering = true;
    session.ui.playing = false;
    Ok(())
}

#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn subtitle_scale(size: &str) -> f64 {
    match size.trim().to_ascii_uppercase().as_str() {
        "XXS" => 0.62,
        "XS" => 0.70,
        "S" => 0.78,
        "L" => 1.28,
        "XL" => 1.42,
        "XXL" => 1.56,
        _ => 1.0,
    }
}

/// mpv `sub-delay` for a Triboon subtitle: the viewer's own nudge, minus the stream offset
/// when the picture is a server-seeked remux/transcode (0-based clock, movie-absolute cues).
/// Without the subtraction a resume at 41:10 painted the opening narration for 41 minutes.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn subtitle_delay(shift: f64, stream_offset: f64) -> f64 {
    let nudge = if shift.is_finite() { shift } else { 0.0 };
    let offset = if stream_offset.is_finite() && stream_offset > 0.0 {
        stream_offset
    } else {
        0.0
    };
    nudge - offset
}

/// The web page builds subtitle URLs with `&shift=` so the server bakes a saved offset into
/// the file. The native player applies that same offset through `sub-delay`, so the URL must
/// not carry it too (Android strips it the same way) or the nudge is applied twice.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn strip_shift_param(url: &str) -> String {
    let Some(q) = url.find('?') else {
        return url.to_string();
    };
    let (path, query) = url.split_at(q);
    let kept: Vec<&str> = query[1..]
        .split('&')
        .filter(|kv| !kv.is_empty() && !kv.starts_with("shift=") && *kv != "shift")
        .collect();
    if kept.is_empty() {
        path.to_string()
    } else {
        format!("{path}?{}", kept.join("&"))
    }
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn apply_subtitle(
    mpv: &libmpv2::Mpv,
    subtitle: &SubtitleRequest,
    stream_offset: f64,
) -> Result<(), String> {
    if let Some(file) = &subtitle.file {
        // Brief 137 step 4: show mpv's own track from the file. No side-loaded file, no extra read;
        // sub-delay still nudges it like any other subtitle.
        let id = file_subtitle_track_id(mpv, file).ok_or_else(|| "file subtitle not found".to_string())?;
        mpv.set_property("sid", id).map_err(|e| e.to_string())?;
        mpv.set_property("sub-delay", subtitle_delay(subtitle.shift, stream_offset))
            .map_err(|e| e.to_string())?;
        return mpv.set_property("sub-scale", subtitle_scale(&subtitle.size))
            .map_err(|e| e.to_string());
    }
    if subtitle.url.is_empty() {
        mpv.set_property("sid", "no").map_err(|e| e.to_string())?;
        return Ok(());
    }
    // Capture currently selected external subtitle track id BEFORE adding the new track so a
    // failed `sub-add` leaves the previous working external subtitle intact instead of wiping it (9th Audit #8).
    let prev_external_sid: Option<i64> = {
        let count = property::<i64>(mpv, "track-list/count").unwrap_or(0).clamp(0, 256);
        let mut found = None;
        for index in 0..count {
            let prefix = format!("track-list/{index}");
            if property::<String>(mpv, &format!("{prefix}/type")).as_deref() == Some("sub")
                && property::<bool>(mpv, &format!("{prefix}/external")).unwrap_or(false)
                && property::<bool>(mpv, &format!("{prefix}/selected")).unwrap_or(false)
            {
                found = property::<i64>(mpv, &format!("{prefix}/id"));
                break;
            }
        }
        found
    };
    let label = if subtitle.label.is_empty() {
        "Triboon subtitles"
    } else {
        subtitle.label.as_str()
    };
    let url = strip_shift_param(&subtitle.url);
    mpv.command(
        "sub-add",
        &[url.as_str(), "select", label, subtitle.lang.as_str()],
    )
    .map_err(|e| {
        if subtitle.startup {
            "subtitle is still preparing".to_string()
        } else {
            format!("could not load subtitle: {e}")
        }
    })?;
    if let Some(old_sid) = prev_external_sid {
        let old_id = old_sid.to_string();
        let _ = mpv.command("sub-remove", &[old_id.as_str()]);
    }
    mpv.set_property("sub-delay", subtitle_delay(subtitle.shift, stream_offset))
        .map_err(|e| e.to_string())?;
    mpv.set_property("sub-scale", subtitle_scale(&subtitle.size))
        .map_err(|e| e.to_string())
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn file_subtitle_track_id(mpv: &libmpv2::Mpv, file: &FileSubtitle) -> Option<i64> {
    let count = property::<i64>(mpv, "track-list/count").unwrap_or(0).clamp(0, 256);
    let mut tracks = Vec::new();
    for index in 0..count {
        let prefix = format!("track-list/{index}");
        if property::<String>(mpv, &format!("{prefix}/type")).as_deref() != Some("sub") {
            continue;
        }
        if property::<bool>(mpv, &format!("{prefix}/external")).unwrap_or(false) {
            continue;
        }
        tracks.push((
            property::<i64>(mpv, &format!("{prefix}/id")).unwrap_or(-1),
            property::<String>(mpv, &format!("{prefix}/lang")).unwrap_or_default(),
            property::<String>(mpv, &format!("{prefix}/codec")).unwrap_or_default(),
        ));
    }
    pick_file_subtitle(&tracks, file)
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn property<T: libmpv2::GetData>(mpv: &libmpv2::Mpv, name: &str) -> Option<T> {
    mpv.get_property(name).ok()
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn probe_playback_health(mpv: &libmpv2::Mpv) -> Option<String> {
    let count = property::<i64>(mpv, "track-list/count").unwrap_or(0).clamp(0, 256);
    let (mut has_video, mut has_audio) = (false, false);
    for i in 0..count {
        match property::<String>(mpv, &format!("track-list/{i}/type")).as_deref() {
            Some("video") => {
                // Cover art ("albumart") is a picture, not a video stream that needs a vo.
                if !property::<bool>(mpv, &format!("track-list/{i}/albumart")).unwrap_or(false) {
                    has_video = true;
                }
            }
            Some("audio") => has_audio = true,
            _ => {}
        }
    }
    playback_health_issue(
        has_video,
        property::<bool>(mpv, "vo-configured").unwrap_or(false),
        has_audio,
        &property::<String>(mpv, "current-ao").unwrap_or_default(),
        &property::<String>(mpv, "aid").unwrap_or_default(),
    )
}

/// One line per play, 3 s after ready: how mpv set up the picture and sound. Names and numbers
/// only (no file name, no URL), so a "no picture" or "no sound" report can be read from mpv.log.
#[cfg(all(feature = "player", target_os = "windows"))]
fn playback_setup_line(mpv: &libmpv2::Mpv) -> String {
    let s = |name: &str| property::<String>(mpv, name).unwrap_or_else(|| "-".into());
    format!(
        "[play] vo={} configured={} hwdec={} video={} {}x{} primaries={} gamma={} ao={} aid={} audio={} channels={} mute={} volume={}",
        s("current-vo"),
        s("vo-configured"),
        s("hwdec-current"),
        s("video-codec"),
        s("video-params/w"),
        s("video-params/h"),
        s("video-params/primaries"),
        s("video-params/gamma"),
        s("current-ao"),
        s("aid"),
        s("audio-codec-name"),
        s("audio-params/channel-count"),
        s("mute"),
        s("volume"),
    )
}

// libmpv2 7.0 has no wrapper for this; the symbol is in the linked libmpv (mpv.lib).
#[cfg(all(feature = "player", target_os = "windows"))]
extern "C" {
    fn mpv_request_log_messages(
        ctx: *mut std::ffi::c_void,
        min_level: *const std::os::raw::c_char,
    ) -> std::os::raw::c_int;
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn request_warning_logs(mpv: &libmpv2::Mpv) {
    if MPV_LOG_PATH.get().is_none() {
        return;
    }
    // SAFETY: ctx is the live handle owned by `mpv`; the level is a NUL-terminated literal.
    unsafe {
        mpv_request_log_messages(mpv.ctx.as_ptr().cast(), c"warn".as_ptr());
    }
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn current_file_eof(start_seen: bool, file_loaded: bool, reason: libmpv2::EndFileReason) -> bool {
    start_seen && file_loaded && reason == libmpv2::mpv_end_file_reason::Eof
}

// With keep-open=yes libmpv holds the final frame and may never send EndFile. Use its
// playback EOF flag, never a timestamp estimate (remux durations can be provisional).
#[cfg(all(feature = "player", target_os = "windows"))]
fn held_frame_eof(start_seen: bool, file_loaded: bool, reached: bool, seeking: bool) -> bool {
    start_seen && file_loaded && reached && !seeking
}

// mpv gave up on the file (could not open it, or the decoder died mid-play). Before this
// was read, that end-file fell through to "startup timed out" or "stalled while
// buffering" three seconds later — a wrong reason in the server log every time.
#[cfg(all(feature = "player", target_os = "windows"))]
fn current_file_failed(start_seen: bool, reason: libmpv2::EndFileReason) -> bool {
    start_seen && reason == libmpv2::mpv_end_file_reason::Error
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn drain_session_events(mpv: &libmpv2::Mpv, session: &mut NativeSession) -> (bool, Option<String>) {
    let mut eof = false;
    let mut error = None;
    while let Some(event) = mpv.wait_event(0.0) {
        match event {
            Ok(libmpv2::events::Event::StartFile) => {
                eof = false;
                session.start_seen = true;
                session.file_loaded = false;
                session.playback_restarted = false;
                session.video_reconfigured = false;
                session.subtitle_attached = session.subtitle.is_off() && !session.file_subtitles_active;
                session.audio_description_checked = false;
            }
            Ok(libmpv2::events::Event::FileLoaded) if session.start_seen => {
                session.file_loaded = true;
            }
            Ok(libmpv2::events::Event::PlaybackRestart) if session.file_loaded => {
                session.playback_restarted = true;
            }
            Ok(libmpv2::events::Event::VideoReconfig) if session.file_loaded => {
                session.video_reconfigured = true;
            }
            Ok(libmpv2::events::Event::EndFile(reason)) => {
                if current_file_eof(session.start_seen, session.file_loaded, reason) {
                    eof = true;
                } else if current_file_failed(session.start_seen, reason) {
                    error = Some(if session.file_loaded {
                        "mpv stopped the file with an error after it had loaded (decoder or stream failure)".to_string()
                    } else {
                        "mpv could not open the stream (end-file: error)".to_string()
                    });
                }
            }
            Err(event_error) if session.start_seen => {
                error = Some(redact_url_query(&event_error.to_string()));
            }
            Ok(libmpv2::events::Event::LogMessage { prefix, level, text, .. }) => {
                mpv_log_line(&format!("[{level}] {prefix}: {text}"));
            }
            _ => {}
        }
    }
    (eof, error)
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn tick_session(
    app: &tauri::AppHandle,
    mpv: &libmpv2::Mpv,
    session: &mut NativeSession,
    shared: &Arc<Mutex<PlayerUiState>>,
) {
    if session.ended || session.error_sent {
        return;
    }
    let (eof, event_error) = drain_session_events(mpv, session);
    if let Some(error) = event_error {
        // HLS that 200s with no playable child (relative URIs, CDN blocked on this PC)
        // is MPV_ERROR_NOTHING_TO_PLAY / Raw(-16). The browser remux already works;
        // walk that same-origin fallback instead of stopping on the first native miss.
        if session.mode == SessionMode::Live && try_live_fallback(mpv, session) {
            publish_ui(app, shared, session.ui.clone());
            return;
        }
        notify_error(app, session, &format!("native media error: {error}"));
        publish_ui(app, shared, session.ui.clone());
        return;
    }
    let raw_pos_opt = property::<f64>(mpv, "time-pos");
    let raw_position = raw_pos_opt.unwrap_or(session.last_raw_pos);
    let raw_duration = property::<f64>(mpv, "duration").unwrap_or(0.0);
    let mut paused = property::<bool>(mpv, "pause").unwrap_or(!session.requested_playing);
    // The viewer pressed Pause. mpv clears that when the cache fills or the
    // pipe goes quiet, so the movie started again after a few minutes.
    if session.ready && !session.requested_playing && !paused {
        let _ = mpv.set_property("pause", true);
        paused = true;
    }
    let buffering = property::<bool>(mpv, "paused-for-cache").unwrap_or(false);
    let idle = property::<bool>(mpv, "idle-active").unwrap_or(false);
    let configured = property::<bool>(mpv, "vo-configured").unwrap_or(false);
    let width = property::<i64>(mpv, "video-out-params/w").unwrap_or(0);
    let height = property::<i64>(mpv, "video-out-params/h").unwrap_or(0);

    let now = Instant::now();
    // Do not overwrite the resume position with 0.0 while the new file is still opening/seeking
    // or while waiting for a server-seek percent-resume replacement.
    let holding_percent_seek = session.percent_resume_remounting
        || session
            .pending_percent_seek_target
            .is_some_and(|target| {
                let disp = session.display_position(raw_position.max(0.0));
                disp < (target - 5.0).max(0.0)
                    && now.duration_since(session.loaded_at) < Duration::from_secs(6)
            });
    if session.pending_percent_seek_target.is_some() && !holding_percent_seek {
        session.pending_percent_seek_target = None;
    }
    if !holding_percent_seek {
        if session.file_loaded || raw_pos_opt.is_some_and(|p| p > 0.0) {
            session.last_raw_pos = raw_position.max(0.0);
            session.last_position = session.display_position(session.last_raw_pos).max(0.0);
        }
    }
    session.last_duration = session.display_duration(raw_duration).max(0.0);
    session.ui.pos = session.last_position;
    session.ui.duration = session.last_duration;
    session.ui.paused = paused;
    session.ui.playing = !paused && !buffering && session.ready;
    session.ui.buffering = buffering || !session.ready;

    if !session.ready
        && !session.percent_resume_remounting
        && session.pending_percent_seek_target.is_none()
        && session.file_loaded
        && (session.playback_restarted
            || session.video_reconfigured
            || configured
            || width > 0
            || height > 0
            || raw_position > 0.0)
    {
        if let Some((target, dur)) = session.take_percent_resume_target() {
            if target > 1.0 {
                if session.server_seek() {
                    session.percent_resume_remounting = true;
                    session.loaded_at = now;
                    session.last_position = target;
                    session.ui.pos = target;
                    session.ui.buffering = true;
                    session.ui.message = "Resuming".into();
                    let _ = mpv.set_property("pause", true);
                    eval_callback(
                        app,
                        "__tvNativeVideoSeek",
                        vec![
                            json!(target),
                            json!(dur),
                            json!(false),
                            json!(session.token),
                            json!(true),
                        ],
                    );
                    publish_ui(app, shared, session.ui.clone());
                    return;
                }
                let target_string = format!("{target:.3}");
                let _ = mpv.command("seek", &[target_string.as_str(), "absolute+keyframes"]);
                session.pending_percent_seek_target = Some(target);
                session.loaded_at = now;
                session.last_position = target;
                session.ui.pos = target;
                return;
            }
        }
        session.ready = true;
        session.ready_at = Some(Instant::now());
        session.ui.playing = !paused && !buffering;
        session.ui.buffering = false;
        session.ui.event_type = if session.ui.playing {
            "playing".into()
        } else {
            "ready".into()
        };
        if session.mode == SessionMode::Vod {
            eval_callback(
                app,
                "__tvNativeVideoReady",
                vec![
                    json!(session.last_position),
                    json!(session.last_duration),
                    json!(session.token),
                ],
            );
        } else {
            eval_callback(app, "__tvNativeLiveReady", Vec::new());
        }
        publish_ui(app, shared, session.ui.clone());
    }

    // Attach subtitles AFTER session.ready publishes playing/ready so a slow Wyzie/OpenSubtitles
    // fetch inside mpv's synchronous `sub-add` command can never hold up dismissing the loader.
    if session.ready && session.file_loaded && !session.subtitle_attached {
        session.subtitle_attached = true;
        session.side_sub_reloads = 0;
        session.last_side_sub_reload = Some(now);
        if apply_subtitle(mpv, &session.subtitle, session.subtitle_stream_offset()).is_err() {
            if session.subtitle.file.is_some() {
                eval_callback_with_sub_seq(
                    app,
                    "__tvNativeFileSubtitleFailed",
                    Some(session.subtitle_seq),
                    vec![json!(session.subtitle.rel), json!("track not found or did not match"), json!(session.token)],
                );
            }
            session.ui.subtitle_rel.clear();
            session.ui.subtitle_label.clear();
            publish_ui(app, shared, session.ui.clone());
        }
    }

    // Periodically reload growing `/api/filesub/` side-file subtitles (remux/transcode live demux)
    // so newly extracted cues appear during playback without stalling the actor thread.
    if session.ready
        && session.file_loaded
        && session.subtitle_attached
        && !paused
        && session.subtitle.file.is_none()
        && session.subtitle.url.contains("/api/filesub/")
        && session.side_sub_reloads < 15
        && session
            .last_side_sub_reload
            .is_none_or(|at| now.duration_since(at) >= Duration::from_secs(8))
    {
        session.last_side_sub_reload = Some(now);
        session.side_sub_reloads += 1;
        let _ = mpv.command("sub-reload", &[]);
    }

    if session.ready
        && !session.health_checked
        && !paused
        && !buffering
        && session.ready_at.is_some_and(|at| now.duration_since(at) >= PLAYBACK_HEALTH_DELAY)
    {
        session.health_checked = true;
        mpv_log_line(&playback_setup_line(mpv));
        if let Some(issue) = probe_playback_health(mpv) {
            // The web page logs this as a playback issue (server log + Activity), like Android's.
            eval_callback(
                app,
                "__tvPlaybackIssue",
                vec![json!("native"), json!(issue), json!(session.last_position)],
            );
            mpv_log_line(&format!("[health] {issue}"));
        }
    }

    let held_eof = session.ready && session.requested_playing && {
        let reached = property::<bool>(mpv, "eof-reached").unwrap_or(false);
        held_frame_eof(
            session.start_seen,
            session.file_loaded,
            reached,
            reached && property::<bool>(mpv, "seeking").unwrap_or(false),
        )
    };
    if (eof || held_eof) && session.ready && session.requested_playing {
        flush_progress(app, Some(session));
        if session.mode == SessionMode::Vod {
            session.ended = true;
            session.ui.event_type = "ended".into();
            session.ui.playing = false;
            session.ui.buffering = false;
            // Keep the real clock. Forcing pos=duration made a mid-title remux EOF
            // look like the title was finished.
            eval_callback(
                app,
                "__tvNativeVideoEnded",
                vec![
                    json!(session.last_position),
                    json!(session.last_duration),
                    json!(session.token),
                ],
            );
            publish_ui(app, shared, session.ui.clone());
        } else if session.is_catchup {
            // Natural archive completion: mark ended so actor_loop calls close_session()
            // (which stops mpv, restores the visible catalog window BEFORE __tvNativeLiveClosed,
            // and never restarts or triggers live fallback).
            session.ended = true;
            session.ui.event_type = "ended".into();
            session.ui.playing = false;
            session.ui.buffering = false;
            publish_ui(app, shared, session.ui.clone());
        } else if !try_live_fallback(mpv, session) {
            notify_error(app, session, "live stream ended");
            publish_ui(app, shared, session.ui.clone());
        } else {
            publish_ui(app, shared, session.ui.clone());
        }
        return;
    }

    if buffering {
        session.buffering_since.get_or_insert(now);
    } else {
        session.buffering_since = None;
    }

    if !session.ready {
        let timeout = if session.mode == SessionMode::Live {
            LIVE_STARTUP_TIMEOUT
        } else {
            VOD_STARTUP_TIMEOUT
        };
        if now.duration_since(session.loaded_at) >= timeout
            || (session.start_seen
                && idle
                && now.duration_since(session.loaded_at) > Duration::from_secs(3))
        {
            if session.mode == SessionMode::Live && try_live_fallback(mpv, session) {
                publish_ui(app, shared, session.ui.clone());
                return;
            }
            notify_error(app, session, "native player startup timed out");
            publish_ui(app, shared, session.ui.clone());
            return;
        }
    } else if !session.requested_playing {
        session.buffering_since = None;
    } else if let Some(since) = session.buffering_since {
        let timeout = if session.mode == SessionMode::Live {
            LIVE_REBUFFER_TIMEOUT
        } else {
            VOD_REBUFFER_TIMEOUT
        };
        if now.duration_since(since) >= timeout {
            if session.mode == SessionMode::Live && try_live_fallback(mpv, session) {
                publish_ui(app, shared, session.ui.clone());
                return;
            }
            notify_error(app, session, "native playback stalled while buffering");
            publish_ui(app, shared, session.ui.clone());
            return;
        }
    }

    if session.last_paused != Some(paused) && session.ready {
        session.last_paused = Some(paused);
        session.ui.event_type = if paused {
            "paused".into()
        } else {
            "playing".into()
        };
        if session.mode == SessionMode::Vod {
            eval_callback(
                app,
                if paused {
                    "__tvNativeVideoPaused"
                } else {
                    "__tvNativeVideoPlaying"
                },
                vec![
                    json!(session.last_position),
                    json!(session.last_duration),
                    json!(session.token),
                ],
            );
        }
        publish_ui(app, shared, session.ui.clone());
    }

    let mut needs_publish = false;
    if session.ready && now.duration_since(session.last_progress) >= Duration::from_secs(1) {
        session.last_progress = now;
        session.ui.event_type = "progress".into();
        if session.mode == SessionMode::Vod {
            eval_callback(
                app,
                "__tvNativeVideoProgress",
                vec![
                    json!(session.last_position),
                    json!(session.last_duration),
                    json!(session.token),
                ],
            );
        }
        needs_publish = true;
    }
    if now.duration_since(session.last_stats) >= Duration::from_secs(2) {
        session.last_stats = now;
        update_stats(mpv, session);
        let stats = stats_value(&session.ui);
        eval_callback(
            app,
            "__tvNativeVideoStats",
            vec![stats, json!(session.token)],
        );
        needs_publish = true;
    }
    if needs_publish {
        publish_ui(app, shared, session.ui.clone());
    }
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn update_stats(mpv: &libmpv2::Mpv, session: &mut NativeSession) {
    session.ui.buffered = property::<f64>(mpv, "demuxer-cache-duration")
        .unwrap_or(0.0)
        .max(0.0);
    session.ui.volume = property::<f64>(mpv, "volume").unwrap_or(session.ui.volume);
    session.ui.muted = property::<bool>(mpv, "mute").unwrap_or(false);
    session.ui.hwdec = property::<String>(mpv, "hwdec-current").unwrap_or_default();
    let normalized = session.ui.hwdec.to_ascii_lowercase();
    session.ui.hwdec_active = !normalized.is_empty()
        && !matches!(normalized.as_str(), "no" | "none" | "software" | "disabled");
    session.ui.video_codec = property::<String>(mpv, "video-codec").unwrap_or_default();
    session.ui.audio_codec = property::<String>(mpv, "audio-codec-name").unwrap_or_default();
    if !session.ui.server_audio_tracks || session.ui.audio_label.is_empty() {
        session.ui.audio_label = property::<String>(mpv, "audio-codec-name").unwrap_or_default();
    }
    update_audio_tracks(mpv, &mut session.ui);
    maybe_leave_audio_description(mpv, session);
    session.ui.width = property::<i64>(mpv, "video-out-params/w").unwrap_or(0);
    session.ui.height = property::<i64>(mpv, "video-out-params/h").unwrap_or(0);
    session.ui.fps = property::<f64>(mpv, "estimated-vf-fps").unwrap_or(0.0);
    session.ui.dropped_frames = property::<i64>(mpv, "decoder-frame-drop-count").unwrap_or(0);
    session.ui.bitrate = property::<i64>(mpv, "cache-speed")
        .unwrap_or(0)
        .saturating_mul(8);
}

// Audio Description (a narrator describing the picture) is never the start track (brief 121). Same
// words as isAudioDescriptionTrack in server/transcode.js: "English - Audio Description",
// "Descriptive", "Described Video", "Visually Impaired", "DVS", or "AD" as its own word (not "Ad-free").
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn audio_description_title(title: &str) -> bool {
    let lower = title.to_ascii_lowercase();
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    for (i, word) in words.iter().enumerate() {
        let next = words.get(i + 1).copied().unwrap_or("");
        let hit = match *word {
            "audio" => matches!(next, "description" | "described" | "descriptive"),
            "audiodescription" | "audiodescribed" | "audiodescriptive" | "descriptive" | "dvs" => true,
            "described" => next == "video",
            "visual" | "visually" => next == "impaired",
            _ => false,
        };
        if hit {
            return true;
        }
    }
    lower
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
        .any(|w| w == "ad")
}

#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
#[derive(Clone, Debug)]
struct AudioTrackPick {
    id: String,
    lang: String,
    title: String,
    visual_impaired: bool,
    selected: bool,
    channels: i64,
}

#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn audio_track_is_description(track: &AudioTrackPick) -> bool {
    track.visual_impaired || audio_description_title(&track.title)
}

#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn audio_lang_key(raw: &str) -> String {
    let lang = raw.trim().to_ascii_lowercase();
    if lang == "und" {
        String::new()
    } else {
        lang
    }
}

// When mpv started on an Audio Description track: the id of the normal track in the same language to
// play instead (the most channels; the first on a tie). None when the start track is normal, nothing
// is selected, or Audio Description is the only track in that language.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn normal_audio_instead(tracks: &[AudioTrackPick]) -> Option<String> {
    let current = tracks.iter().find(|t| t.selected)?;
    if !audio_track_is_description(current) {
        return None;
    }
    let want = audio_lang_key(&current.lang);
    let mut best: Option<&AudioTrackPick> = None;
    for track in tracks {
        if track.selected || audio_track_is_description(track) || audio_lang_key(&track.lang) != want {
            continue;
        }
        if best.map_or(true, |b| track.channels > b.channels) {
            best = Some(track);
        }
    }
    best.map(|t| t.id.clone())
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn maybe_leave_audio_description(mpv: &libmpv2::Mpv, session: &mut NativeSession) {
    if session.audio_description_checked || session.user_picked_audio || !session.file_loaded {
        return;
    }
    let count = property::<i64>(mpv, "track-list/count")
        .unwrap_or(0)
        .clamp(0, 64);
    let mut tracks = Vec::new();
    for index in 0..count {
        let prefix = format!("track-list/{index}");
        if property::<String>(mpv, &format!("{prefix}/type")).as_deref() != Some("audio") {
            continue;
        }
        tracks.push(AudioTrackPick {
            id: property::<i64>(mpv, &format!("{prefix}/id"))
                .unwrap_or(index)
                .to_string(),
            lang: property::<String>(mpv, &format!("{prefix}/lang")).unwrap_or_default(),
            title: property::<String>(mpv, &format!("{prefix}/title")).unwrap_or_default(),
            // mpv reads the Matroska FlagVisualImpaired into this field.
            visual_impaired: property::<bool>(mpv, &format!("{prefix}/visual-impaired"))
                .unwrap_or(false),
            selected: property::<bool>(mpv, &format!("{prefix}/selected")).unwrap_or(false),
            channels: property::<i64>(mpv, &format!("{prefix}/demux-channel-count")).unwrap_or(0),
        });
    }
    if !tracks.iter().any(|t| t.selected) {
        return; // mpv has not chosen yet; look again on the next tick
    }
    session.audio_description_checked = true;
    if let Some(id) = normal_audio_instead(&tracks) {
        if let Ok(track_id) = id.parse::<i64>() {
            if mpv.set_property("aid", track_id).is_ok() {
                session.ui.audio_id = id;
                if !session.should_preserve_server_audio_tracks() {
        update_audio_tracks(mpv, &mut session.ui);
    }
            }
        }
    }
}

// Matroska keeps ISO 639-2 codes (some bibliographic); compare both forms, unknown matches anything.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn audio_row_lang_key(lang: &str) -> String {
    let l = lang.trim().to_ascii_lowercase();
    let l = l.split('-').next().unwrap_or("").to_string();
    let mapped = match l.as_str() {
        "" | "und" | "mul" | "zxx" => "",
        "en" => "eng", "fr" | "fre" => "fra", "de" | "ger" => "deu", "es" => "spa", "it" => "ita",
        "ja" => "jpn", "ko" => "kor", "zh" | "chi" => "zho", "ru" => "rus", "pt" => "por",
        "nl" | "dut" => "nld", "sv" => "swe", "no" => "nor", "da" => "dan", "fi" => "fin",
        "pl" => "pol", "tr" => "tur", "ar" => "ara", "he" => "heb", "hi" => "hin",
        "fa" | "per" => "fas", "cs" | "cze" => "ces", "el" | "gre" => "ell", "hu" => "hun",
        "th" => "tha", "ro" | "rum" => "ron", "sk" | "slo" => "slk",
        other => other,
    };
    mapped.to_string()
}

// Brief 137 step 3: pair the web's probe rows with mpv's audio tracks in file order. Every track
// must line up on language and channel count, or none is relabelled and mpv's own labels stay.
#[cfg_attr(not(all(feature = "player", target_os = "windows")), allow(dead_code))]
fn paired_audio_row_labels(rows: &[Value], tracks: &[Value]) -> Option<Vec<String>> {
    if rows.is_empty() || rows.len() != tracks.len() {
        return None;
    }
    let mut labels = Vec::with_capacity(rows.len());
    for (row, track) in rows.iter().zip(tracks) {
        let label = row.get("label").and_then(Value::as_str).unwrap_or("").trim();
        if label.is_empty() || label.chars().count() > 160 {
            return None;
        }
        let row_lang = audio_row_lang_key(row.get("lang").and_then(Value::as_str).unwrap_or(""));
        let track_lang = audio_row_lang_key(track.get("lang").and_then(Value::as_str).unwrap_or(""));
        if !row_lang.is_empty() && !track_lang.is_empty() && row_lang != track_lang {
            return None;
        }
        let row_ch = row.get("channels").and_then(Value::as_i64).unwrap_or(0);
        let track_ch = track.get("channels").and_then(Value::as_i64).unwrap_or(0);
        if row_ch > 0 && track_ch > 0 && row_ch != track_ch {
            return None;
        }
        labels.push(label.to_string());
    }
    Some(labels)
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn update_audio_tracks(mpv: &libmpv2::Mpv, ui: &mut PlayerUiState) {
    if ui.server_audio_tracks && ui.audio_tracks.len() > 1 {
        return;
    }
    let previous = ui.audio_id.clone();
    let count = property::<i64>(mpv, "track-list/count")
        .unwrap_or(0)
        .clamp(0, 64);
    let mut tracks = Vec::new();
    let mut active = String::new();
    for index in 0..count {
        let prefix = format!("track-list/{index}");
        if property::<String>(mpv, &format!("{prefix}/type")).as_deref() != Some("audio") {
            continue;
        }
        let id = property::<i64>(mpv, &format!("{prefix}/id"))
            .unwrap_or(index)
            .to_string();
        let lang = property::<String>(mpv, &format!("{prefix}/lang")).unwrap_or_default();
        let title = property::<String>(mpv, &format!("{prefix}/title")).unwrap_or_default();
        let codec = property::<String>(mpv, &format!("{prefix}/codec")).unwrap_or_default();
        let channels = property::<i64>(mpv, &format!("{prefix}/demux-channel-count")).unwrap_or(0);
        let selected = property::<bool>(mpv, &format!("{prefix}/selected")).unwrap_or(false);
        if selected {
            active = id.clone();
            ui.audio_label = if !title.is_empty() {
                title.clone()
            } else if !lang.is_empty() {
                lang.to_ascii_uppercase()
            } else {
                codec.clone()
            };
        }
        tracks.push(json!({
            "id": id,
            "label": if !title.is_empty() {
                title
            } else if !lang.is_empty() {
                lang.to_ascii_uppercase()
            } else if !codec.is_empty() {
                codec.clone()
            } else {
                format!("Audio {}", tracks.len() + 1)
            },
            "lang": lang,
            "codec": codec,
            "channels": channels,
            "selected": selected
        }));
    }
    if let Some(labels) = paired_audio_row_labels(&ui.audio_rows, &tracks) {
        for (track, label) in tracks.iter_mut().zip(labels) {
            track["label"] = Value::String(label.clone());
            if track.get("id").and_then(Value::as_str) == Some(active.as_str()) && !active.is_empty() {
                ui.audio_label = label;
            }
        }
    }
    let mut resolved = if active.is_empty() {
        property::<String>(mpv, "aid")
            .filter(|value| !matches!(value.as_str(), "auto" | "no"))
            .or_else(|| property::<i64>(mpv, "aid").map(|value| value.to_string()))
            .unwrap_or_default()
    } else {
        active
    };
    if resolved.is_empty()
        && tracks
            .iter()
            .any(|track| track.get("id").and_then(Value::as_str) == Some(previous.as_str()))
    {
        // Some output-less sessions (for example a locked Windows desktop in automated QA) do
        // not expose a selected flag even after mpv accepts `set aid`. Keep the accepted track
        // visible instead of making the audio menu immediately lose its selection.
        resolved = previous;
    }
    if let Some(track) = tracks
        .iter()
        .find(|track| track.get("id").and_then(Value::as_str) == Some(resolved.as_str()))
    {
        if let Some(label) = track.get("label").and_then(Value::as_str) {
            ui.audio_label = label.to_string();
        }
        if ui.audio_codec.is_empty() {
            if let Some(codec) = track.get("codec").and_then(Value::as_str) {
                ui.audio_codec = codec.to_string();
            }
        }
    }
    ui.audio_tracks = tracks;
    ui.audio_id = resolved;
}

fn stats_value(ui: &PlayerUiState) -> Value {
    json!({
        "player": "libmpv",
        "path": if ui.is_live { "live" } else { "native" },
        "quality": if ui.transcode_height > 0 { format!("{}p", ui.transcode_height) } else { ui.quality_label.clone() },
        "size": ui.source_size,
        "video": ui.video_codec,
        "audio": ui.audio_codec,
        "audioId": ui.audio_id,
        "audioLabel": ui.audio_label,
        "audioTracks": ui.audio_tracks,
        "message": ui.message,
        "bufferedSec": ui.buffered,
        "bandwidth": ui.bitrate,
        "hwdec": ui.hwdec,
        "hwdecActive": ui.hwdec_active,
        "width": ui.width,
        "height": ui.height,
        "fps": ui.fps,
        "droppedFrames": ui.dropped_frames
    })
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn flush_progress(app: &tauri::AppHandle, session: Option<&mut NativeSession>) {
    let Some(session) = session else { return };
    if session.mode == SessionMode::Vod && session.token > 0 {
        eval_callback(
            app,
            "__tvNativeVideoProgress",
            vec![
                json!(session.last_position),
                json!(session.last_duration),
                json!(session.token),
            ],
        );
    }
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn notify_error(app: &tauri::AppHandle, session: &mut NativeSession, message: &str) {
    if session.error_sent {
        return;
    }
    session.error_sent = true;
    session.ui.event_type = "error".into();
    session.ui.playing = false;
    session.ui.buffering = false;
    let message = redact_url_query(message);
    session.ui.message = message.clone();
    if session.mode == SessionMode::Vod {
        eval_callback(
            app,
            "__tvNativeVideoError",
            vec![
                json!(message),
                json!(session.last_position),
                json!(session.last_duration),
                json!(session.token),
            ],
        );
    } else {
        live_error(app, session.windows_live_id, &message);
    }
}

fn should_close_catchup_after_eof(session: &NativeSession) -> bool {
    session.mode == SessionMode::Live && session.is_catchup && session.ended
}

fn live_fallback_allowed(mode: SessionMode) -> bool {
    mode == SessionMode::Live
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn try_live_fallback(mpv: &libmpv2::Mpv, session: &mut NativeSession) -> bool {
    if !live_fallback_allowed(session.mode) {
        return false;
    }
    while session.candidate_index + 1 < session.candidates.len() {
        session.candidate_index += 1;
        session.ui.event_type = "loading".into();
        session.ui.buffering = true;
        session.ui.message = format!(
            "Trying live fallback {} of {}",
            session.candidate_index,
            session.candidates.len() - 1
        );
        if load_session(mpv, session).is_ok() {
            return true;
        }
    }
    false
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn start_cast_to_device(
    app: &tauri::AppHandle,
    mpv: &libmpv2::Mpv,
    session: &mut NativeSession,
    host: String,
    port: u16,
    name: String,
    server: String,
    cast_stop: &Arc<Mutex<Option<Arc<AtomicBool>>>>,
    cmd_tx: &Sender<PlayerCommand>,
) {
    if session.mode == SessionMode::Live {
        eval_player_toast(app, "Cast is for movies and TV shows");
        return;
    }
    let Some(candidate) = session.candidates.get(session.candidate_index) else {
        eval_player_toast(app, "Nothing is playing");
        return;
    };
    if server.is_empty() {
        eval_player_toast(app, "No Triboon server is configured");
        return;
    }
    let (source_url, current_time) = cast::preferred_cast_source(
        &candidate.url,
        &session.remux_url,
        &session.transcode_url,
        session.last_position,
    );
    let title = session.ui.title.clone();
    let subtitle = session.ui.episode_label.clone();
    let duration = session.last_duration.max(0.0);
    session.requested_playing = false;
    let _ = mpv.set_property("pause", true);
    flush_progress(app, Some(session));
    eval_player_toast(app, &format!("Connecting to {name}…"));
    let stop = replace_cast_stop(cast_stop);
    let app = app.clone();
    let cmd_tx = cmd_tx.clone();
    thread::Builder::new()
        .name("triboon-cast-session".into())
        .spawn(move || {
            let hints = cast::cast_server_hints(&server);
            if stop.load(Ordering::SeqCst) {
                return;
            }
            let url = match cast::media_url_for_receiver(&source_url, &server, &hints.lan_origin) {
                Ok(url) => url,
                Err(error) => {
                    eval_player_toast(&app, &error);
                    let _ = cmd_tx.send(PlayerCommand::Control(ControlAction::Play));
                    return;
                }
            };
            let media = cast::CastMedia {
                url,
                title,
                subtitle,
                current_time,
                duration,
            };
            let result = cast::run_session(
                &host,
                port,
                &name,
                &media,
                &hints.app_id,
                Arc::clone(&stop),
                {
                    let app = app.clone();
                    move |status| {
                        eval_callback(&app, "__tvCast", vec![status.to_json()]);
                    }
                },
            );
            match result {
                Ok(()) => {
                    if !stop.load(Ordering::SeqCst) {
                        eval_callback(&app, "__tvCast", vec![json!({ "connected": false })]);
                    }
                }
                Err(error) => {
                    eval_player_toast(&app, &error);
                    let _ = cmd_tx.send(PlayerCommand::Control(ControlAction::Play));
                }
            }
        })
        .ok();
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn handle_control(
    app: &tauri::AppHandle,
    mpv: &libmpv2::Mpv,
    session: &mut Option<NativeSession>,
    action: ControlAction,
    shared: &Arc<Mutex<PlayerUiState>>,
    cast_stop: &Arc<Mutex<Option<Arc<AtomicBool>>>>,
    cmd_tx: &Sender<PlayerCommand>,
) -> bool {
    if matches!(action, ControlAction::RequestState) {
        publish_current_ui(app, shared);
        return false;
    }
    if matches!(action, ControlAction::Close) {
        close_session(app, mpv, session, true, shared);
        return false;
    }
    let Some(active) = session.as_mut() else {
        return false;
    };
    match action {
        ControlAction::Play => {
            active.requested_playing = true;
            let _ = mpv.set_property("pause", false);
        }
        ControlAction::Pause => {
            flush_progress(app, Some(active));
            active.requested_playing = false;
            let _ = mpv.set_property("pause", true);
        }
        ControlAction::Toggle => {
            let paused = property::<bool>(mpv, "pause").unwrap_or(false);
            if !paused {
                flush_progress(app, Some(active));
            }
            active.requested_playing = paused;
            let _ = mpv.set_property("pause", !paused);
        }
        ControlAction::SeekAbsolute(target) => {
            active.start_fraction = 0.0;
            request_seek(app, mpv, active, target, false, false);
        }
        ControlAction::SeekRelative(delta) => {
            active.start_fraction = 0.0;
            let target =
                (active.last_position + delta)
                    .max(0.0)
                    .min(if active.last_duration > 0.0 {
                        active.last_duration
                    } else {
                        MAX_PLAYBACK_SECONDS
                    });
            if active.server_seek() {
                request_seek(app, mpv, active, target, false, false);
            } else {
                flush_progress(app, Some(active));
                let delta_string = format!("{delta:.3}");
                let _ = mpv.command("seek", &[delta_string.as_str(), "relative+keyframes"]);
                active.last_position = target;
                active.ui.pos = target;
            }
        }
        ControlAction::Next => eval_callback(
            app,
            "__tvNativeVideoNext",
            vec![
                json!(active.last_position),
                json!(active.last_duration),
                json!(active.token),
            ],
        ),
        ControlAction::UpNextDismiss => eval_callback(app, "__upNextDismissNative", vec![]),
        ControlAction::Quality(quality) => eval_callback(
            app,
            "__tvNativeVideoQuality",
            vec![
                json!(quality),
                json!(active.last_position),
                json!(active.last_duration),
                json!(active.token),
            ],
        ),
        ControlAction::Episode(index) => eval_callback(
            app,
            "__tvNativeEpisodeSelect",
            vec![
                json!(index),
                json!(active.last_position),
                json!(active.last_duration),
                json!(active.token),
            ],
        ),
        ControlAction::Subtitle(subtitle) => {
            let rel = subtitle.rel.clone();
            if subtitle.is_off() {
                active.subtitle_seq = active.subtitle_seq.saturating_add(1);
                let sub_seq = active.subtitle_seq;
                let _ = mpv.set_property("sid", "no");
                active.subtitle = SubtitleRequest {
                    rel: String::new(),
                    url: String::new(),
                    lang: String::new(),
                    label: String::new(),
                    shift: 0.0,
                    size: "M".into(),
                    startup: false,
                    file: None,
                };
                active.ui.subtitle_rel = String::new();
                active.ui.subtitle_label = String::new();
                eval_callback_with_sub_seq(
                    app,
                    "__tvNativeSubtitleSelect",
                    Some(sub_seq),
                    vec![
                        json!(rel),
                        json!(active.last_position),
                        json!(active.last_duration),
                        json!(active.token),
                    ],
                );
            } else {
                active.subtitle_seq = active.subtitle_seq.saturating_add(1);
                let sub_seq = active.subtitle_seq;
                if subtitle.file.is_some() {
                    // Notify JS selection BEFORE attempting embedded file-subtitle apply so a synchronous
                    // failure matches `p.subTrack === rel` and triggers online fallback cleanly (8th Audit P1 + Round 10 #4).
                    eval_callback_with_sub_seq(
                        app,
                        "__tvNativeSubtitleSelect",
                        Some(sub_seq),
                        vec![
                            json!(rel),
                            json!(active.last_position),
                            json!(active.last_duration),
                            json!(active.token),
                        ],
                    );
                    if apply_subtitle(mpv, &subtitle, active.subtitle_stream_offset()).is_err() {
                        let _ = mpv.set_property("sid", "no");
                        let keep_size = active.subtitle.size.clone();
                        active.subtitle = SubtitleRequest {
                            rel: String::new(),
                            url: String::new(),
                            lang: String::new(),
                            label: String::new(),
                            shift: 0.0,
                            size: keep_size,
                            startup: false,
                            file: None,
                        };
                        active.ui.subtitle_rel = String::new();
                        active.ui.subtitle_label = String::new();
                        eval_callback_with_sub_seq(
                            app,
                            "__tvNativeFileSubtitleFailed",
                            Some(sub_seq),
                            vec![json!(subtitle.rel), json!("track not found or did not match"), json!(active.token)],
                        );
                    } else {
                        active.subtitle = subtitle.clone();
                        active.ui.subtitle_rel = rel.clone();
                        active.ui.subtitle_label = if rel.is_empty() {
                            String::new()
                        } else {
                            subtitle.label
                        };
                    }
                } else {
                    // External/online or side-file subtitle: verify `apply_subtitle` succeeds BEFORE
                    // recording it as active or notifying JS, so a failed `sub-add` never records a
                    // broken choice as succeeded (9th Audit #8).
                    match apply_subtitle(mpv, &subtitle, active.subtitle_stream_offset()) {
                        Ok(()) => {
                            active.subtitle = subtitle.clone();
                            active.ui.subtitle_rel = rel.clone();
                            active.ui.subtitle_label = if rel.is_empty() {
                                String::new()
                            } else {
                                subtitle.label
                            };
                            eval_callback_with_sub_seq(
                                app,
                                "__tvNativeSubtitleSelect",
                                Some(sub_seq),
                                vec![
                                    json!(rel),
                                    json!(active.last_position),
                                    json!(active.last_duration),
                                    json!(active.token),
                                ],
                            );
                        }
                        Err(err) => {
                            if rel.starts_with("fs:") || subtitle.url.contains("/api/filesub/") {
                                let _ = mpv.set_property("sid", "no");
                                let keep_size = active.subtitle.size.clone();
                                active.subtitle = SubtitleRequest {
                                    rel: String::new(),
                                    url: String::new(),
                                    lang: String::new(),
                                    label: String::new(),
                                    shift: 0.0,
                                    size: keep_size,
                                    startup: false,
                                    file: None,
                                };
                                active.ui.subtitle_rel = String::new();
                                active.ui.subtitle_label = String::new();
                                eval_callback_with_sub_seq(
                                    app,
                                    "__tvNativeSubtitleSelect",
                                    Some(sub_seq),
                                    vec![
                                        json!(rel),
                                        json!(active.last_position),
                                        json!(active.last_duration),
                                        json!(active.token),
                                    ],
                                );
                                eval_callback_with_sub_seq(
                                    app,
                                    "__tvNativeFileSubtitleFailed",
                                    Some(sub_seq),
                                    vec![json!(subtitle.rel), json!(err), json!(active.token)],
                                );
                            } else {
                                active.ui.message = err;
                            }
                        }
                    }
                }
            }
        }
        ControlAction::SubtitleShowAll => eval_callback(
            app,
            "__tvNativeSubtitleShowAll",
            vec![
                json!(active.last_position),
                json!(active.last_duration),
                json!(active.token),
            ],
        ),
        // Brief 137 step 6: the web switches to the picked release at the live second.
        ControlAction::OtherVersion(key) => eval_callback(
            app,
            "__tvNativeOtherVersion",
            vec![
                json!(key),
                json!(active.last_position),
                json!(active.last_duration),
                json!(active.token),
            ],
        ),
        ControlAction::SubtitleVersions(lang) => eval_callback(
            app,
            "__tvNativeSubtitleVersions",
            vec![
                json!(lang),
                json!(active.last_position),
                json!(active.last_duration),
                json!(active.token),
            ],
        ),
        ControlAction::SubtitleShift(shift) => {
            let _ = mpv.set_property(
                "sub-delay",
                subtitle_delay(shift, active.subtitle_stream_offset()),
            );
            active.subtitle.shift = shift;
            eval_callback(
                app,
                "__tvNativeSubtitleShift",
                vec![json!(shift), json!(active.token)],
            );
        }
        ControlAction::Audio(id) => {
            active.user_picked_audio = true;
            if let Some(web_idx) = id.strip_prefix("web:").and_then(|s| s.parse::<i64>().ok()) {
                active.ui.audio_id = id;
                eval_callback(
                    app,
                    "__tvNativeVideoAudio",
                    vec![
                        json!(web_idx),
                        json!(active.last_position),
                        json!(active.last_duration),
                        json!(active.token),
                    ],
                );
            } else if let Ok(track_id) = id.parse::<i64>() {
                match mpv.set_property("aid", track_id) {
                    Ok(()) => {
                        active.ui.audio_id = id;
                        update_audio_tracks(mpv, &mut active.ui);
                    }
                    Err(error) => {
                        active.ui.message = format!("Could not switch audio tracks: {error}")
                    }
                }
            }
        }
        ControlAction::Volume(volume) => {
            let _ = mpv.set_property("volume", volume);
            let muted = volume <= 0.0;
            let _ = mpv.set_property("mute", muted);
            active.ui.volume = volume;
            active.ui.muted = muted;
        }
        ControlAction::Mute(muted) => {
            let _ = mpv.set_property("mute", muted);
            active.ui.muted = muted;
        }
        ControlAction::Retry => {
            active.error_sent = false;
            active.ended = false;
            if active.mode == SessionMode::Live {
                active.candidate_index = 0;
            }
            if active.mode == SessionMode::Vod && active.server_seek() && active.last_position > 1.0 {
                let _ = mpv.command("stop", &[]);
                active.ready = false;
                active.start_seen = false;
                active.file_loaded = false;
                active.playback_restarted = false;
                active.video_reconfigured = false;
                active.percent_resume_remounting = true;
                active.loaded_at = Instant::now();
                active.buffering_since = None;
                active.ui.event_type = "loading".into();
                active.ui.playing = false;
                active.ui.buffering = true;
                active.ui.message.clear();
                request_seek(app, mpv, active, active.last_position, true, false);
            } else {
                if active.mode == SessionMode::Vod
                    && active.last_position > 1.0
                    && active.start_offset <= 0.0
                {
                    active.start = active.last_position;
                }
                if let Err(error) = load_session(mpv, active) {
                    if !(active.mode == SessionMode::Live && try_live_fallback(mpv, active)) {
                        notify_error(
                            app,
                            active,
                            &format!("native playback retry failed: {error}"),
                        );
                    }
                }
            }
        }
        ControlAction::ToggleFullscreen => {
            let was_pip = stored_guide_pip(app).is_some() || active.ui.guide;
            let _ = toggle_player_fullscreen(app);
            if was_pip {
                active.ui.guide = false;
                eval_callback(app, "__tvNativeGuideClosed", Vec::new());
            }
        }
        ControlAction::Minimize => {
            if let Some(window) = app.get_webview_window(PLAYER_WINDOW_LABEL) {
                let _ = window.minimize();
            }
        }
        ControlAction::LiveFavoriteToggle => {
            if active.mode == SessionMode::Live {
                eval_callback(app, "__tvLiveFavToggle", Vec::new());
            }
        }
        ControlAction::LiveZap(direction) => {
            if active.mode == SessionMode::Live {
                eval_callback(app, "__tvNativeLiveZap", vec![json!(direction)]);
            }
        }
        ControlAction::LivePrev => {
            if active.mode == SessionMode::Live {
                eval_callback(app, "__tvNativeLivePrev", Vec::new());
            }
        }
        ControlAction::LiveDigit(digit) => {
            if active.mode == SessionMode::Live {
                eval_callback(app, "__tvNativeLiveDigit", vec![json!(digit)]);
            }
        }
        ControlAction::LiveMultiview => {
            if active.mode == SessionMode::Live {
                eval_callback(app, "__tvNativeLiveMultiview", Vec::new());
            }
        }
        ControlAction::Aspect(mode) => apply_picture_shape(mpv, active.mode, &mode),
        ControlAction::ControlsVisible(visible) => {
            // Lift libmpv subtitles cleanly above the Quiet Monochrome bottom bar when controls open.
            let margin: i64 = if visible { 128 } else { 34 };
            let _ = mpv.set_property("sub-margin-y", margin);
        }
        ControlAction::OpenGuide => active.ui.guide = true,
        ControlAction::CloseGuide => active.ui.guide = false,
        ControlAction::CastTo {
            host,
            port,
            name,
            server,
        } => {
            start_cast_to_device(
                app,
                mpv,
                active,
                host,
                port,
                name,
                server,
                cast_stop,
                cmd_tx,
            );
        }
        ControlAction::CastStop => {
            clear_cast_stop(cast_stop);
            eval_callback(app, "__tvCast", vec![json!({ "connected": false })]);
        }
        ControlAction::Close
        | ControlAction::RequestState
        | ControlAction::Cast
        | ControlAction::Toast(_) => {}
    }
    publish_ui(app, shared, active.ui.clone());
    false
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn request_seek(
    app: &tauri::AppHandle,
    mpv: &libmpv2::Mpv,
    session: &mut NativeSession,
    target: f64,
    resume: bool,
    percent_resume: bool,
) {
    flush_progress(app, Some(session));
    if session.server_seek() {
        eval_callback(
            app,
            "__tvNativeVideoSeek",
            vec![
                json!(target),
                json!(session.last_duration),
                json!(resume),
                json!(session.token),
                json!(percent_resume),
            ],
        );
    } else {
        let target_string = format!("{target:.3}");
        let _ = mpv.command("seek", &[target_string.as_str(), "absolute+keyframes"]);
        session.last_position = target;
        session.ui.pos = target;
    }
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn handle_update(
    app: &tauri::AppHandle,
    mpv: &libmpv2::Mpv,
    session: Option<&mut NativeSession>,
    update: UpdateAction,
    shared: &Arc<Mutex<PlayerUiState>>,
) {
    let Some(active) = session else { return };
    match update {
        UpdateAction::SubtitleChoices(choices) => active.ui.subtitle_choices = choices,
        UpdateAction::AudioChoices {
            tracks,
            active_id,
            active_label,
            other_versions,
        } => {
            if active.server_seek() && tracks.len() > 1 {
                active.ui.audio_tracks = tracks;
                active.ui.server_audio_tracks = true;
                if !active_id.is_empty() {
                    active.ui.audio_id = active_id;
                }
                if !active_label.is_empty() {
                    active.ui.audio_label = active_label;
                }
            }
            if let Some(rows) = other_versions {
                active.ui.other_versions = rows;
            }
        }
        UpdateAction::OtherVersions(rows) => active.ui.other_versions = rows,
        UpdateAction::ActiveSubtitle(mut subtitle) => {
            // Page updates carry no size. Keep the viewer's size instead of falling back to default.
            if subtitle.size.is_empty() {
                subtitle.size = active.subtitle.size.clone();
            }
            if !active.file_loaded {
                // mpv cannot add a subtitle before the file opens. Keep it; the
                // file-loaded tick attaches it instead of dropping the auto pick.
                active.ui.subtitle_rel = subtitle.rel.clone();
                active.ui.subtitle_label = subtitle.label.clone();
                active.subtitle_attached = subtitle.url.is_empty();
                // Brief 137 step 4: a file track has no URL and still waits for the file to open.
                if subtitle.file.is_some() {
                    active.subtitle_attached = false;
                }
                active.subtitle = subtitle;
            } else if apply_subtitle(mpv, &subtitle, active.subtitle_stream_offset()).is_ok() {
                active.ui.subtitle_rel = subtitle.rel.clone();
                active.ui.subtitle_label = subtitle.label.clone();
                active.subtitle = subtitle;
            } else if subtitle.file.is_some() {
                // Second check 3.5.6: the usual timing (the probe answer arrives after mpv opened the
                // file). A track that does not match tells the page, which goes online, as the
                // handoff and the control paths do; it used to stay silent with nothing on screen.
                eval_callback(
                    app,
                    "__tvNativeFileSubtitleFailed",
                    vec![json!(subtitle.rel), json!("track not found or did not match"), json!(active.token)],
                );
            }
        }
        UpdateAction::Duration(duration) => {
            if !(duration.is_finite() && duration > 0.0) {
                return;
            }
            if duration > active.duration_hint {
                active.duration_hint = duration;
            }
            let effective = active.display_duration(active.last_duration);
            active.last_duration = effective;
            active.ui.duration = effective;
            if active.ready {
                if let Some((target, dur)) = active.take_percent_resume_target() {
                    if target > 1.0 {
                        if active.server_seek() {
                            active.percent_resume_remounting = true;
                            active.ready = false;
                            active.loaded_at = Instant::now();
                            active.last_position = target;
                            active.ui.pos = target;
                            active.ui.buffering = true;
                            active.ui.message = "Resuming".into();
                            let _ = mpv.set_property("pause", true);
                            eval_callback(
                                app,
                                "__tvNativeVideoSeek",
                                vec![
                                    json!(target),
                                    json!(dur),
                                    json!(false),
                                    json!(active.token),
                                    json!(true),
                                ],
                            );
                        } else {
                            active.loaded_at = Instant::now();
                            active.pending_percent_seek_target = Some(target);
                            let target_string = format!("{target:.3}");
                            let _ = mpv.command("seek", &[target_string.as_str(), "absolute+keyframes"]);
                            active.last_position = target;
                            active.ui.pos = target;
                        }
                    }
                }
            }
        }
        UpdateAction::EpisodeChoices {
            choices,
            focus_index,
        } => {
            active.ui.episode_choices = choices;
            active.ui.episode_focus_index = focus_index;
        }
        UpdateAction::TitleInfo(value) => {
            if let Some(obj) = value.as_object() {
                let open_only = obj.get("open").is_some()
                    && obj.get("title").and_then(Value::as_str).unwrap_or("").is_empty()
                    && obj.get("cast").and_then(Value::as_array).is_none_or(|a| a.is_empty());
                if open_only {
                    if let Some(existing) = active.ui.title_info.as_object_mut() {
                        if let Some(open) = obj.get("open").cloned() {
                            existing.insert("open".into(), open);
                        }
                    }
                } else {
                    active.ui.title_info = value;
                }
            }
        }
        UpdateAction::UpNext(value) => active.ui.up_next = value,
        UpdateAction::UpNextHide => active.ui.up_next = Value::Null,
        UpdateAction::SkipSegments(segments) => active.ui.skip_segments = segments,
        UpdateAction::LiveEpg(programs) => active.ui.live_epg = programs,
        UpdateAction::LiveFavorite(on) => active.ui.live_favorite = on,
    }
    publish_ui(app, shared, active.ui.clone());
}

#[cfg(all(feature = "player", target_os = "windows"))]
fn close_session(
    app: &tauri::AppHandle,
    mpv: &libmpv2::Mpv,
    session: &mut Option<NativeSession>,
    notify: bool,
    shared: &Arc<Mutex<PlayerUiState>>,
) {
    let closed = session.as_mut().map(|active| {
        flush_progress(app, Some(active));
        (
            active.mode == SessionMode::Vod,
            active.last_position,
            active.last_duration,
            active.token,
        )
    });
    let _ = mpv.command("stop", &[]);
    *session = None;
    // Hidden WebView2 drops eval. Show the catalog first so saveWatch / Home paint run.
    show_catalog(app);
    if notify {
        if let Some((vod, pos, duration, token)) = closed {
            if vod {
                eval_callback(
                    app,
                    "__tvNativeVideoClosed",
                    vec![json!(pos), json!(duration), json!(false), json!(token)],
                );
            } else {
                eval_callback(app, "__tvNativeLiveClosed", Vec::new());
            }
        } else {
            let snapshot = shared.lock().map(|state| state.clone()).unwrap_or_default();
            if snapshot.token > 0 {
                eval_callback(
                    app,
                    "__tvNativeVideoClosed",
                    vec![json!(0), json!(0), json!(false), json!(snapshot.token)],
                );
            }
        }
    }
    publish_ui(
        app,
        shared,
        PlayerUiState {
            event_type: "closed".into(),
            ..PlayerUiState::default()
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_subtitle_pick_needs_order_language_and_codec() {
        let tracks = vec![
            (1, "eng".to_string(), "subrip".to_string()),
            (2, "eng".to_string(), "subrip".to_string()),
            (3, "eng".to_string(), "hdmv_pgs_subtitle".to_string()),
            (4, "jpn".to_string(), "ass".to_string()),
        ];
        let f = |ordinal: i64, lang: &str, codec: &str| FileSubtitle { ordinal, lang: lang.into(), codec: codec.into() };
        assert_eq!(pick_file_subtitle(&tracks, &f(1, "eng", "subrip")), Some(2));
        assert_eq!(pick_file_subtitle(&tracks, &f(2, "en", "pgs")), Some(3));
        assert_eq!(pick_file_subtitle(&tracks, &f(3, "jpn", "ssa")), Some(4));
        assert_eq!(pick_file_subtitle(&tracks, &f(1, "fre", "subrip")), None, "wrong language");
        assert_eq!(pick_file_subtitle(&tracks, &f(1, "eng", "ass")), None, "wrong codec");
        assert_eq!(pick_file_subtitle(&tracks, &f(9, "eng", "subrip")), None, "no such track");
        assert_eq!(file_subtitle_from(Some(&json!({"ordinal": 2, "lang": "eng", "codec": "subrip"}))), Some(f(2, "eng", "subrip")));
        assert_eq!(file_subtitle_from(Some(&json!({"ordinal": -1}))), None);
        let off = SubtitleRequest { rel: String::new(), url: String::new(), lang: String::new(), label: String::new(),
            shift: 0.0, size: String::new(), startup: false, file: None };
        assert!(off.is_off());
        assert!(!SubtitleRequest { rel: "fs:1".into(), file: Some(f(1, "eng", "subrip")), ..off.clone() }.is_off(),
            "a file row has no URL and is still on");
    }

    #[test]
    fn other_version_rows_keep_three_valid_rows() {
        let rows = vec![
            json!({"pickKey": "k1", "label": "Other version · 4K · TrueHD 7.1 Atmos"}),
            json!({"pickKey": "", "label": "no key"}),
            json!({"pickKey": "k2"}),
            json!({"pickKey": "k3", "label": "Other version · 1080p · DTS-HD MA 5.1"}),
            json!({"pickKey": "k4", "label": "four"}),
            json!({"pickKey": "k5", "label": "five"}),
        ];
        let out = other_version_rows(rows);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0]["pickKey"], "k1");
        assert_eq!(out[1]["pickKey"], "k3");
        assert_eq!(out[2]["pickKey"], "k4");
        assert!(parse_update("other_versions", json!({"choices": [{"pickKey": "a", "label": "b"}]}), "http://127.0.0.1:1").is_ok());
    }

    #[test]
    fn audio_rows_relabel_mpv_tracks_only_when_every_track_lines_up() {
        let rows = vec![
            json!({"index": 0, "lang": "eng", "channels": 8, "label": "English · TrueHD 7.1 · Atmos"}),
            json!({"index": 1, "lang": "eng", "channels": 6, "label": "English · Dolby Digital 5.1"}),
        ];
        let tracks = vec![
            json!({"id": "1", "lang": "eng", "channels": 8, "codec": "truehd"}),
            json!({"id": "2", "lang": "eng", "channels": 6, "codec": "ac3"}),
        ];
        assert_eq!(
            paired_audio_row_labels(&rows, &tracks),
            Some(vec!["English · TrueHD 7.1 · Atmos".to_string(), "English · Dolby Digital 5.1".to_string()])
        );
        let swapped = vec![tracks[1].clone(), tracks[0].clone()];
        assert_eq!(paired_audio_row_labels(&rows, &swapped), None, "channel mismatch keeps mpv labels");
        let french = vec![json!({"id": "1", "lang": "fre", "channels": 8}), tracks[1].clone()];
        assert_eq!(paired_audio_row_labels(&rows, &french), None, "language mismatch keeps mpv labels");
        assert_eq!(
            paired_audio_row_labels(&rows[..1], &tracks[..1]),
            Some(vec!["English · TrueHD 7.1 · Atmos".to_string()]),
            "one track still gets the shared label (it sits beside the Other version rows)"
        );
        assert_eq!(paired_audio_row_labels(&rows, &tracks[..1]), None, "count mismatch");
        let unknown = vec![json!({"id": "1", "lang": "", "channels": 0}), json!({"id": "2", "lang": "und"})];
        assert!(paired_audio_row_labels(&rows, &unknown).is_some(), "unknown facts never block");
        assert_eq!(audio_row_lang_key("ger"), audio_row_lang_key("de"));
        assert_eq!(audio_row_lang_key("en"), "eng");
    }

    fn track(id: &str, lang: &str, title: &str, visual_impaired: bool, selected: bool, channels: i64) -> AudioTrackPick {
        AudioTrackPick {
            id: id.into(),
            lang: lang.into(),
            title: title.into(),
            visual_impaired,
            selected,
            channels,
        }
    }

    #[test]
    fn audio_description_titles_are_told_apart() {
        for t in [
            "English - Audio Description",
            "English (AD)",
            "English AD",
            "Descriptive Audio",
            "Described Video",
            "Visually Impaired",
            "DVS",
            "AudioDescription",
        ] {
            assert!(audio_description_title(t), "{t}");
        }
        for t in ["English", "", "Director Commentary", "Headphone Mix", "Ad-free mix", "Stereo"] {
            assert!(!audio_description_title(t), "{t}");
        }
    }

    #[test]
    fn audio_description_start_moves_to_the_normal_track() {
        // The test MKV: mpv starts on track 1 (default + visual-impaired, "English - Audio Description").
        let tracks = vec![
            track("1", "eng", "English - Audio Description", true, true, 2),
            track("2", "eng", "English", false, false, 2),
        ];
        assert_eq!(normal_audio_instead(&tracks).as_deref(), Some("2"));
        let flag_only = vec![track("1", "eng", "", true, true, 2), track("2", "eng", "", false, false, 6)];
        assert_eq!(normal_audio_instead(&flag_only).as_deref(), Some("2"));
    }

    #[test]
    fn a_normal_start_or_the_only_track_in_the_language_stays() {
        let normal = vec![
            track("1", "eng", "English", false, true, 2),
            track("2", "eng", "English - Audio Description", true, false, 2),
        ];
        assert_eq!(normal_audio_instead(&normal), None);
        let only_english_is_ad = vec![
            track("1", "fre", "Francais", false, false, 2),
            track("2", "eng", "English - Audio Description", true, true, 2),
        ];
        assert_eq!(normal_audio_instead(&only_english_is_ad), None);
        assert_eq!(normal_audio_instead(&[track("1", "eng", "English", false, false, 2)]), None);
    }

    #[test]
    fn health_names_missing_picture_and_sound() {
        assert_eq!(playback_health_issue(true, true, true, "wasapi", "1"), None, "healthy play");
        assert_eq!(playback_health_issue(false, false, true, "wasapi", "1"), None, "audio-only: no vo needed");
        assert_eq!(playback_health_issue(true, true, false, "", "no"), None, "a silent file: no audio expected");
        let no_vo = playback_health_issue(true, false, true, "wasapi", "1").unwrap();
        assert!(no_vo.contains("vo-configured=no") && !no_vo.contains("no sound"));
        let no_aid = playback_health_issue(true, true, true, "wasapi", "no").unwrap();
        assert!(no_aid.contains("aid=no"));
        let no_ao = playback_health_issue(true, true, true, "", "1").unwrap();
        assert!(no_ao.contains("current-ao is empty"));
        let both = playback_health_issue(true, false, true, "", "").unwrap();
        assert!(both.contains("no picture") && both.contains("no sound"));
    }

    #[test]
    fn log_lines_never_keep_stream_tokens() {
        let line = scrub_log_line("ffmpeg: http://127.0.0.1:7777/api/stream/abc?t=SECRET1&x=1 failed t=SECRET2, token=SECRET3");
        assert!(!line.contains("SECRET"), "{line}");
        assert!(line.contains("/api/stream/abc?[redacted]"));
        assert_eq!(scrub_log_line("audio: format=s16 stereo"), "audio: format=s16 stereo");
        assert_eq!(scrub_log_line("width t=  height"), "width t=  height", "empty value stays as is");
    }

    #[test]
    fn fresh_play_is_unmuted_and_audible_but_keeps_a_chosen_volume() {
        assert_eq!(fresh_play_audio_state(0.0), (false, 100.0));
        assert_eq!(fresh_play_audio_state(0.4), (false, 100.0));
        assert_eq!(fresh_play_audio_state(f64::NAN), (false, 100.0));
        assert_eq!(fresh_play_audio_state(42.0), (false, 42.0));
        assert_eq!(fresh_play_audio_state(500.0), (false, 130.0));
    }

    #[test]
    fn mpv_log_rotates_and_keeps_one_old_file() {
        let dir = std::env::temp_dir().join(format!("triboon-mpvlog-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("mpv.log");
        for i in 0..40 {
            write_rotating_log(&path, &format!("line {i} {}", "x".repeat(40)), 512);
        }
        assert!(std::fs::metadata(&path).unwrap().len() < 1024);
        assert!(dir.join("mpv.log.1").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn server() -> &'static str {
        "https://media.example:8443"
    }

    #[test]
    fn cast_to_only_accepts_private_tv_addresses() {
        let ok = parse_control(
            "cast_to",
            json!({"host":"10.0.0.11","port":8009,"name":"Test TV"}),
            Some("http://10.0.0.20:7777"),
        )
        .unwrap();
        match ok {
            ControlAction::CastTo { host, port, name, server } => {
                assert_eq!(host, "10.0.0.11");
                assert_eq!(port, 8009);
                assert_eq!(name, "Test TV");
                assert_eq!(server, "http://10.0.0.20:7777");
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(parse_control(
            "cast_to",
            json!({"host":"8.8.8.8","port":8009,"name":"Nope"}),
            Some("http://10.0.0.20:7777"),
        )
        .is_err());
        assert!(parse_control(
            "cast_to",
            json!({"host":"evil.example","port":8009,"name":"Nope"}),
            Some("http://10.0.0.20:7777"),
        )
        .is_err());
    }

    #[test]
    fn vod_urls_are_same_origin_and_route_limited() {
        assert!(validated_same_origin_url(
            "https://media.example:8443/api/stream/a?t=secret",
            server(),
            vod_path_allowed,
            "video"
        )
        .is_ok());
        assert!(validated_same_origin_url(
            "https://evil.example/api/stream/a?t=secret",
            server(),
            vod_path_allowed,
            "video"
        )
        .is_err());
        assert!(validated_same_origin_url(
            "https://media.example:8443/api/settings",
            server(),
            vod_path_allowed,
            "video"
        )
        .is_err());
    }

    #[test]
    fn native_error_text_redacts_stream_queries() {
        let message = redact_url_query(
            "failed https://media.example/api/stream/a?t=secret&user=private after retry",
        );
        assert_eq!(
            message,
            "failed https://media.example/api/stream/a?[redacted] after retry"
        );
        assert!(!message.contains("secret"));
        assert!(!message.contains("private"));
    }

    #[test]
    #[cfg(all(feature = "player", target_os = "windows"))]
    fn eof_is_accepted_only_after_the_current_file_loaded() {
        let eof = libmpv2::mpv_end_file_reason::Eof;
        assert!(!current_file_eof(false, false, eof));
        assert!(!current_file_eof(true, false, eof));
        assert!(current_file_eof(true, true, eof));
        assert!(!current_file_eof(
            true,
            true,
            libmpv2::mpv_end_file_reason::Stop
        ));
    }

    #[test]
    #[cfg(all(feature = "player", target_os = "windows"))]
    fn held_final_frame_needs_current_loaded_file_and_completed_seek() {
        assert!(!held_frame_eof(false, false, true, false));
        assert!(!held_frame_eof(true, false, true, false));
        assert!(!held_frame_eof(false, true, true, false));
        assert!(!held_frame_eof(true, true, false, false));
        assert!(!held_frame_eof(true, true, true, true));
        assert!(held_frame_eof(true, true, true, false));
    }

    #[test]
    #[cfg(all(feature = "player", target_os = "windows"))]
    fn an_end_file_error_is_a_player_error_not_a_timeout() {
        let error = libmpv2::mpv_end_file_reason::Error;
        assert!(current_file_failed(true, error), "mpv gave up on our file");
        assert!(!current_file_failed(false, error), "an error before our file started is not ours");
        assert!(!current_file_failed(true, libmpv2::mpv_end_file_reason::Stop), "a stop is a seek/reload, not a failure");
        assert!(!current_file_failed(true, libmpv2::mpv_end_file_reason::Eof));
        assert!(!current_file_failed(true, libmpv2::mpv_end_file_reason::Redirect));
    }

    #[test]
    fn subtitle_routes_are_narrow() {
        for path in [
            "/api/subtitle/m/0?t=x",
            "/api/releasesub/m/en?t=x",
            "/api/ossubs/m?t=x",
        ] {
            assert!(validated_same_origin_url(
                &format!("{}{path}", server()),
                server(),
                subtitle_path_allowed,
                "subtitle"
            )
            .is_ok());
        }
        assert!(validated_same_origin_url(
            &format!("{}/api/me", server()),
            server(),
            subtitle_path_allowed,
            "subtitle"
        )
        .is_err());
    }

    #[test]
    fn live_starts_without_vod_prefetch() {
        assert_eq!(LIVE_READAHEAD_SECS, 5);
        assert!(LIVE_CACHE_MAX_BYTES < 96 * 1024 * 1024);
    }

    #[test]
    fn live_candidates_reject_private_addresses_and_unsafe_https_dns() {
        assert!(
            validated_live_url("http://169.254.169.254/latest/meta-data", server(), "live")
                .is_err()
        );
        assert!(validated_live_url("http://localhost:9000/channel", server(), "live").is_err());
        assert!(validated_live_url("https://iptv.example/channel.m3u8", server(), "live").is_err());
        let literal =
            validated_live_url("https://93.184.216.34/channel.m3u8", server(), "live").unwrap();
        assert_eq!(literal.connect_url, "https://93.184.216.34/channel.m3u8");
        assert_eq!(literal.host_header, "93.184.216.34");
    }

    #[test]
    fn live_http_dns_is_fully_checked_then_pinned_with_a_safe_host_header() {
        let validated = validated_live_url_with_resolver(
            "http://provider.example:8080/live/channel?token=x",
            server(),
            "live",
            |host, port| {
                assert_eq!(host, "provider.example");
                assert_eq!(port, 8080);
                Ok(vec!["93.184.216.34".parse().unwrap()])
            },
        )
        .unwrap();
        assert_eq!(
            validated.connect_url,
            "http://93.184.216.34:8080/live/channel?token=x"
        );
        assert_eq!(validated.host_header, "provider.example:8080");

        let mixed = validated_live_url_with_resolver(
            "http://provider.example/live",
            server(),
            "live",
            |_, _| {
                Ok(vec![
                    "93.184.216.34".parse().unwrap(),
                    "192.168.1.5".parse().unwrap(),
                ])
            },
        );
        assert!(mixed.is_err());
    }

    #[test]
    fn pinned_live_host_is_forwarded_as_a_file_local_mpv_option() {
        assert_eq!(
            loadfile_options(0.0, "provider.example:8080").as_deref(),
            Some("http-header-fields=Host:provider.example:8080")
        );
        assert_eq!(
            loadfile_options(12.5, "provider.example").as_deref(),
            Some("start=12.500,http-header-fields=Host:provider.example")
        );
        assert!(loadfile_options(0.0, "").is_none());
        assert_eq!(mpv_alang(""), "eng,en");
        assert_eq!(mpv_alang("en"), "eng,en");
        assert_eq!(mpv_alang("fra"), "fra,eng,en");
    }

    #[test]
    fn live_ip_filter_covers_android_private_and_transition_ranges() {
        for address in [
            "0.1.2.3",
            "10.0.0.1",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.1.1",
            "172.16.0.1",
            "192.0.2.1",
            "192.168.1.1",
            "198.18.0.1",
            "224.0.0.1",
            "::1",
            "fc00::1",
            "fe80::1",
            "fec0::1",
            "2002::1",
            "2001::1",
            "::ffff:10.0.0.1",
            "64:ff9b::a00:1",
        ] {
            assert!(
                external_ip_forbidden(address.parse().unwrap()),
                "{address} should be blocked"
            );
        }
        assert!(!external_ip_forbidden("93.184.216.34".parse().unwrap()));
        assert!(!external_ip_forbidden(
            "2606:4700:4700::1111".parse().unwrap()
        ));
    }

    #[test]
    fn late_live_validation_cannot_replace_a_newer_channel_or_report_an_old_error() {
        let controller = PlayerController::default();
        let first = controller.next_playback_intent();
        let second = controller.next_playback_intent();
        let request = |id: u64| {
            let payload = serde_json::from_value(json!({
                "windowsLiveId": id,
                "url": format!("{}/api/iptv/stream/{id}?t=abc", server())
            }))
            .unwrap();
            validate_live(payload, server()).unwrap()
        };
        let mut started = Vec::new();
        for (intent, result) in [
            (second, Ok(request(2))),
            (first, Ok(request(1))),
            (first, Err("obsolete error".into())),
        ] {
            controller
                .finish_live_validation(intent, result, |channel| {
                    started.push(NativeSession::from_live(channel).windows_live_id);
                    Ok(())
                })
                .unwrap();
        }
        assert_eq!(started, vec![2]);
    }

    #[test]
    fn cancelled_live_validation_cannot_reopen_the_player() {
        let controller = PlayerController::default();
        let pending = controller.next_playback_intent();
        let payload = serde_json::from_value(json!({
            "url": format!("{}/api/iptv/stream/1?t=abc", server())
        }))
        .unwrap();
        let request = validate_live(payload, server()).unwrap();
        assert_eq!(request.windows_live_id, 0);
        let current = controller.next_playback_intent();
        controller
            .finish_live_validation(pending, Ok(request), |_| panic!("reopened cancelled player"))
            .unwrap();
        let error = controller
            .finish_live_validation(current, Err("current error".into()), |_| panic!())
            .unwrap_err();
        assert_eq!(error, "current error");
    }

    #[test]
    fn live_request_keeps_a_safe_server_fallback_when_provider_url_is_rejected() {
        let request = validate_live(
            LivePayload {
                windows_live_id: 0,
                title: "Channel".into(),
                source: "Provider".into(),
                url: "http://192.168.1.10/live".into(),
                mime: "video/mp2t".into(),
                fallback_url: format!("{}/api/iptv/channel?t=x", server()),
                fallback_mime: "video/mp4".into(),
                fallbacks: Vec::new(),
                guide: false,
                catchup: false,
            },
            server(),
        )
        .unwrap();
        assert_eq!(request.candidates.len(), 1);
        assert!(request.candidates[0].url.contains("/api/iptv/channel"));
        assert!(request.candidates[0].host_header.is_empty());
    }

    #[test]
    fn live_picture_size_never_reshapes_a_movie() {
        for mode in ["fit", "fill", "16:9", "4:3", ""] {
            assert_eq!(picture_shape(SessionMode::Vod, mode), (0.0, "-1"), "{mode}");
        }
        assert_eq!(picture_shape(SessionMode::Live, "fit"), (0.0, "-1"));
        assert_eq!(picture_shape(SessionMode::Live, ""), (0.0, "-1"));
        assert_eq!(picture_shape(SessionMode::Live, "fill"), (1.0, "-1"));
        assert_eq!(picture_shape(SessionMode::Live, "16:9"), (0.0, "16:9"));
        assert_eq!(picture_shape(SessionMode::Live, "4:3"), (0.0, "4:3"));
    }

    #[test]
    fn controls_are_typed_and_bounded() {
        assert!(matches!(
            parse_control("seek_relative", json!({"seconds": 30}), Some(server())).unwrap(),
            ControlAction::SeekRelative(value) if value == 30.0
        ));
        assert!(parse_control("seek_relative", json!({"seconds": 99999}), Some(server())).is_err());
        assert!(matches!(
            parse_control("up_next_dismiss", Value::Null, Some(server())).unwrap(),
            ControlAction::UpNextDismiss
        ));
        assert!(parse_control("totally_unknown", Value::Null, Some(server())).is_err());
    }

    #[test]
    fn cache_budget_is_bounded() {
        assert_eq!(cache_bytes(0, 0, 0.0, "1080p"), 96 * 1024 * 1024);
        assert_eq!(
            cache_bytes(999, 120 * 1024 * 1024 * 1024, 3600.0, "4K"),
            768 * 1024 * 1024
        );
    }

    #[test]
    fn cache_budget_uses_real_1080p_and_high_bitrate_4k_rates() {
        let ordinary_1080p = cache_bytes(30, 12 * 1024 * 1024 * 1024, 7200.0, "1080p");
        let high_bitrate_4k = cache_bytes(30, 120 * 1024 * 1024 * 1024, 7200.0, "4K HDR");
        assert_eq!(ordinary_1080p, 64 * 1024 * 1024);
        assert_eq!(high_bitrate_4k, 512 * 1024 * 1024);
        assert!(high_bitrate_4k > 30 * 8 * 1024 * 1024);
    }

    #[test]
    fn cache_budget_has_conservative_first_play_fallbacks() {
        assert_eq!(cache_bytes(30, 0, 0.0, "1080p"), 96 * 1024 * 1024);
        assert_eq!(cache_bytes(30, 0, 0.0, "2160p"), 384 * 1024 * 1024);
    }

    #[test]
    fn quality_selection_keeps_the_source_label_for_buffering() {
        let mut payload = json!({
            "url": format!("{}/api/transcode/a?t=test&height=480", server()),
            "kind": "transcode", "qualityLabel": "4K", "transcodeHeight": 720, "quietSeek": true
        });
        let session_for = |value| {
            let request = validate_vod(serde_json::from_value(value).unwrap(), server()).unwrap();
            NativeSession::from_vod(request)
        };
        let session = session_for(payload.clone());
        let snapshot = serde_json::to_value(&session.ui).unwrap();
        assert_eq!(snapshot["type"], "source_replacing");
        assert_eq!(snapshot["kind"], "transcode");
        assert_eq!(snapshot["transcodeHeight"], 720);
        assert_eq!(snapshot["qualityLabel"], "4K");
        assert!(likely_heavy_vod(0, &session.ui.quality_label));
        assert_eq!(stats_value(&session.ui)["quality"], "720p");

        payload.as_object_mut().unwrap().remove("transcodeHeight");
        assert_eq!(session_for(payload).ui.transcode_height, 480);
        assert_eq!(active_transcode_height("transcode", 0, "?height=bad"), 1080);
        assert_eq!(active_transcode_height("transcode", 2160, ""), 1080);
        for kind in ["direct", "remux"] {
            assert_eq!(active_transcode_height(kind, 720, "https://example.org/?height=720"), 0);
        }
    }

    #[test]
    fn subtitle_delay_pulls_cues_back_by_the_stream_offset_on_a_server_seek() {
        // Resume Dune at 41:10 on a remux: mpv's clock is 0-based, the VTT is movie-absolute.
        assert_eq!(subtitle_delay(0.0, 2470.0), -2470.0);
        // The viewer's own +1.0s nudge rides on top of that.
        assert_eq!(subtitle_delay(1.0, 2470.0), -2469.0);
        // Direct play keeps movie time: only the nudge.
        assert_eq!(subtitle_delay(-0.5, 0.0), -0.5);
        // Garbage in is a plain nudge, never NaN into mpv.
        assert_eq!(subtitle_delay(f64::NAN, f64::INFINITY), 0.0);
    }

    #[test]
    fn subtitle_url_drops_the_baked_shift_so_the_nudge_is_applied_once() {
        assert_eq!(
            strip_shift_param("/api/ossubs/abc?lang=en&shift=1.0&t=tok"),
            "/api/ossubs/abc?lang=en&t=tok"
        );
        assert_eq!(strip_shift_param("/api/releasesub/abc/r0?shift=-0.5"), "/api/releasesub/abc/r0");
        assert_eq!(strip_shift_param("/api/subtitle/abc/2?t=tok"), "/api/subtitle/abc/2?t=tok");
        assert_eq!(strip_shift_param("/plain.vtt"), "/plain.vtt");
    }

    #[test]
    fn server_seek_display_time_adds_stream_offset() {
        let request = VodRequest {
            title: "Episode".into(),
            episode_label: String::new(),
            source: String::new(),
            delivery: String::new(),
            url: format!("{}/api/remux/a?t=x", server()),
            backdrop_url: String::new(),
            start: 0.0,
            start_offset: 120.5,
            kind: "remux".into(),
            quality_label: "4K".into(),
            transcode_height: 0,
            size: 0,
            duration: 3600.0,
            start_fraction: 0.0,
            buffer_goal_sec: 30,
            token: 7,
            quality_choices: true,
            has_next: true,
            subtitle: SubtitleRequest {
                rel: String::new(),
                url: String::new(),
                lang: String::new(),
                label: String::new(),
                shift: 0.0,
                size: String::new(),
                startup: false,
                file: None,
            },
            subtitle_choices: Vec::new(),
            episode_choices: Vec::new(),
            quiet_seek: false,
            percent_resume: false,
            preferred_audio_language: String::new(),
            file_subtitles_active: false,
            audio_choices: Vec::new(),
            audio_track_rows: Vec::new(),
            remux_url: String::new(),
            transcode_url: String::new(),
        };
        let session = NativeSession::from_vod(request);
        assert_eq!(session.display_position(4.25), 124.75);
        assert_eq!(session.display_duration(3479.5), 3600.0);
    }

    #[test]
    fn guide_pip_stays_inside_the_catalog_slot() {
        let slot = GuideRect {
            x: 24.0,
            y: 30.0,
            width: 320.0,
            height: 180.0,
            vw: 1280.0,
            vh: 800.0,
        };
        let parked = scale_guide_rect(&slot, 100.0, 80.0, 1280.0, 800.0).unwrap();
        assert_eq!(parked, (124.0, 110.0, 320.0, 180.0));

        let scaled = scale_guide_rect(&slot, 0.0, 0.0, 2560.0, 1600.0).unwrap();
        assert_eq!(scaled, (48.0, 60.0, 640.0, 360.0));

        let runaway = GuideRect {
            x: 900.0,
            y: 400.0,
            width: 160.0,
            height: 90.0,
            vw: 800.0,
            vh: 600.0,
        };
        let clamped = scale_guide_rect(&runaway, 40.0, 20.0, 800.0, 600.0).unwrap();
        assert_eq!(clamped, (680.0, 420.0, 160.0, 90.0));
        assert!(scale_guide_rect(&slot, 0.0, 0.0, 0.0, 0.0).is_none());
    }

    #[test]
    fn back_cache_budget_is_bounded_for_vod_and_live() {
        const MIB: i64 = 1024 * 1024;
        assert_eq!(LIVE_CACHE_BACK_BYTES, 4 * MIB);
        assert_eq!(back_cache_bytes(64 * MIB), 16 * MIB);
        assert_eq!(back_cache_bytes(192 * MIB), 32 * MIB);
        assert_eq!(back_cache_bytes(768 * MIB), 64 * MIB);
    }

    #[test]
    fn percent_resume_waits_for_real_duration_past_provisional_8s() {
        let request = VodRequest {
            title: "Movie".into(),
            episode_label: String::new(),
            source: String::new(),
            delivery: String::new(),
            url: format!("{}/api/remux/a?t=x", server()),
            backdrop_url: String::new(),
            start: 0.0,
            start_offset: 0.0,
            kind: "remux".into(),
            quality_label: "4K".into(),
            transcode_height: 0,
            size: 0,
            duration: 0.0,
            start_fraction: 0.45,
            buffer_goal_sec: 30,
            token: 11,
            quality_choices: true,
            has_next: false,
            subtitle: SubtitleRequest {
                rel: String::new(),
                url: String::new(),
                lang: String::new(),
                label: String::new(),
                shift: 0.0,
                size: String::new(),
                startup: false,
                file: None,
            },
            subtitle_choices: Vec::new(),
            episode_choices: Vec::new(),
            quiet_seek: false,
            percent_resume: false,
            preferred_audio_language: String::new(),
            file_subtitles_active: false,
            audio_choices: vec![
                json!({ "index": 0, "label": "English 5.1", "selected": true }),
                json!({ "index": 1, "label": "French 5.1", "selected": false }),
            ],
            audio_track_rows: vec![
                json!({ "id": 0, "label": "English 5.1", "selected": true }),
                json!({ "id": 1, "label": "French 5.1", "selected": false }),
            ],
            remux_url: String::new(),
            transcode_url: String::new(),
        };
        let mut session = NativeSession::from_vod(request);
        assert!(session.should_preserve_server_audio_tracks());
        assert_eq!(session.ui.audio_id, "web:0");
        assert_eq!(session.ui.audio_label, "English 5.1");
        session.ui.server_audio_tracks = false;
        assert!(!session.should_preserve_server_audio_tracks());
        session.ui.server_audio_tracks = true;
        assert!(session.should_preserve_server_audio_tracks());
        // Provisional 8s fragment duration on remux must NOT consume start_fraction.
        session.last_duration = 8.0;
        assert!(session.take_percent_resume_target().is_none());
        assert_eq!(session.start_fraction, 0.45);
        // Real 6000s probe duration arrives -> seeks to 2700s and consumes start_fraction once.
        session.duration_hint = 6000.0;
        let (target, dur) = session.take_percent_resume_target().expect("should resolve");
        assert!((target - 2700.0).abs() < 0.01);
        assert_eq!(dur, 6000.0);
        assert_eq!(session.start_fraction, 0.0);
        assert!(session.take_percent_resume_target().is_none());
    }

    #[test]
    fn live_catchup_flag_is_preserved_from_payload_or_url() {
        let live_req = LiveRequest {
            windows_live_id: 17,
            title: "News · Archive".into(),
            source: "News".into(),
            candidates: vec![PlaybackCandidate {
                url: format!("{}/api/iptv/catchup-stream/0?t=abc", server()),
                host_header: String::new(),
            }],
            guide: false,
            catchup: false,
        };
        let session = NativeSession::from_live(live_req);
        assert_eq!(session.windows_live_id, 17);
        assert!(session.is_catchup);

        let flagged = LiveRequest {
            windows_live_id: 0,
            title: "Sports · Archive".into(),
            source: "Sports".into(),
            candidates: vec![PlaybackCandidate {
                url: format!("{}/api/iptv/stream/0?t=abc", server()),
                host_header: String::new(),
            }],
            guide: false,
            catchup: true,
        };
        let mut session = NativeSession::from_live(flagged);
        assert!(session.is_catchup);
        assert!(!should_close_catchup_after_eof(&session));
        session.ended = true;
        assert!(
            should_close_catchup_after_eof(&session),
            "natural catch-up EOF must signal actor loop to call close_session (show_catalog + __tvNativeLiveClosed)"
        );
        assert!(
            live_fallback_allowed(SessionMode::Live),
            "catch-up startup/network errors must still allow candidate fallback to archive remux"
        );
        assert!(!live_fallback_allowed(SessionMode::Vod));
    }
}
