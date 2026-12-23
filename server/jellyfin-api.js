'use strict';
// Jellyfin app door. Off unless settings.jellyfinApps is exactly true.
// Apps sign in with a Triboon name. Movies and episodes come from the catalog.
// Opening a movie or episode starts the same file search the website starts
// on the details page, so Play can join it. Browsing a row does not.

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { AsyncLocalStorage } = require('node:async_hooks');
const debug = require('./debug');
const { parseLocalKey } = require('./library-keys');
const { defaultAudioTrack } = require('./transcode');

// Longest sign-in name accepted before any throttle key is built; the same constant caps account
// creation (server/auth.js), so the two cannot drift apart.
const { SIGN_IN_NAME_MAX: JELLYFIN_LOGIN_NAME_MAX } = require('./auth');

// Phone and TV apps accept a Jellyfin version with three numbers.
// "12.1" has two numbers, so they say the server is unsupported.
const SERVER_VERSION = '10.11.11';
// 480, 576, 720, 1080, 2160. Jellyfin stops at 1080.
const JELLYFIN_MAX_RANK = 3;

const PREFIXES = [
  '/system', '/users', '/useritems', '/userviews', '/items', '/library', '/shows',
  '/displaypreferences', '/quickconnect', '/branding', '/sessions',
  '/plugins', '/startup', '/localization', '/videos', '/livetv', '/playback',
  '/mediasegments', '/socket', '/search',
  // Jellyfin 10.9+ apps (Swiftfin, current Roku, Findroid) heart and mark
  // watched here, not under /Users/{id}/.
  '/userfavoriteitems', '/userplayeditems',
  // Browse pages the TV apps open. Outside the door these fell through to the
  // Triboon website and answered 200 with HTML, which a JSON reader chokes on.
  '/genres', '/persons', '/studios', '/musicgenres', '/artists', '/playlists', '/years',
  '/movies', '/syncplay', '/scheduledtasks', '/devices', '/fallbackfont', '/clientlog',
  '/channels', '/collections', '/trailers', '/audio', '/albums', '/songs', '/getutctime', '/userimage',
];

let deps = null;
// These stay closed. Emby apps are not a door on this server.
let embyDoorOpen = () => false;
let embySocketOpen = () => false;
const doorStore = new AsyncLocalStorage();

function bindJellyfin(next) { deps = next; }

function setEmbyDoorCheck(fn) { embyDoorOpen = typeof fn === 'function' ? fn : () => false; }

function setEmbySocketCheck(fn) { embySocketOpen = typeof fn === 'function' ? fn : () => false; }

function jellyfinEnabled(settings) {
  return !!(settings && settings.jellyfinApps === true);
}

function normalizeJellyfinPath(pathname) {
  const lower = String(pathname || '').replace(/\/{2,}/g, '/').toLowerCase();
  return lower.length > 1 ? lower.replace(/\/+$/, '') : lower;
}

function isJellyfinPath(pathname) {
  const p = normalizeJellyfinPath(pathname);
  return PREFIXES.some((pre) => p === pre || p.startsWith(pre + '/'));
}

const serverIdCache = new Map();
function serverId(secret) {
  const key = `triboon-jellyfin-id:${String(secret || '')}`;
  let id = serverIdCache.get(key);
  if (!id) {
    id = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
    if (serverIdCache.size > 64) serverIdCache.clear();
    serverIdCache.set(key, id);
  }
  return id;
}

function doorServerId() {
  const ctx = doorStore.getStore();
  const salt = ctx && ctx.brand && ctx.brand.idSalt;
  const secret = deps && deps.auth ? deps.auth.secret : '';
  if (salt) {
    const key = `${salt}:${String(secret || '')}`;
    let id = serverIdCache.get(key);
    if (!id) {
      id = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
      if (serverIdCache.size > 64) serverIdCache.clear();
      serverIdCache.set(key, id);
    }
    return id;
  }
  return serverId(secret);
}

async function mapLimit(list, limit, fn) {
  const items = Array.isArray(list) ? list : [];
  if (!items.length) return [];
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit || 6), items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function settingsPeek() {
  if (!deps || !deps.settings) return {};
  return typeof deps.settings.peek === 'function' ? deps.settings.peek() : deps.settings.get();
}

// Drain unread POST bodies before returning 204/404 so Roku roUrlTransfer and
// other strict HTTP clients never see a TCP RST on persistent sockets.
function drainReq(req) {
  if (!req || typeof req.on !== 'function' || typeof req.resume !== 'function') return;
  try { req.on('error', () => {}); req.resume(); } catch {}
}

// server/index.js send() only JSON-encodes objects; booleans and strings must
// be serialized explicitly for OpenAPI primitive JSON endpoints (/System/Ping,
// /QuickConnect/Enabled, /QuickConnect/Authorize, /GetUtcTime).
function sendJsonPrimitive(ctx, status, val, cors) {
  const raw = JSON.stringify(val);
  ctx.res.writeHead(status, {
    ...cors,
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(raw)),
    'x-content-type-options': 'nosniff',
  });
  return ctx.req && ctx.req.method === 'HEAD' ? ctx.res.end() : ctx.res.end(raw);
}

// Case-insensitive query lookup (Roku sends lowercase sortby/startindex/genreids
// and PascalCase MaxWidth/MaxHeight).
function qGet(q, ...names) {
  if (!q) return '';
  for (const name of names) {
    const direct = q.get(name);
    if (direct != null && direct !== '') return direct;
  }
  const want = new Set(names.map((n) => String(n).toLowerCase()));
  for (const [k, v] of q) {
    if (want.has(String(k).toLowerCase()) && v !== '') return v;
  }
  return '';
}

function qGetAll(q, ...names) {
  if (!q) return [];
  const want = new Set(names.map((n) => String(n).toLowerCase()));
  const out = [];
  for (const [k, v] of q) {
    if (want.has(String(k).toLowerCase()) && v !== '') out.push(v);
  }
  return out;
}

function jellyfinToken(req) {
  const direct = req.headers['x-emby-token'] || req.headers['x-mediabrowser-token'];
  if (direct) return String(direct).trim();
  const headers = [req.headers.authorization, req.headers['x-emby-authorization']];
  for (const raw of headers) {
    const h = String(raw || '');
    if (!h) continue;
    const tok = h.match(/(?:^|[,\s])Token=(?:"([^"]+)"|([^,\s"]+))/i);
    if (tok) return tok[1] || tok[2];
    if (/^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  }
  try {
    const q = new URL(req.url || '/', 'http://x').searchParams;
    const key = qGet(q, 'api_key', 'ApiKey');
    if (key) return String(key).trim();
  } catch {}
  return null;
}

// The TV app refuses the sign-in code unless these four names come back.
// An empty name is fine. A missing name makes Quick Connect look dead.
const AUTH_HEADER_FALLBACK = {
  client: 'x-emby-client',
  device: 'x-emby-device-name',
  deviceid: 'x-emby-device-id',
  version: 'x-emby-client-version',
};
function authQuoted(ctx, name) {
  const hdr = (ctx && ctx.req && ctx.req.headers) || {};
  const blob = `${hdr.authorization || ''} ${hdr['x-emby-authorization'] || ''}`;
  const match = blob.match(new RegExp('(?:^|[,\\s])' + name + '=(?:"([^"]*)"|([^,\\s"]*))', 'i'));
  let val = match ? (match[1] !== undefined ? match[1] : (match[2] || '')) : '';
  if (!val) {
    const fb = AUTH_HEADER_FALLBACK[String(name || '').toLowerCase()];
    if (fb && hdr[fb]) val = String(hdr[fb]).trim();
  }
  if (val && val.includes('%')) {
    try { val = decodeURIComponent(val); } catch {}
  }
  return val;
}

const CORS_HEADERS = 'Authorization, Content-Type, X-Emby-Token, X-Emby-Authorization, X-Emby-Client, '
  + 'X-Emby-Device-Name, X-Emby-Device-Id, X-Emby-Client-Version, X-MediaBrowser-Token';

// The web player on Samsung and LG unhearts a movie with DELETE. A preflight
// without DELETE in the list makes the heart button do nothing.
function jellyfinCors(req) {
  const asked = String((req && req.headers && req.headers['access-control-request-headers']) || '').trim();
  const reflect = asked && asked.length <= 1024 && /^[A-Za-z0-9!#$%&'*+.^_`|~-]+(\s*,\s*[A-Za-z0-9!#$%&'*+.^_`|~-]+)*$/.test(asked);
  const out = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
    'access-control-allow-headers': reflect ? asked : CORS_HEADERS,
    'access-control-max-age': '86400',
  };
  if (reflect) out.vary = 'Access-Control-Request-Headers';
  return out;
}

function emptyPage() {
  return { Items: [], TotalRecordCount: 0, StartIndex: 0 };
}

function firstHeader(value) {
  return String(value || '').split(',')[0].trim();
}

function hostName(host) {
  return String(host || '').split(':')[0].replace(/^\[|\]$/g, '');
}
function hostPort(host) {
  const s = String(host || '');
  const i = s.lastIndexOf(':');
  if (i < 0) return '';
  const port = s.slice(i + 1);
  return /^\d+$/.test(port) ? port : '';
}
// 192.168.1.50 is the local LAN server. 172.17 and 172.18 are the usual Docker bridge,
// which a phone cannot open. 127.0.0.1 is the public site's proxy, which
// still has to follow the https name in front of it.
function isDockerBridge(host) {
  return /^172\.(17|18)\.\d{1,3}\.\d{1,3}$/.test(hostName(host));
}
function isLoopback(host) {
  const name = hostName(host).toLowerCase();
  return name === '127.0.0.1' || name === 'localhost' || name === '::1';
}
function isLanHost(host) {
  const name = hostName(host);
  if (!name || isDockerBridge(name) || isLoopback(name)) return false;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(name)) return true;
  return /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(name);
}
// A phone told to open 127.0.0.1 plays the movie on itself and gives up.
// Use a real LAN address on this machine, with the same port. Look up the
// address once; repeating it during shutdown crashes Node on Windows.
let lanHostIp;
function machineLanHost(port) {
  if (lanHostIp === undefined) {
    let preferred = '';
    let other = '';
    for (const list of Object.values(os.networkInterfaces())) {
      for (const addr of list || []) {
        const v4 = addr.family === 'IPv4' || addr.family === 4;
        if (!v4 || addr.internal) continue;
        if (!isLanHost(addr.address)) continue;
        if (addr.address.startsWith('10.') || addr.address.startsWith('192.168.')) preferred = preferred || addr.address;
        else other = other || addr.address;
      }
    }
    lanHostIp = preferred || other || '';
  }
  if (!lanHostIp) return '';
  return port ? `${lanHostIp}:${port}` : lanHostIp;
}

// The address the app should keep using. A phone that opened the house IP
// keeps pictures and the movie on that IP. Behind Unraid, Caddy, or any
// proxy, the public https name wins. A direct house connection stays http.
function validHostAuthority(h) {
  const s = String(h || '').trim();
  return !!(s && s.length <= 255 && /^[A-Za-z0-9.\[\]:-]+$/.test(s));
}

function clientAddress(ctx) {
  const hdr = (ctx.req && ctx.req.headers) || {};
  const rawHost = validHostAuthority(firstHeader(hdr.host)) ? firstHeader(hdr.host) : '';
  const trustProxy = /^(1|true|yes|on)$/i.test(String(process.env.TRIBOON_TRUST_PROXY || '').trim());
  const rawFwdHost = firstHeader(hdr['x-forwarded-host']);
  const fwdHost = validHostAuthority(rawFwdHost) ? rawFwdHost : '';
  const fwdProto = firstHeader(hdr['x-forwarded-proto']).toLowerCase();
  if (!(trustProxy && (fwdHost || fwdProto === 'https')) && isLanHost(rawHost)) return `http://${rawHost}`;
  let proto = fwdProto;
  if (proto !== 'https' && proto !== 'http') {
    const match = firstHeader(hdr.forwarded).match(/proto=(https?)/i);
    proto = match ? match[1].toLowerCase() : 'http';
  }
  let host = fwdHost || rawHost || 'localhost';
  if (!fwdHost && (isLoopback(host) || isDockerBridge(host))) {
    const lan = machineLanHost(hostPort(rawHost) || hostPort(host));
    if (lan) {
      host = lan;
      proto = 'http';
    }
  }
  return `${proto}://${host}`;
}

function jellyfinServerName() {
  const s = settingsPeek();
  const name = String(s.jellyfinServerName || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40);
  return name || 'Triboon';
}

function jellyfinQuickConnectOn() {
  const s = settingsPeek();
  return s.jellyfinQuickConnect !== false;
}

function publicInfo(ctx) {
  const brand = ctx && ctx.brand;
  let address = clientAddress(ctx);
  if (brand && brand.addressSuffix) address += brand.addressSuffix;
  return {
    LocalAddress: address,
    ServerName: brand && brand.serverName ? brand.serverName : jellyfinServerName(),
    Version: brand && brand.version ? brand.version : SERVER_VERSION,
    ProductName: brand && brand.productName ? brand.productName : 'Jellyfin Server',
    OperatingSystem: 'Triboon',
    Id: doorServerId(),
    StartupWizardCompleted: true,
  };
}

const jellyfinUserIdCache = new Map();
function jellyfinUserId(user) {
  const key = String(user.id);
  let id = jellyfinUserIdCache.get(key);
  if (!id) {
    const hex = crypto.createHash('sha256').update(`triboon-jf-user:${key}`).digest('hex').slice(0, 32);
    id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
    if (jellyfinUserIdCache.size > 2000) jellyfinUserIdCache.clear();
    jellyfinUserIdCache.set(key, id);
  }
  return id;
}

function userFromJellyfinId(id) {
  const raw = String(id || '').trim().toLowerCase();
  const want = canonicalUuid(raw);
  let list = [];
  try { list = deps.auth._users().list || []; } catch { list = []; }
  return list.find((u) => u.id === raw || u.id === want || jellyfinUserId(u) === want) || null;
}

function userDto(user) {
  const liveTv = !!(deps && typeof deps.jellyfinLiveTvEnabled === 'function' && deps.jellyfinLiveTvEnabled(user));
  return {
    Name: String((user && (user.name || user.username)) || ''),
    ServerId: doorServerId(),
    Id: jellyfinUserId(user),
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    // The TV app refuses to sign in if any of these fields are missing.
    // Roku checks SubtitleLanguagePreference <> "" (invalid <> "" is true in BrightScript!).
    Configuration: {
      AudioLanguagePreference: '',
      PlayDefaultAudioTrack: true,
      SubtitleLanguagePreference: '',
      SubtitleMode: 'Default',
      DisplayMissingEpisodes: false,
      GroupedFolders: [],
      DisplayCollectionsView: false,
      EnableLocalPassword: false,
      OrderedViews: [],
      LatestItemsExcludes: [],
      MyMediaExcludes: [],
      HidePlayedInLatest: true,
      RememberAudioSelections: true,
      RememberSubtitleSelections: true,
      EnableNextEpisodeAutoPlay: false,
      CastReceiverId: '',
    },
    Policy: {
      IsAdministrator: user.role === 'admin',
      IsHidden: false,
      IsDisabled: false,
      BlockedTags: [],
      AllowedTags: [],
      EnableUserPreferenceAccess: true,
      AccessSchedules: [],
      BlockUnratedItems: [],
      EnableRemoteControlOfOtherUsers: false,
      EnableSharedDeviceControl: false,
      EnableRemoteAccess: true,
      EnableLiveTvManagement: false,
      EnableLiveTvAccess: liveTv,
      EnableMediaPlayback: true,
      EnableAudioPlaybackTranscoding: true,
      EnableVideoPlaybackTranscoding: true,
      EnablePlaybackRemuxing: true,
      ForceRemoteSourceTranscoding: false,
      EnableContentDeletion: false,
      EnableContentDeletionFromFolders: [],
      EnableContentDownloading: false,
      EnableSyncTranscoding: false,
      EnableMediaConversion: false,
      EnabledDevices: [],
      EnableAllDevices: true,
      EnabledChannels: [],
      EnableAllChannels: liveTv,
      EnabledFolders: [],
      EnableAllFolders: true,
      BlockedMediaFolders: [],
      BlockedChannels: [],
      InvalidLoginAttemptCount: 0,
      LoginAttemptsBeforeLockout: 10,
      MaxActiveSessions: 0,
      EnablePublicSharing: false,
      EnableCollectionManagement: false,
      EnableSubtitleManagement: false,
      EnableLyricManagement: false,
      RemoteClientBitrateLimit: 0,
      AuthenticationProviderId: '',
      PasswordResetProviderId: '',
      SyncPlayAccess: 'None',
    },
  };
}

function sessionInfoDto(ctx, user) {
  const now = new Date().toISOString();
  return {
    PlayState: { CanSeek: false, IsPaused: false, IsMuted: false, RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' },
    AdditionalUsers: [],
    Capabilities: {
      PlayableMediaTypes: ['Video', 'Audio'],
      SupportedCommands: [],
      SupportsMediaControl: false,
      SupportsContentUploading: false,
      SupportsSync: false,
      SupportsPersistentIdentifier: true,
    },
    RemoteEndPoint: (deps && typeof deps.clientIp === 'function' ? deps.clientIp(ctx) : '') || '',
    PlayableMediaTypes: ['Video', 'Audio'],
    Id: `triboon-${user.id}`,
    UserId: jellyfinUserId(user),
    UserName: String(user.username || user.name || ''),
    Client: authQuoted(ctx, 'Client') || 'Jellyfin',
    LastActivityDate: now,
    LastPlaybackCheckIn: now,
    DeviceName: authQuoted(ctx, 'Device') || 'Device',
    DeviceId: authQuoted(ctx, 'DeviceId') || '',
    ApplicationVersion: authQuoted(ctx, 'Version') || '1.0',
    IsActive: true,
    SupportsMediaControl: false,
    SupportsRemoteControl: false,
    NowPlayingQueue: [],
    NowPlayingQueueFullItems: [],
    HasCustomDeviceName: false,
    ServerId: doorServerId(),
    SupportedCommands: [],
  };
}

function owns(ctx, id) {
  if (!id) return true;
  const raw = String(id).trim();
  const canon = canonicalUuid(raw);
  if (ctx.user && (ctx.user.role === 'admin' || String(ctx.user.id) === raw || jellyfinUserId(ctx.user) === canon)) return true;
  return false;
}

// The TV app only accepts item ids shaped like 8-4-4-4-12. Ours are short
// (m550, viewmovies, l{library}i{file}). Pack the short id into that shape
// and unpack it when the app asks for the same poster again. Clients may also
// send 32-hex unhyphenated GUIDs (Jellyfin "N" format); normalize both shapes.
const ITEM_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ITEM_UUID_PLAIN = /^[0-9a-f]{32}$/i;

function canonicalUuid(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (ITEM_UUID.test(s)) return s;
  if (ITEM_UUID_PLAIN.test(s)) {
    return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
  }
  return s;
}

function zeroTail(buf, from) {
  for (let i = from; i < 16; i++) if (buf[i] !== 0) return false;
  return true;
}

function uuidFromBytes(buf) {
  const hex = buf.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function u32(n) {
  const v = Number(n);
  if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) return null;
  return v;
}

function u16(n) {
  const v = Number(n);
  if (!Number.isInteger(v) || v < 0 || v > 0xffff) return null;
  return v;
}

function publicItemId(short) {
  const raw = String(short || '');
  const canon = canonicalUuid(raw);
  if (ITEM_UUID.test(canon)) return internalItemId(canon) === canon ? canon : publicItemId(internalItemId(canon));
  const id = raw;
  const buf = Buffer.alloc(16);
  let m;
  const tmdb = (kind, value) => {
    const n = u32(value);
    if (n == null) return false;
    buf[0] = kind;
    buf.writeUInt32BE(n, 1);
    return true;
  };
  if (id === 'viewmovies') buf[0] = 1;
  else if (id === 'viewshows') buf[0] = 2;
  else if (id === 'viewlivetv') buf[0] = 11;
  else if ((m = /^m(\d+)$/.exec(id)) && tmdb(3, m[1])) { /* movie */ }
  else if ((m = /^t(\d+)$/.exec(id)) && tmdb(4, m[1])) { /* series */ }
  else if ((m = /^n(\d+)s(\d+)$/.exec(id)) && tmdb(5, m[1]) && u16(m[2]) != null) buf.writeUInt16BE(u16(m[2]), 5);
  else if ((m = /^e(\d+)s(\d+)e(\d+)$/.exec(id)) && tmdb(6, m[1]) && u16(m[2]) != null && u16(m[3]) != null) {
    buf.writeUInt16BE(u16(m[2]), 5);
    buf.writeUInt16BE(u16(m[3]), 7);
  } else if ((m = /^p(\d+)$/.exec(id)) && tmdb(7, m[1])) { /* person */ }
  else if ((m = /^l([0-9a-f]{10})i(\d+)s(\d+)$/i.exec(id)) && u32(m[2]) != null && u16(m[3]) != null) {
    buf[0] = 10;
    Buffer.from(m[1], 'hex').copy(buf, 1);
    buf.writeUInt32BE(u32(m[2]), 6);
    buf.writeUInt16BE(u16(m[3]), 10);
  } else if ((m = /^l([0-9a-f]{10})i(\d+)$/i.exec(id)) && u32(m[2]) != null) {
    buf[0] = 9;
    Buffer.from(m[1], 'hex').copy(buf, 1);
    buf.writeUInt32BE(u32(m[2]), 6);
  } else if ((m = /^l([0-9a-f]{10})$/i.exec(id))) {
    buf[0] = 8;
    Buffer.from(m[1], 'hex').copy(buf, 1);
  } else {
    const hash = crypto.createHash('sha256').update(`triboon-jf-item:${id}`).digest().subarray(0, 16);
    hash[0] = 15;
    return uuidFromBytes(hash);
  }
  return uuidFromBytes(buf);
}

function internalItemId(incoming) {
  const stripped = stripVersionSuffix(incoming);
  const id = canonicalUuid(stripped);
  if (!ITEM_UUID.test(id)) return stripped;
  const buf = Buffer.from(id.replace(/-/g, ''), 'hex');
  const kind = buf[0];
  const n = buf.readUInt32BE(1);
  const lib = buf.subarray(1, 6).toString('hex');
  if (kind === 1 && zeroTail(buf, 1)) return 'viewmovies';
  if (kind === 2 && zeroTail(buf, 1)) return 'viewshows';
  if (kind === 11 && zeroTail(buf, 1)) return 'viewlivetv';
  if (kind === 3 && zeroTail(buf, 5)) return `m${n}`;
  if (kind === 4 && zeroTail(buf, 5)) return `t${n}`;
  if (kind === 5 && zeroTail(buf, 7)) return `n${n}s${buf.readUInt16BE(5)}`;
  if (kind === 6 && zeroTail(buf, 9)) return `e${n}s${buf.readUInt16BE(5)}e${buf.readUInt16BE(7)}`;
  if (kind === 7 && zeroTail(buf, 5)) return `p${n}`;
  if (kind === 8 && zeroTail(buf, 6)) return `l${lib}`;
  if (kind === 9 && zeroTail(buf, 10)) return `l${lib}i${buf.readUInt32BE(6)}`;
  if (kind === 10 && zeroTail(buf, 12)) return `l${lib}i${buf.readUInt32BE(6)}s${buf.readUInt16BE(10)}`;
  return id;
}

function stampItem(item) {
  if (!item || typeof item !== 'object') return item;
  if (item.Id) {
    const short = internalItemId(item.Id);
    item.Id = publicItemId(short);
    if (item.UserData && typeof item.UserData === 'object') {
      item.UserData.PlaybackPositionTicks = Math.trunc(Number(item.UserData.PlaybackPositionTicks) || 0);
      item.UserData.PlayCount = Math.trunc(Number(item.UserData.PlayCount) || 0);
      item.UserData.IsFavorite = !!item.UserData.IsFavorite;
      item.UserData.Played = !!item.UserData.Played;
      item.UserData.Key = short;
      item.UserData.ItemId = item.Id;
    }
  }
  for (const key of [
    'ParentId', 'SeriesId', 'SeasonId', 'ParentBackdropItemId', 'ParentThumbItemId',
    'ChannelId', 'ParentLogoItemId', 'ParentArtItemId', 'ParentPrimaryImageItemId', 'AlbumId',
  ]) {
    if (typeof item[key] === 'string' && item[key]) item[key] = publicItemId(item[key]);
  }
  if (Array.isArray(item.People)) item.People.forEach(stampItem);
  // Android TV 0.19 carries the last audio language into the next play and
  // reads it from the item's first source before PlaybackInfo. Roku MovieDetails.bs
  // also loops MediaSources without checking Type === 'Video'. PlaybackInfo swaps in the real source.
  if ((item.Type === 'Movie' || item.Type === 'Episode' || item.Type === 'Video') && item.Id
    && !(Array.isArray(item.MediaSources) && item.MediaSources.length)) {
    item.MediaSources = [placeholderSource(item.Id, item.RunTimeTicks)];
  }
  if (Array.isArray(item.MediaSources)) item.MediaSourceCount = item.MediaSources.length;
  rokuDetailLists(item);
  return item;
}

// Jellyfin Roku loops these lists with no check (MovieDetails.bs reads
// itemData.mediaStreams and itemData.people, TVSeriesDetails.bs reads
// itemData.studios.count()). A real server always sends them, empty when it
// has nothing. A missing one is a BrightScript crash that closes the channel
// the moment a title page opens.
const LISTED_TYPES = new Set(['Movie', 'Episode', 'Series', 'Season', 'Video']);

function rokuDetailLists(item) {
  if (!item.Id || !LISTED_TYPES.has(item.Type)) return;
  for (const key of ['People', 'Genres', 'Studios', 'GenreItems', 'Taglines']) {
    if (!Array.isArray(item[key])) item[key] = [];
  }
  if (item.Type === 'Series' && !Array.isArray(item.AirDays)) item.AirDays = [];
  if ((item.Type === 'Movie' || item.Type === 'Episode' || item.Type === 'Video') && !Array.isArray(item.MediaStreams)) {
    const first = Array.isArray(item.MediaSources) && item.MediaSources[0];
    item.MediaStreams = first && Array.isArray(first.MediaStreams) ? first.MediaStreams : [];
  }
}

function stripVersionSuffix(id) {
  return String(id || '').replace(/-(?:4k|1080p)$/i, '');
}

function requestedVersionQuality(sentId) {
  const s = String(sentId || '');
  if (/-4k$/i.test(s)) return '4k';
  if (/-1080p$/i.test(s)) return '1080p';
  return '';
}

function placeholderSource(id, runTimeTicks, opts = {}) {
  const name = opts.name || '1080p';
  const width = opts.width || 1920;
  const height = opts.height || 1080;
  const videoTitle = opts.videoTitle || (height >= 2000 ? '4K UHD' : '1080p HD');
  const rt = Number(runTimeTicks);
  return completeSource({
    Id: id,
    Name: name,
    Container: 'mp4',
    VideoType: 'VideoFile',
    IsRemote: false,
    DefaultAudioStreamIndex: 1,
    DefaultSubtitleStreamIndex: -1,
    RunTimeTicks: Number.isFinite(rt) && rt > 0 ? Math.trunc(rt) : null,
    MediaStreams: [
      completeStream({
        Index: 0, Type: 'Video', Codec: 'h264', IsDefault: true,
        Width: width, Height: height, VideoRange: 'SDR', VideoRangeType: 'SDR', DisplayTitle: videoTitle,
      }),
      completeStream({
        Index: 1, Type: 'Audio', Codec: 'aac', Channels: 2, Language: 'und',
        IsDefault: true, DisplayTitle: 'Auto (Original)',
      }),
    ],
  });
}

function attachCatalogVersions(ctx, item, parsed) {
  if (!item || !item.Id || !parsed || (parsed.type !== 'movie' && parsed.type !== 'episode')) return;
  if (!jellyfinAllows4kForRequest(ctx, null)) return;
  const baseId = publicItemId(item.Id);
  item.MediaSources = [
    placeholderSource(`${baseId}-1080p`, item.RunTimeTicks, { name: '1080p', videoTitle: '1080p HD', width: 1920, height: 1080 }),
    placeholderSource(`${baseId}-4k`, item.RunTimeTicks, { name: '4K', videoTitle: '4K UHD', width: 3840, height: 2160 }),
  ];
  item.MediaSourceCount = item.MediaSources.length;
  item.MediaStreams = item.MediaSources[0].MediaStreams;
}

// Item ids are short and stable. A movie is m550, a show is t1396, a season is
// n1396s2, an episode is e1396s2e5. Browsing these never mounts usenet.
function parseItemId(id) {
  const s = internalItemId(id).toLowerCase();
  let m = s.match(/^m(\d{1,10})$/);
  if (m) return { type: 'movie', tmdbId: Number(m[1]) };
  m = s.match(/^t(\d{1,10})$/);
  if (m) return { type: 'series', tmdbId: Number(m[1]) };
  m = s.match(/^n(\d{1,10})s(\d{1,5})$/);
  if (m && Number(m[2]) <= 0xffff) return { type: 'season', tmdbId: Number(m[1]), season: Number(m[2]) };
  m = s.match(/^e(\d{1,10})s(\d{1,5})e(\d{1,5})$/);
  if (m && Number(m[2]) <= 0xffff && Number(m[3]) <= 0xffff) {
    return { type: 'episode', tmdbId: Number(m[1]), season: Number(m[2]), episode: Number(m[3]) };
  }
  m = s.match(/^p(\d{1,10})$/);
  if (m) return { type: 'person', tmdbId: Number(m[1]) };
  m = s.match(/^l([a-f0-9]{8,40})i(\d{1,8})s(\d{1,5})$/);
  if (m && Number(m[3]) <= 0xffff) return { type: 'localseason', libId: m[1], idx: Number(m[2]), season: Number(m[3]) };
  m = s.match(/^l([a-f0-9]{8,40})i(\d{1,8})$/);
  if (m) return { type: 'local', libId: m[1], idx: Number(m[2]) };
  m = s.match(/^l([a-f0-9]{8,40})$/);
  if (m) return { type: 'locallib', libId: m[1] };
  return null;
}

function pad2(n) { return String(n).padStart(2, '0'); }

// The loading card is always a 2 second piece. A shorter label still sends
// that whole 2 second file, and the phone then jumps onto the wrong cut.
const RESUME_PAD_SECONDS = 2;

// How far into the real picture the saved minute should sit. The phone
// restarts the same second when the jump lands on a cut, including the last
// few milliseconds of a piece. Sit in the middle of a piece the phone
// already has. Pad pieces stay whole 2 second steps, so this distance is
// the saved minute minus a multiple of 2.
function resumeOffsetSeconds(start, durations) {
  const durs = (durations || []).filter((n) => n > 0.05);
  if (!(start >= 1) || !durs.length) return 0;
  let covered = 0;
  for (const dur of durs) {
    covered += dur;
    if (covered >= 12) break;
  }
  let best = 0;
  let bestGap = 0;
  const first = start % RESUME_PAD_SECONDS;
  const last = Math.min(start - 0.5, Math.max(covered, RESUME_PAD_SECONDS));
  for (let offset = first; offset <= last + 0.001; offset += RESUME_PAD_SECONDS) {
    if (offset < 0.5) continue;
    let at = 0;
    for (const dur of durs) {
      const end = at + dur;
      const gap = Math.min(offset - at, end - offset);
      if (offset + 0.001 >= at + 0.35 && offset <= end - 0.35 && gap > bestGap) {
        bestGap = gap;
        best = offset;
        break;
      }
      at = end;
      if (at > offset + 0.001) break;
    }
  }
  if (best >= 0.5) return Math.round(best * 1000) / 1000;
  // Even pieces put every 2 second step on a cut. Use the next piece's
  // start. That is still after the loading card, and it is a clean picture.
  const stepped = first >= 0.5 ? first : first + RESUME_PAD_SECONDS;
  if (stepped >= 0.5 && stepped < start) return Math.round(stepped * 1000) / 1000;
  return 0;
}

// The phone seeks to the saved minute. ffmpeg already starts the picture there, but the
// playlist clock would still say 0, so the phone waits until that many seconds exist.
// Quiet pieces fill the clock in whole 2 second steps. The jump then sits in
// the middle of a real piece, not on a cut.
function resumeClockPlaylist(raw, startSeconds) {
  const start = Number(startSeconds) || 0;
  if (!(start >= 1)) return String(raw || '');
  const text = String(raw || '');
  // Never inject fMP4 padinit.mp4/pad.m4s into an MPEG-TS (.ts) playlist.
  if (/^seg\d+\.ts\b/m.test(text) && !/#EXT-X-MAP:/m.test(text)) return text;
  const lines = text.split(/\r?\n/);
  const durs = [];
  let inf = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!/^#EXTINF:/.test(lines[i])) continue;
    if (inf < 0) inf = text.search(/^#EXTINF:/m);
    if (/^seg\d+\.(?:m4s|ts)/.test(String(lines[i + 1] || ''))) {
      const row = lines[i].match(/^#EXTINF:([0-9.]+),/);
      durs.push(row ? Number(row[1]) || 0 : 0);
    }
  }
  const padFor = Math.max(0, Math.round((start - resumeOffsetSeconds(start, durs)) * 1000) / 1000);
  const pushPads = (into) => {
    let left = padFor;
    while (left > 0.01) {
      const dur = Math.min(RESUME_PAD_SECONDS, left);
      into.push(`#EXTINF:${dur.toFixed(3)},`, 'pad.m4s');
      left = Math.round((left - dur) * 1000) / 1000;
    }
  };
  // No picture pieces yet. Still answer at once so the phone does not time out
  // while the movie is opening at the saved minute. The next list adds the picture.
  // A loading card is not the picture, so it does not count as a real piece.
  if (inf < 0 || durs.length === 0) {
    const base = inf < 0 && text.includes('#EXTM3U')
      ? text.replace(/\s*$/, '\n')
      : '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-INDEPENDENT-SEGMENTS\n';
    const pads = ['#EXT-X-MAP:URI="padinit.mp4"'];
    pushPads(pads);
    return `${base}${pads.join('\n')}\n`;
  }
  if (!(padFor > 0.01)) return text;
  const head = text.slice(0, inf);
  const map = (head.match(/#EXT-X-MAP:[^\r\n]*\r?\n/) || [''])[0];
  const pads = ['#EXT-X-MAP:URI="padinit.mp4"'];
  pushPads(pads);
  pads.push('#EXT-X-DISCONTINUITY');
  return `${head.replace(/#EXT-X-MAP:[^\r\n]*\r?\n/, '')}${pads.join('\n')}\n${map}${text.slice(inf)}`;
}

// The Loading card and the resume pads move the phone's clock away from the
// movie's clock. Captions are timed to the movie, so they need the same move.
// Card: 6s of card, movie 0:00 plays at clock 6s, captions go 6s later.
// Resume: pads stop short of the saved minute, captions go that much earlier.
function playlistClockShift(raw, movieStartSeconds = 0) {
  let clock = 0;
  const lines = String(raw || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i].match(/^#EXTINF:([0-9.]+),/);
    if (!row) continue;
    if (/^seg\d+\.(?:m4s|ts)/.test(String(lines[i + 1] || ''))) {
      return Math.round((clock - (Number(movieStartSeconds) || 0)) * 1000) / 1000;
    }
    clock += Number(row[1]) || 0;
  }
  return null;
}

// The phone draws the bar from the playlist. A list that only contains the
// pieces made so far looks like a short movie, and a drag stops at the end
// of that short piece. Name every remaining piece through the real runtime
// and close the list, so the bar is the whole movie. Pieces that are not
// encoded yet are filled when the phone asks for them.
function fullTimelinePlaylist(raw, durationSeconds, segmentSeconds = 2, segExt = 'm4s') {
  const duration = Number(durationSeconds) || 0;
  const step = Number(segmentSeconds) > 0 ? Number(segmentSeconds) : 2;
  const ext = segExt === 'ts' ? 'ts' : 'm4s';
  const text = String(raw || '');
  if (!(duration >= 1) || duration > 10 * 3600 || !/#EXTINF:/.test(text)) return text;
  const body = text.replace(/^#EXT-X-ENDLIST\s*$/m, '').replace(/\s*$/, '\n');
  const durs = [...body.matchAll(/^#EXTINF:([0-9.]+),/gm)].map((row) => Number(row[1]) || 0);
  let sum = durs.reduce((total, n) => total + n, 0);
  let maxIdx = -1;
  for (const row of body.matchAll(/^seg(\d+)\.(?:m4s|ts)$/gm)) {
    const n = parseInt(row[1], 10);
    if (n > maxIdx) maxIdx = n;
  }
  const lines = [];
  let idx = maxIdx + 1;
  while (sum < duration - 0.05 && idx < 20000) {
    const dur = Math.min(step, Math.round((duration - sum) * 1000) / 1000);
    if (!(dur > 0.01)) break;
    lines.push(`#EXTINF:${dur.toFixed(3)},`, `seg${String(idx).padStart(5, '0')}.${ext}`);
    sum += dur;
    idx += 1;
  }
  let out = body;
  if (lines.length) out += `${lines.join('\n')}\n`;
  if (!/#EXT-X-ENDLIST/.test(out)) out += '#EXT-X-ENDLIST\n';
  return out;
}

const resumeOrigin = new Map();

function rememberResumeOrigin(uid, itemId, seconds, opts = {}) {
  const key = watchKeyFromId(itemId);
  if (!uid || !key) return;
  const k = `${uid}:${key}`;
  resumeOrigin.delete(k);
  resumeOrigin.set(k, {
    origin: Math.max(0, Number(seconds) || 0),
    absolute: false,
    zeroBased: !!opts.zeroBased,
  });
  while (resumeOrigin.size > 500) resumeOrigin.delete(resumeOrigin.keys().next().value);
}

function clearResumeOrigin(uid, itemId) {
  const key = watchKeyFromId(itemId);
  if (!uid || !key) return;
  resumeOrigin.delete(`${uid}:${key}`);
}

function progressSeconds(uid, itemId, reported) {
  const key = watchKeyFromId(itemId);
  const entry = key && uid ? resumeOrigin.get(`${uid}:${key}`) : null;
  const origin = entry ? entry.origin : 0;
  const pos = Math.max(0, Math.round(Number(reported) || 0));
  if (origin >= 1) {
    if (entry && entry.zeroBased) return pos + origin;
    if (pos + 15 >= origin) {
      // Once the player reports on the full movie timeline, later smaller
      // timestamps are genuine backward seeks rather than a 0-based clock.
      if (entry) entry.absolute = true;
      return pos;
    }
    if (entry && entry.absolute) return pos;
    return pos + origin;
  }
  return pos;
}

function posterUrl(file, kind, reqSize = 0) {
  const p = String(file || '');
  if (!p.startsWith('/')) return '';
  const n = Number(reqSize) || 0;
  const size = kind === 'backdrop'
    ? (n > 0 && n <= 780 ? 'w780' : 'w1280')
    : (n > 0 && n <= 342 ? 'w342' : 'w500');
  const loc = `https://image.tmdb.org/t/p/${size}${p}`;
  // Only the picture host. A folder name must not become a fetch to somewhere else.
  if (!/^https:\/\/image\.tmdb\.org\/t\/p\/w\d+\/[A-Za-z0-9._~/-]+$/.test(loc)) return '';
  return loc;
}

const posterAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 24 });
const posterCache = new Map();
const posterInflight = new Map();
const POSTER_BYTES_MAX = 2 * 1024 * 1024;
const POSTER_CACHE_CAP = 500;
const POSTER_CACHE_BYTES_MAX = 32 * 1024 * 1024;
let posterCacheBytes = 0;

function posterCacheGet(loc) {
  const hit = posterCache.get(loc);
  if (!hit) return null;
  posterCache.delete(loc);
  posterCache.set(loc, hit);
  return hit;
}

function posterCacheSet(loc, entry) {
  if (!entry || !entry.body) return;
  const prev = posterCache.get(loc);
  if (prev) {
    posterCacheBytes = Math.max(0, posterCacheBytes - prev.body.length);
    posterCache.delete(loc);
  }
  posterCache.set(loc, entry);
  posterCacheBytes += entry.body.length;
  while (posterCache.size > POSTER_CACHE_CAP || posterCacheBytes > POSTER_CACHE_BYTES_MAX) {
    const oldestKey = posterCache.keys().next().value;
    if (oldestKey === undefined) break;
    const old = posterCache.get(oldestKey);
    posterCache.delete(oldestKey);
    if (old && old.body) posterCacheBytes = Math.max(0, posterCacheBytes - old.body.length);
  }
}

const tmdbArtCache = new Map();
const TMDB_ART_CAP = 4000;
function rememberTmdbArt(key, patch) {
  if (!key || !patch) return;
  const prev = tmdbArtCache.get(key) || {};
  const next = {
    poster: (typeof patch.poster === 'string' && patch.poster.startsWith('/')) ? patch.poster : (prev.poster || ''),
    backdrop: (typeof patch.backdrop === 'string' && patch.backdrop.startsWith('/')) ? patch.backdrop : (prev.backdrop || ''),
  };
  if (!next.poster && !next.backdrop) return;
  tmdbArtCache.delete(key);
  tmdbArtCache.set(key, next);
  while (tmdbArtCache.size > TMDB_ART_CAP) tmdbArtCache.delete(tmdbArtCache.keys().next().value);
}

function imageType(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

function fetchPosterBytes(loc, hops = 0) {
  return new Promise((resolve) => {
    if (!loc || hops > 2) return resolve(null);
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; resolve(v); };
    const req = https.get(loc, { agent: posterAgent, headers: { 'user-agent': 'Triboon', accept: 'image/*' }, timeout: 8000 }, (res) => {
      const next = res.statusCode >= 300 && res.statusCode < 400 ? String(res.headers.location || '') : '';
      if (next) {
        res.resume();
        if (!next.startsWith('https://image.tmdb.org/')) return finish(null);
        return finish(fetchPosterBytes(next, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return finish(null); }
      const chunks = [];
      let size = 0;
      let tooBig = false;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > POSTER_BYTES_MAX) { tooBig = true; req.destroy(); finish(null); return; }
        chunks.push(chunk);
      });
      res.on('error', () => finish(null));
      res.on('close', () => { if (!res.complete) finish(null); });
      res.on('end', () => {
        if (tooBig || !res.complete) return finish(null);
        const body = Buffer.concat(chunks);
        const type = imageType(body);
        finish(type ? { type, body } : null);
      });
    });
    req.on('error', () => finish(null));
    req.on('timeout', () => { req.destroy(); finish(null); });
  });
}

function jellyfinDefaultDisplayCustomPrefs() {
  return {
    useEpisodeImagesInNextUpAndResume: 'true',
    enableNextVideoInfoOverlay: 'true',
    enableVideoRemainingTime: 'true',
  };
}

// The TV asked this server for the picture. Hand back the bytes. A jump to
// image.tmdb.org is a different site, and the house Wi-Fi app leaves it blank.
async function sendPoster(ctx, cors, file, wide) {
  const { send } = deps;
  const q = ctx && ctx.url && ctx.url.searchParams;
  const rawW = parseInt(qGet(q, 'fillWidth', 'maxWidth', 'width') || '0', 10) || 0;
  const rawH = parseInt(qGet(q, 'fillHeight', 'maxHeight', 'height') || '0', 10) || 0;
  const askW = Math.max(rawW, !wide && rawH > 0 ? Math.round(rawH * 0.67) : 0);
  const loc = posterUrl(file, wide ? 'backdrop' : 'poster', askW);
  if (!loc) return send(ctx.res, 404, { error: 'not found' }, cors);
  if (process.env.TRIBOON_POSTER_STUB === '1') {
    const body = Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]);
    ctx.res.writeHead(200, {
      ...cors,
      'content-type': 'image/jpeg',
      'content-length': body.length,
      'cache-control': 'public, max-age=86400',
      'x-triboon-poster': String(file || ''),
    });
    return ctx.req.method === 'HEAD' ? ctx.res.end() : ctx.res.end(body);
  }
  let fetched = posterCacheGet(loc);
  if (!fetched) {
    let job = posterInflight.get(loc);
    if (!job) {
      job = fetchPosterBytes(loc).finally(() => { posterInflight.delete(loc); });
      posterInflight.set(loc, job);
    }
    fetched = await job;
    if (fetched) posterCacheSet(loc, fetched);
  }
  if (!fetched) return send(ctx.res, 404, { error: 'not found' }, cors);
  ctx.res.writeHead(200, {
    ...cors,
    'content-type': fetched.type,
    'content-length': fetched.body.length,
    'cache-control': 'public, max-age=86400',
  });
  return ctx.req.method === 'HEAD' ? ctx.res.end() : ctx.res.end(fetched.body);
}

function ticks(minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 60 * 10000000);
}

function shelfCoverFile(which) {
  if (typeof deps.jellyfinCoverFile === 'function') {
    const custom = deps.jellyfinCoverFile(which);
    if (custom && fs.existsSync(custom)) return custom;
  }
  const names = {
    shows: 'shows.png',
    library: 'library.png',
    'custom-movies': 'custom-movies.jpg',
    'custom-shows': 'custom-shows.jpg',
  };
  const name = names[which] || 'movies.png';
  const file = path.join(__dirname, '..', 'web', 'jellyfin-covers', name);
  return fs.existsSync(file) ? file : '';
}

function coverArtTag(poster, cover) {
  const which = cover || (poster === 'xshow' ? 'custom-shows' : poster === 'xmovie' ? 'custom-movies' : 'library');
  const file = typeof deps.jellyfinCoverFile === 'function' ? deps.jellyfinCoverFile(which) : '';
  let stamp = '';
  if (file) {
    try { stamp = String(Math.floor(fs.statSync(file).mtimeMs)); } catch { stamp = ''; }
  }
  if (poster === 'shelf' || poster === 'home') return stamp ? `home${stamp}` : 'home1';
  if (poster === 'xmovie' || poster === 'xshow') return stamp ? `${poster}${stamp}` : poster;
  return 'p';
}

// A person's own folder is not the built-in Movies or Shows card.
// Movie folders get the popcorn picture. Show folders get the cinema sign.
// Music, sports, and other folders keep the Library shelf.
function shelfCoverForKind(kind) {
  if (kind === 'tv') return 'custom-shows';
  if (kind === 'movie') return 'custom-movies';
  return 'library';
}

// The home cards are JPEG photos saved with a .png name. Roku and Android TV
// trust the label and die while drawing the first row. The emulator sniffs
// the bytes and keeps going. The label has to match the bytes.
const imageMimeCache = new Map();
function imageMime(file, mtimeMs = 0) {
  const key = mtimeMs ? `${file}:${mtimeMs}` : file;
  const hit = imageMimeCache.get(key);
  if (hit) return hit;
  let buf = null;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      buf = Buffer.alloc(12);
      fs.readSync(fd, buf, 0, 12, 0);
    } finally { fs.closeSync(fd); }
  } catch { buf = null; }
  let mime = '';
  if (buf && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) mime = 'image/jpeg';
  else if (buf && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) mime = 'image/png';
  else if (buf && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') mime = 'image/webp';
  else if (/\.png$/i.test(file)) mime = 'image/png';
  else if (/\.webp$/i.test(file)) mime = 'image/webp';
  else mime = 'image/jpeg';
  if (imageMimeCache.size > 256) imageMimeCache.delete(imageMimeCache.keys().next().value);
  imageMimeCache.set(key, mime);
  return mime;
}

function localPicture(ctx, libId, idx, wide) {
  if (typeof deps.localImage !== 'function') return null;
  return deps.localImage(ctx, libId, idx, wide) || (wide ? deps.localImage(ctx, libId, idx, false) : null);
}

function episodePicture(ctx, libId, idx, wide) {
  const own = localPicture(ctx, libId, idx, wide);
  if (own) return own;
  if (typeof deps.localOne !== 'function') return null;
  const row = deps.localOne(ctx, libId, idx);
  const showIdx = row && row.kind === 'episode' ? Number(row.showIdx) : NaN;
  if (!Number.isInteger(showIdx) || showIdx === Number(idx)) return null;
  return localPicture(ctx, libId, showIdx, wide);
}

function isoDateOnly(raw) {
  const s = String(raw || '').trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? `${s.slice(0, 10)}T00:00:00.0000000Z` : null;
}

function baseItem(fields) {
  const imageTags = {};
  const homeArt = fields.poster === 'shelf' || fields.poster === 'home';
  const extraArt = fields.poster === 'xmovie' || fields.poster === 'xshow';
  const episodeArt = fields.type === 'Episode';
  const shelfTag = (homeArt || extraArt) ? coverArtTag(fields.poster, fields.cover) : '';
  if (fields.poster) imageTags.Primary = shelfTag || (episodeArt ? 'still1' : fields.poster === 'local' ? 'disk2' : 'p');
  if (fields.thumb) imageTags.Thumb = shelfTag || (episodeArt ? 'still1' : 't');
  const seriesId = fields.extra && fields.extra.SeriesId;
  const episodeParentArt = episodeArt && seriesId ? {
    SeriesPrimaryImageTag: fields.poster === 'local' ? 'disk2' : 'p',
    ParentBackdropItemId: seriesId,
    ParentBackdropImageTags: ['b'],
  } : {};
  const yearNum = Number(fields.year);
  const prodYear = Number.isFinite(yearNum) && yearNum > 0 ? Math.trunc(yearNum) : null;
  const runTime = fields.extra && fields.extra.RunTimeTicks !== undefined
    ? fields.extra.RunTimeTicks
    : ticks(fields.runtime);
  return stampItem({
    ServerId: doorServerId(),
    MediaType: 'Unknown',
    ImageTags: imageTags,
    BackdropImageTags: fields.backdrop ? [episodeArt ? 'still1' : 'b'] : [],
    PrimaryImageAspectRatio: fields.aspect || (fields.poster ? 0.6666667 : null),
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
    // Never emit ChildCount: 0 on Episodes — jellyfin-web's cardBuilder skips ImageTags.Primary
    // whenever Type === "Episode" && ChildCount === 0, hiding every episode thumbnail.
    ...(episodeArt ? {} : { ChildCount: Math.max(0, Math.trunc(Number(fields.childCount) || 0)) }),
    ...episodeParentArt,
    ...fields.extra,
    Name: String(fields.name || ''),
    Id: fields.id,
    Type: fields.type,
    Overview: String(fields.overview || ''),
    ProductionYear: prodYear,
    PremiereDate: isoDateOnly(fields.premiere),
    RunTimeTicks: runTime,
  });
}

function named(list) {
  return (Array.isArray(list) ? list : []).map((row) => row && row.name).filter(Boolean);
}

function certification(row, kind) {
  if (kind === 'movie') {
    const results = row.release_dates && row.release_dates.results;
    const us = Array.isArray(results) && results.find((entry) => entry.iso_3166_1 === 'US');
    const hit = us && Array.isArray(us.release_dates) && us.release_dates.find((entry) => entry.certification);
    return (hit && hit.certification) || '';
  }
  const results = row.content_ratings && row.content_ratings.results;
  const us = Array.isArray(results) && results.find((entry) => entry.iso_3166_1 === 'US');
  return (us && us.rating) || '';
}

function personDto(row, type, role) {
  if (!row || !row.id || !row.name) return null;
  const person = { Name: row.name, Id: `p${row.id}`, Type: type, Role: role || type };
  if (row.profile_path) {
    person.PrimaryImageTag = 'p';
    rememberTmdbArt(`p${row.id}`, { poster: row.profile_path });
  }
  return stampItem(person);
}

function peopleOf(credits) {
  if (!credits) return [];
  const out = [];
  const seen = new Set();
  for (const row of credits.crew || []) {
    if (!row || (row.job !== 'Director' && row.job !== 'Writer')) continue;
    const person = personDto(row, row.job, row.job);
    if (person && !seen.has(person.Id)) { seen.add(person.Id); out.push(person); }
  }
  for (const row of (credits.cast || []).slice(0, 15)) {
    const person = personDto(row, 'Actor', row.character || 'Actor');
    if (person && !seen.has(person.Id)) { seen.add(person.Id); out.push(person); }
  }
  return out;
}

// List rows stay light. A details page has genres, a star rating, the US
// rating, the studio, and the cast, which is what the Jellyfin page paints.
const NAMED_GUID_MAP = new Map();
const NAMED_GUID_CAP = 500;
function rememberNamedGuid(guid, entry) {
  if (NAMED_GUID_MAP.has(guid)) return;
  if (NAMED_GUID_MAP.size >= NAMED_GUID_CAP) {
    const first = NAMED_GUID_MAP.keys().next().value;
    if (first) NAMED_GUID_MAP.delete(first);
  }
  NAMED_GUID_MAP.set(guid, entry);
}

function nameGuid(name) {
  const raw = String(name);
  const hex = crypto.createHash('sha1').update(`triboon-name:${raw}`).digest('hex');
  // Reserve leading byte 0x0e for named Genre/Studio GUIDs so they can never
  // collide with packed item kinds (0x01..0x0d, 0x0f) in internalItemId().
  const guid = `0e${hex.slice(2, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  if (raw.startsWith('studio:')) rememberNamedGuid(guid, { type: 'Studio', name: raw.slice(7) });
  else rememberNamedGuid(guid, { type: 'Genre', name: raw });
  return guid;
}

function jellyfinStatus(rawStatus, kind) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'returning series' || s === 'continuing' || s === 'in production' || s === 'pilot') return 'Continuing';
  if (s === 'ended' || s === 'canceled' || s === 'cancelled') return 'Ended';
  if (s === 'planned' || s === 'rumored' || s === 'post production' || s === 'unreleased') return 'Unreleased';
  return kind === 'tv' ? 'Continuing' : '';
}

function detailExtra(row, kind) {
  const extra = {};
  const genres = named(row.genres);
  if (genres.length) {
    extra.Genres = genres;
    extra.GenreItems = genres.map((name) => ({ Name: name, Id: nameGuid(name) }));
  }
  if (Number(row.vote_average) > 0) extra.CommunityRating = Math.round(Number(row.vote_average) * 10) / 10;
  const cert = certification(row, kind);
  if (cert) extra.OfficialRating = cert;
  const studios = named(row.production_companies);
  if (studios.length) extra.Studios = studios.map((name) => ({ Name: name, Id: nameGuid(`studio:${name}`) }));
  if (row.tagline) extra.Taglines = [row.tagline];
  const st = jellyfinStatus(row.status, kind);
  if (st) extra.Status = st;
  const people = peopleOf(row.credits);
  if (people.length) extra.People = people;
  if (row.original_title || row.original_name) extra.OriginalTitle = row.original_title || row.original_name;
  return extra;
}

function movieItem(row) {
  const year = Number(String(row.release_date || '').slice(0, 4)) || null;
  rememberTmdbArt(`m${row.id}`, { poster: row.poster_path, backdrop: row.backdrop_path });
  return baseItem({
    id: `m${row.id}`, name: row.title || row.name || '', type: 'Movie',
    overview: row.overview || '', year, premiere: row.release_date || null,
    runtime: row.runtime, poster: row.poster_path, backdrop: row.backdrop_path, aspect: 0.6666667, childCount: 0,
    extra: { MediaType: 'Video', LocationType: 'Remote', ...detailExtra(row, 'movie') },
  });
}

function seriesItem(row) {
  const year = Number(String(row.first_air_date || '').slice(0, 4)) || null;
  rememberTmdbArt(`t${row.id}`, { poster: row.poster_path, backdrop: row.backdrop_path });
  return baseItem({
    id: `t${row.id}`, name: row.name || row.title || '', type: 'Series',
    overview: row.overview || '', year, premiere: row.first_air_date || null,
    poster: row.poster_path, backdrop: row.backdrop_path, aspect: 0.6666667,
    childCount: Number(row.number_of_seasons) || 0,
    extra: { IsFolder: true, ...detailExtra(row, 'tv') },
  });
}

async function tmdbGet(path) {
  if (!deps.tmdb || typeof deps.tmdb.get !== 'function') return null;
  try { return await deps.tmdb.get(path); } catch { return null; }
}

function queryInt(q, names, fallback) {
  const raw = qGet(q, ...names);
  if (raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function windowOf(ctx) {
  const q = ctx.url && ctx.url.searchParams;
  const start = Math.max(0, queryInt(q, ['StartIndex', 'startIndex'], 0));
  const rawLimit = queryInt(q, ['Limit', 'limit'], 40);
  const limit = rawLimit === 0 ? 0 : Math.min(100, Math.max(1, rawLimit));
  return { start, limit };
}

const GENRE_BY_ID = {
  28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime', 99: 'Documentary',
  18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History', 27: 'Horror', 10402: 'Music',
  9648: 'Mystery', 10749: 'Romance', 878: 'Science Fiction', 10770: 'TV Movie', 53: 'Thriller',
  10752: 'War', 37: 'Western', 10759: 'Action & Adventure', 10762: 'Kids', 10763: 'News',
  10764: 'Reality', 10765: 'Sci-Fi & Fantasy', 10766: 'Soap', 10767: 'Talk', 10768: 'War & Politics',
};
const GENRE_BY_NAME = new Map(Object.entries(GENRE_BY_ID).map(([id, name]) => [name.toLowerCase(), Number(id)]));
const GENRE_BY_GUID = new Map(Object.entries(GENRE_BY_ID).map(([id, name]) => [nameGuid(name), Number(id)]));

function listParam(q, names) {
  const all = qGetAll(q, ...names);
  if (!all.length) return [];
  return all.flatMap((raw) => String(raw).split(/[|,]/).map((part) => part.trim()).filter(Boolean));
}

function queryView(ctx) {
  const q = ctx.url && ctx.url.searchParams;
  const sortBy = String(qGet(q, 'SortBy', 'sortBy') || '');
  const sortOrder = String(qGet(q, 'SortOrder', 'sortOrder') || 'Ascending');
  const filters = listParam(q, ['Filters', 'filters']).map((part) => part.toLowerCase());
  const isFav = qGet(q, 'IsFavorite', 'isFavorite').toLowerCase();
  if (isFav === 'true' && !filters.includes('isfavorite')) filters.push('isfavorite');
  const isPlayed = qGet(q, 'IsPlayed', 'isPlayed').toLowerCase();
  if (isPlayed === 'true' && !filters.includes('isplayed')) filters.push('isplayed');
  if (isPlayed === 'false' && !filters.includes('isunplayed')) filters.push('isunplayed');
  const isResumable = qGet(q, 'IsResumable', 'isResumable').toLowerCase();
  if (isResumable === 'true' && !filters.includes('isresumable')) filters.push('isresumable');
  return {
    sortBy,
    asc: /asc/i.test(sortOrder),
    filters,
    genres: listParam(q, ['Genres', 'genres']),
    genreIds: listParam(q, ['GenreIds', 'genreIds']).map((part) => {
      const byGuid = GENRE_BY_GUID.get(canonicalUuid(part));
      if (byGuid) return byGuid;
      return /^\d+$/.test(part) ? parseInt(part, 10) : 0;
    }).filter((n) => n > 0),
    years: listParam(q, ['Years', 'years']).map((part) => parseInt(part, 10)).filter(Boolean),
    starts: String(qGet(q, 'NameStartsWith', 'nameStartsWith') || ''),
    startsOrGreater: String(qGet(q, 'NameStartsWithOrGreater', 'nameStartsWithOrGreater') || ''),
    before: String(qGet(q, 'NameLessThan', 'nameLessThan') || ''),
    search: String(qGet(q, 'SearchTerm', 'searchTerm') || ''),
  };
}

const TV_GENRE_ALIAS = {
  action: 10759, adventure: 10759, 'action & adventure': 10759,
  'science fiction': 10765, fantasy: 10765, 'sci-fi & fantasy': 10765,
  kids: 10762, news: 10763, reality: 10764, soap: 10766, talk: 10767,
  war: 10768, 'war & politics': 10768,
};
const MOVIE_GENRE_ALIAS = {
  'action & adventure': 28,
  'sci-fi & fantasy': 878,
  kids: 10751,
  'war & politics': 10752,
};

function genreIdsFromNames(names, kind) {
  return (names || []).map((name) => {
    const key = String(name).toLowerCase();
    if (kind === 'series' || kind === 'tv') return (Object.hasOwn(TV_GENRE_ALIAS, key) && TV_GENRE_ALIAS[key]) || GENRE_BY_NAME.get(key);
    if (kind === 'movie') return (Object.hasOwn(MOVIE_GENRE_ALIAS, key) && MOVIE_GENRE_ALIAS[key]) || GENRE_BY_NAME.get(key);
    return GENRE_BY_NAME.get(key);
  }).filter(Boolean);
}

function sortKey(view) {
  return String(view && view.sortBy || '').toLowerCase().split(',')[0].trim();
}

function localSort(view) {
  const by = sortKey(view);
  const asc = !!(view && view.asc);
  if (!by) return 'title.asc';
  if (by.includes('datelastcontentadded')) return asc ? 'content.asc' : 'content.desc';
  if (by.includes('random')) return 'random';
  if (by.includes('runtime')) return asc ? 'runtime.asc' : 'runtime.desc';
  if (by.includes('community') || by.includes('critic')) return asc ? 'rating.asc' : 'rating.desc';
  if (by.includes('premier') || by.includes('productionyear')) return asc ? 'year.asc' : 'year.desc';
  if (by.includes('datecreated') || by.includes('dateplayed')) return asc ? 'added.asc' : 'added.desc';
  return asc ? 'title.asc' : 'title.desc';
}

function tmdbSort(kind, view) {
  const by = sortKey(view);
  if (!by) return 'popularity.desc';
  const dir = view.asc ? 'asc' : 'desc';
  if (by.includes('community') || by.includes('critic')) return `vote_average.${dir}`;
  if (by === 'sortname' || by === 'name' || by === 'seriessortname') {
    return kind === 'movie' ? `original_title.${dir}` : `original_name.${dir}`;
  }
  if (by.includes('premier') || by.includes('productionyear') || by.includes('datecreated') || by.includes('datelastcontentadded')) {
    return kind === 'movie' ? `primary_release_date.${dir}` : `first_air_date.${dir}`;
  }
  return 'popularity.desc';
}

// Person credits arrive as one mixed list. Keep partial dates at their actual
// precision and reject days that Date would silently roll into the next month.
function personCreditDate(row) {
  const date = String((row.media_type === 'tv' ? row.first_air_date : row.release_date) || '').trim();
  const parts = /^(\d{4})(?:-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?)?$/.exec(date);
  if (!parts || parts[1] === '0000') return '';
  if (parts[3] && new Date(date + 'T00:00:00Z').getUTCDate() !== Number(parts[3])) return '';
  return date;
}

function sortedPersonCredits(rows, q) {
  // Use the same first sort key as the catalog and its matching direction.
  const sortBy = (listParam(q, ['SortBy', 'sortBy'])[0] || '').toLowerCase();
  const asc = /^asc/i.test(listParam(q, ['SortOrder', 'sortOrder'])[0] || 'Ascending');
  const [field, order] = sortBy ? tmdbSort('movie', { sortBy, asc }).split('.') : ['primary_release_date', 'desc'];
  const ascending = sortBy === 'popularity' ? asc : order === 'asc';
  const ranked = rows.filter((row) => row && row.id).map((row) => {
    const popularity = Number(row.popularity) || 0;
    let value = popularity;
    if (field === 'primary_release_date') value = personCreditDate(row);
    else if (field === 'original_title') value = String(row.title || row.name || '');
    else if (field === 'vote_average') value = Number(row.vote_average) || 0;
    return { row, value, popularity };
  });
  return ranked.sort((a, b) => {
    if (field === 'primary_release_date' && !!a.value !== !!b.value) return a.value ? -1 : 1;
    const cmp = typeof a.value === 'string' ? a.value.localeCompare(b.value) : a.value - b.value;
    return (ascending ? cmp : -cmp) || b.popularity - a.popularity;
  });
}

function nameStartsWith(name, letter) {
  const want = String(letter || '').trim().toLowerCase();
  if (!want) return true;
  const raw = String(name || '').trim().toLowerCase();
  const stripped = raw.replace(/^(the|an|a)\s+/, '');
  return stripped.startsWith(want) || raw.startsWith(want);
}

function savedMatches(row, filters) {
  const played = !!(row && row.watched);
  const favorite = !!(row && row.favorite);
  const resumable = !!(row && !row.watched && Number(row.position) > 30);
  for (const filter of filters || []) {
    if (filter === 'isplayed' && !played) return false;
    if (filter === 'isunplayed' && played) return false;
    if (filter === 'isresumable' && !resumable) return false;
    if (filter === 'isfavorite' && !favorite) return false;
  }
  return true;
}

function watchFilters(filters) {
  return (filters || []).some((filter) => filter === 'isplayed' || filter === 'isunplayed' || filter === 'isresumable' || filter === 'isfavorite');
}

// The current Jellyfin TV app refuses to open a movie if any of these are missing.
// Roku MovieDetails.bs calls LCase(source.VideoType) with no null guard (instant crash if omitted!),
// and LoadVideoContentTask.bs skips TranscodingUrl whenever IsRemote=true && VideoType="VideoFile".
function completeSource(row) {
  return {
    Protocol: 'File',
    Type: 'Default',
    VideoType: 'VideoFile',
    Container: 'mp4',
    IsRemote: false,
    ReadAtNativeFramerate: false,
    IgnoreDts: false,
    IgnoreIndex: false,
    GenPtsInput: false,
    SupportsTranscoding: true,
    SupportsDirectStream: false,
    SupportsDirectPlay: false,
    IsInfiniteStream: false,
    RequiresOpening: false,
    RequiresClosing: false,
    RequiresLooping: false,
    SupportsProbing: true,
    UseMostCompatibleTranscodingProfile: false,
    TranscodingSubProtocol: 'http',
    HasSegments: false,
    RequiredHttpHeaders: {},
    MediaStreams: [],
    MediaAttachments: [],
    Formats: [],
    ...row,
  };
}

function completeStream(row) {
  const isVideo = row && row.Type === 'Video';
  const isAudio = row && row.Type === 'Audio';
  const isSub = row && row.Type === 'Subtitle';
  return {
    Codec: isVideo ? 'h264' : (isAudio ? 'aac' : (isSub ? 'webvtt' : '')),
    DisplayTitle: '',
    VideoRange: isVideo ? 'SDR' : 'Unknown',
    VideoRangeType: isVideo ? 'SDR' : 'Unknown',
    AudioSpatialFormat: 'None',
    IsInterlaced: false,
    IsDefault: false,
    IsForced: false,
    IsExternal: false,
    IsHearingImpaired: false,
    IsOriginal: false,
    IsTextSubtitleStream: false,
    SupportsExternalStream: false,
    ...row,
    IsDefault: !!(row && row.IsDefault === true),
    IsTextSubtitleStream: isSub,
    SupportsExternalStream: isSub && row.IsExternal !== false,
  };
}

function videoRangeType(track) {
  if (!track) return 'SDR';
  if (track.rangeType) return track.rangeType;
  return track.hdr ? 'HDR10' : 'SDR';
}

function videoRange(track) {
  return videoRangeType(track) === 'SDR' ? 'SDR' : 'HDR';
}

// ---------- direct play ----------
// Each Jellyfin app sends the formats its own player handles. When the file
// fits, the app plays the original bytes with seeking and its own buffer, and
// no ffmpeg runs here. Anything unsure stays on the encoded HLS copy.
const CONTAINER_NAMES = {
  mkv: ['mkv', 'matroska'],
  webm: ['webm'],
  mp4: ['mp4', 'm4v', 'mov'],
  ts: ['ts', 'mpegts', 'm2ts'],
  avi: ['avi'],
};
const CODEC_NAMES = {
  hevc: ['hevc', 'h265'],
  h264: ['h264', 'avc'],
  av1: ['av1', 'av01'],
  vp9: ['vp9'],
  mpeg2video: ['mpeg2video', 'mpeg2'],
  mpeg4: ['mpeg4', 'mp4v'],
  vc1: ['vc1'],
  aac: ['aac'],
  ac3: ['ac3'],
  eac3: ['eac3', 'ec3'],
  dts: ['dts', 'dca', 'dtshd'],
  truehd: ['truehd'],
  flac: ['flac'],
  opus: ['opus'],
  mp3: ['mp3'],
};

function objField(obj, name) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (Object.hasOwn(obj, name)) return obj[name];
  const lower = String(name).toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function sourceContainer(probe, fileName) {
  const extMatch = /\.([a-z0-9]{2,4})$/i.exec(String(fileName || ''));
  const e = extMatch ? extMatch[1].toLowerCase() : '';
  const fmt = String((probe && probe.format) || '').toLowerCase();
  if (fmt.includes('matroska') || fmt.includes('webm')) return e === 'webm' ? 'webm' : 'mkv';
  if (fmt.includes('mp4') || fmt.includes('mov')) return 'mp4';
  if (fmt.includes('mpegts')) return 'ts';
  if (fmt.includes('avi')) return 'avi';
  for (const [name, aliases] of Object.entries(CONTAINER_NAMES)) if (aliases.includes(e)) return name;
  return '';
}

function aliasGroup(value, aliases) {
  const v = String(value || '').toLowerCase();
  if (!aliases) return [v];
  if (Object.hasOwn(aliases, v)) return aliases[v];
  for (const list of Object.values(aliases)) {
    if (list.includes(v)) return list;
  }
  return [v];
}

function listMatches(list, value, aliases) {
  const items = String(list || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (!items.length) return true;
  if (!value) return false;
  const names = aliasGroup(value, aliases);
  return names.some((n) => items.includes(n));
}

function queryField(ctx, body, name) {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(body && typeof body === 'object' ? body : {})) {
    if (key.toLowerCase() === lower) return value;
  }
  const q = ctx && ctx.url && ctx.url.searchParams;
  if (q) for (const [key, value] of q) if (key.toLowerCase() === lower) return value;
  return undefined;
}

// Values the app may test. Anything left out here (RefFrames, framerate...)
// is not known before play, so it never blocks the original file.
function profileFacts(video, audio, container, bitRate = 0) {
  return {
    Width: video && video.width,
    Height: video && video.height,
    VideoBitDepth: video && video.bitDepth,
    VideoProfile: video && video.profile ? String(video.profile).toLowerCase() : null,
    VideoLevel: video && video.level,
    VideoBitrate: Number(bitRate) > 0 ? Number(bitRate) : null,
    VideoRangeType: video ? videoRangeType(video) : null,
    AudioChannels: audio && audio.channels,
    AudioProfile: audio && audio.profile ? String(audio.profile).toLowerCase() : null,
    Container: container,
  };
}

const KNOWN_FACTS = new Set(['Width', 'Height', 'VideoBitDepth', 'VideoProfile', 'VideoLevel',
  'VideoBitrate', 'VideoRangeType', 'AudioChannels', 'AudioProfile']);

function conditionHolds(cond, facts) {
  const prop = String(objField(cond, 'Property') || '');
  if (!KNOWN_FACTS.has(prop)) return true;
  const have = facts[prop];
  if (have == null || have === '') return objField(cond, 'IsRequired') !== true;
  const rawVal = objField(cond, 'Value');
  const want = String(rawVal == null ? '' : rawVal);
  const num = Number(have);
  const wantNum = Number(want);
  const normProf = (s) => String(s).toLowerCase().replace(/[\s_-]+/g, '');
  const same = (a) => {
    if (Number.isFinite(num) && a !== '' && Number.isFinite(Number(a))) return Number(a) === num;
    if (prop === 'VideoProfile' || prop === 'AudioProfile') return normProf(a) === normProf(have);
    return String(a).toLowerCase() === String(have).toLowerCase();
  };
  switch (String(objField(cond, 'Condition') || '')) {
    case 'Equals': return same(want);
    case 'NotEquals': return !same(want);
    case 'EqualsAny': return want.split('|').some((a) => same(a.trim()));
    case 'LessThanEqual': return Number.isFinite(wantNum) && Number.isFinite(num) ? num <= wantNum : true;
    case 'GreaterThanEqual': return Number.isFinite(wantNum) && Number.isFinite(num) ? num >= wantNum : true;
    default: return true;
  }
}

function codecProfilesAllow(profiles, kind, codec, container, facts) {
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (!p || String(objField(p, 'Type') || '') !== kind) continue;
    const pCodec = objField(p, 'Codec');
    const pContainer = objField(p, 'Container');
    if (pCodec && !listMatches(pCodec, codec, CODEC_NAMES)) continue;
    if (pContainer && !listMatches(pContainer, container, CONTAINER_NAMES)) continue;
    const applyList = objField(p, 'ApplyConditions');
    const applies = (Array.isArray(applyList) ? applyList : []).every((c) => conditionHolds(c, facts));
    if (!applies) continue;
    const condList = objField(p, 'Conditions');
    if (!(Array.isArray(condList) ? condList : []).every((c) => conditionHolds(c, facts))) return false;
  }
  return true;
}

// Android TV asks for the original file with no token and no session id;
// real Jellyfin leaves that address open. Here it opens only for the device
// address this server just told to play that movie's original file. The grant
// ends at a fixed time and with the viewer's sessions. Asking for playback
// again renews it, and it can only reuse a mount: it never starts a play.
const directGrants = new Map();
const DIRECT_GRANT_MS = 6 * 3600 * 1000;

function grantKey(ip, itemId) {
  return `${String(ip || '')}|${internalItemId(String(itemId || '')).toLowerCase()}`;
}

function issueDirectGrant(ip, uid, epoch, itemId, mountId = '') {
  if (!ip || !uid) return;
  const now = Date.now();
  for (const [key, g] of directGrants) if (g.until <= now) directGrants.delete(key);
  while (directGrants.size >= 1000) directGrants.delete(directGrants.keys().next().value);
  const key = grantKey(ip, itemId);
  directGrants.delete(key);
  directGrants.set(key, { uid, epoch, mountId: String(mountId || ''), until: now + DIRECT_GRANT_MS });
}

function clearDirectGrantsForUser(uid, itemId = '') {
  if (!uid) return;
  const targetSuffix = itemId ? `|${internalItemId(String(itemId)).toLowerCase()}` : '';
  for (const [key, g] of directGrants) {
    if (g && g.uid === uid && (!targetSuffix || key.endsWith(targetSuffix))) directGrants.delete(key);
  }
}

function directGrantUser(ip, url, itemId) {
  if (!ip) return null;
  if (!/^true$/i.test(String(queryField({ url }, null, 'static') || ''))) return null;
  const g = directGrants.get(grantKey(ip, itemId));
  if (!g || g.until <= Date.now()) return null;
  return { uid: g.uid, epoch: g.epoch, mountId: g.mountId || '' };
}

function jellyfinAppLabel(ctx) {
  const hdr = (ctx && ctx.req && ctx.req.headers) || {};
  const client = authQuoted(ctx, 'Client');
  const version = authQuoted(ctx, 'Version');
  return [client, version].filter(Boolean).join(' ') || String(hdr['user-agent'] || 'unknown app').slice(0, 60);
}

function infuseClient(ctx) {
  const hdr = (ctx && ctx.req && ctx.req.headers) || {};
  const blob = `${hdr['user-agent'] || ''} ${hdr.authorization || ''} ${hdr['x-emby-authorization'] || ''}`;
  return /\bInfuse\b/i.test(blob);
}

const RANK_MAX_HEIGHT = [520, 620, 800, 1200, Infinity];
function userMaxResolutionRank(ctx) {
  const rank = ctx && ctx.user && ctx.user.policy && ctx.user.policy.maxResolutionRank;
  return Number.isInteger(rank) ? Math.max(0, Math.min(4, rank)) : 4;
}

// Allow 4K source selection only when the admin enabled jellyfinAllow4k, the user's own
// Triboon quality cap allows 4K, AND this client can reasonably direct play 4K (never for web
// browsers, disabled DirectPlay, low bitrate caps, or 1080p-only DeviceProfiles — so a weak
// device never triggers a 4K software HLS transcode).
function jellyfinAllows4kForRequest(ctx, body) {
  if (settingsPeek().jellyfinAllow4k !== true) return false;
  if (userMaxResolutionRank(ctx) < 4) return false;
  if (desktopWebPlayer(ctx)) return false;
  const off = (v) => v === false || String(v).toLowerCase() === 'false';
  if (off(queryField(ctx, body, 'EnableDirectPlay'))) return false;
  const profile = queryField(ctx, body, 'DeviceProfile');
  const maxRate = Number(queryField(ctx, body, 'MaxStreamingBitrate'))
    || Number(objField(profile, 'MaxStreamingBitrate')) || 0;
  if (maxRate > 0 && maxRate < 12 * 1000 * 1000) return false;
  if (profile && typeof profile === 'object') {
    const dpList = objField(profile, 'DirectPlayProfiles');
    if (Array.isArray(dpList) && !dpList.some((p) => p && String(objField(p, 'Type') || 'Video') === 'Video')) {
      return false;
    }
    const cpList = objField(profile, 'CodecProfiles');
    const videoCodecs = (Array.isArray(cpList) ? cpList : [])
      .filter((p) => p && String(objField(p, 'Type') || '') === 'Video'
        && Array.isArray(objField(p, 'Conditions')) && objField(p, 'Conditions').length);
    if (videoCodecs.length) {
      const cappedUnder4k = videoCodecs.every((p) => objField(p, 'Conditions').some((c) => {
        if (!c || String(objField(c, 'Condition') || '') !== 'LessThanEqual') return false;
        const n = Number(objField(c, 'Value'));
        if (!Number.isFinite(n)) return false;
        const prop = objField(c, 'Property');
        return (prop === 'Width' && n < 3000) || (prop === 'Height' && n < 1800);
      }));
      if (cappedUnder4k) return false;
    }
  }
  return true;
}

// ok only when the app said it can play this exact file. `why` goes to the log.
function directPlayCheck(ctx, body, probe, file) {
  const no = (why) => ({ ok: false, why });
  if (!file || !file.streamUrl) return no('no ranged file');
  const off = (v) => v === false || String(v).toLowerCase() === 'false';
  if (off(queryField(ctx, body, 'EnableDirectPlay'))) return no('app asked for the encoded copy');
  const capRank = userMaxResolutionRank(ctx);
  const probedHeight = Number(probe && probe.video && probe.video[0] && probe.video[0].height) || 0;
  if (capRank < 4 && probedHeight > (RANK_MAX_HEIGHT[capRank] || 1200)) {
    return no(`file ${probedHeight}p is over user resolution cap`);
  }
  const profile = queryField(ctx, body, 'DeviceProfile');
  const dpList = objField(profile, 'DirectPlayProfiles');
  // Infuse in Jellyfin Direct Mode frequently calls GET /PlaybackInfo or omits DirectPlayProfiles
  // because its native player decodes MKV/MP4/HEVC/AV1/HDR/Dolby/DTS directly.
  if (infuseClient(ctx) && (!profile || typeof profile !== 'object' || !Array.isArray(dpList) || !dpList.length)) {
    const max = Number(queryField(ctx, body, 'MaxStreamingBitrate')) || Number(objField(profile, 'MaxStreamingBitrate')) || 0;
    const bitRate = sourceBitRate(probe, file.size) || 0;
    if (max > 0 && bitRate > max) return no(`infuse file at ${Math.round(bitRate / 1e6)} Mbps is over the app limit ${Math.round(max / 1e6)} Mbps`);
    return { ok: true, why: 'infuse direct play' };
  }
  if (!probe) return no('tracks not read yet');
  if (!profile || typeof profile !== 'object') return no('app sent no player list');
  const container = sourceContainer(probe, file.name);
  if (!container) return no('unknown container');
  const video = (probe.video || [])[0];
  if (!video) return no('no video track');
  const audio = (probe.audio || [])[Math.max(0, Number(file.audioRel) || 0)] || (probe.audio || [])[0];
  const what = `${container} ${video.codec || '?'}${audio ? `/${audio.codec || '?'}` : ''}`;
  const max = Number(queryField(ctx, body, 'MaxStreamingBitrate')) || Number(objField(profile, 'MaxStreamingBitrate')) || 0;
  const bitRate = sourceBitRate(probe, file.size) || 0;
  if (max > 0 && bitRate > max) return no(`${what} at ${Math.round(bitRate / 1e6)} Mbps is over the app limit ${Math.round(max / 1e6)} Mbps`);
  const fits = (Array.isArray(dpList) ? dpList : []).some((p) =>
    p && String(objField(p, 'Type') || 'Video') === 'Video'
      && listMatches(objField(p, 'Container'), container, CONTAINER_NAMES)
      && listMatches(objField(p, 'VideoCodec'), video.codec, CODEC_NAMES)
      && (!audio || listMatches(objField(p, 'AudioCodec'), audio.codec, CODEC_NAMES)));
  if (!fits) return no(`${what} is not on the app list`);
  const facts = profileFacts(video, audio, container, bitRate);
  const cpList = objField(profile, 'CodecProfiles');
  if (!codecProfilesAllow(cpList, 'Video', video.codec, container, facts)) return no(`${what} video limits (${facts.VideoRangeType}, ${facts.VideoBitDepth || '?'}-bit)`);
  if (audio && !codecProfilesAllow(cpList, 'VideoAudio', audio.codec, container, facts)) return no(`${what} audio limits`);
  return { ok: true, why: what };
}

function sourceBitRate(probe, size) {
  if (probe && Number(probe.bitRate) > 0) return Number(probe.bitRate);
  if (probe && probe.duration > 0 && size > 0) return Math.round((size * 8) / probe.duration);
  return null;
}

function mediaStreamsFromProbe(probe) {
  if (!probe) return null;
  const streams = [];
  let index = 0;
  const video = Array.isArray(probe.video) ? probe.video : [];
  const audio = Array.isArray(probe.audio) ? probe.audio : [];
  if (!video.length && !audio.length) return null;
  // The default audio is never an Audio Description track while a normal one exists (brief 121).
  const defaultAudioRel = audio.length ? defaultAudioTrack(audio.map((a, i) => ({ ...a, rel: Number.isInteger(a.rel) ? a.rel : i }))) : 0;
  for (const track of video) {
    streams.push(completeStream({
      Index: index++,
      Type: 'Video',
      Codec: track.codec || 'h264',
      Height: track.height || null,
      Width: track.width || null,
      BitDepth: track.bitDepth || null,
      Level: track.level || null,
      Profile: track.profile || null,
      VideoRange: videoRange(track),
      VideoRangeType: videoRangeType(track),
      IsDefault: streams.length === 0,
      DisplayTitle: track.height ? `${track.height}p` : 'Video',
    }));
  }
  if (!video.length) {
    streams.push(completeStream({ Index: index++, Type: 'Video', Codec: 'h264', IsDefault: true, DisplayTitle: 'Video' }));
  }
  audio.forEach((track, audioIndex) => {
    const lang = track.lang || '';
    streams.push(completeStream({
      Index: index++,
      Type: 'Audio',
      Codec: track.codec || 'aac',
      Profile: track.profile || null,
      Language: lang,
      Channels: track.channels || 2,
      IsDefault: (Number.isInteger(track.rel) ? track.rel : audioIndex) === defaultAudioRel,
      DisplayTitle: track.title || lang || `Audio ${audioIndex + 1}`,
    }));
  });
  return streams;
}

const SUB_LANG = {
  en: 'English', eng: 'English', fa: 'Persian', fas: 'Persian', per: 'Persian',
  es: 'Spanish', spa: 'Spanish', fr: 'French', fre: 'French', de: 'German', ger: 'German',
  ar: 'Arabic',
};

// Roku and some smart TV apps advertise only External SRT in DeviceProfile.SubtitleProfiles.
function prefersSrtSubtitles(body) {
  const prof = body && (body.DeviceProfile || body.deviceProfile);
  const subs = prof && (prof.SubtitleProfiles || prof.subtitleProfiles);
  if (!Array.isArray(subs) || !subs.length) return false;
  const ext = subs.filter((s) => s && String(s.Method || s.method || '').toLowerCase() === 'external');
  if (!ext.length) return false;
  const hasVtt = ext.some((s) => /^(vtt|webvtt)$/i.test(String(s.Format || s.format || '').trim()));
  const hasSrt = ext.some((s) => /^(srt|subrip)$/i.test(String(s.Format || s.format || '').trim()));
  return hasSrt && !hasVtt;
}

function vttToSrt(vtt) {
  const raw = String(vtt || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = raw.split(/\n{2,}/);
  const cues = [];
  let n = 0;
  const normTs = (s) => s.replace(/(^|\s)(\d{1,2}:)?(\d{2}:\d{2})\.(\d{1,3})/g, (_, sp, hr, mmss, ms) => {
    const h = hr ? hr.slice(0, -1).padStart(2, '0') : '00';
    return `${sp}${h}:${mmss},${ms.padEnd(3, '0')}`;
  });
  for (const blk of blocks) {
    const lines = blk.split('\n').filter((l) => l.trim() !== '');
    if (!lines.length) continue;
    if (/^(WEBVTT|NOTE\b|STYLE\b|REGION\b)/i.test(lines[0])) continue;
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const time = normTs(lines[ti]).replace(/(-->\s*\d{2,}:\d{2}:\d{2},\d{3})\s+.*$/, '$1');
    const text = lines.slice(ti + 1).join('\n').replace(/<\/?c(?:\.[^>]*)?>/gi, '').trim();
    if (!text) continue;
    n += 1;
    cues.push(`${n}\n${time}\n${text}`);
  }
  return cues.length ? `${cues.join('\n\n')}\n` : '1\n00:00:00,000 --> 00:00:00,001\n \n';
}

function stampSubtitleUrls(streams, itemId, mountId, uid, format = 'vtt') {
  // The phone's page calls getUrl on every external caption. An empty address
  // throws and the play spinner dies. Point each one at the caption we serve.
  if (!Array.isArray(streams) || !itemId || !mountId) return streams;
  // A player that fetches the caption with no auth header (an HTML <track>, a
  // native player handed a bare URL) needs a login in the address itself: a
  // stream token bound to this one mount, never the session token (F2-1).
  const key = uid && deps.auth && typeof deps.auth.streamToken === 'function'
    ? deps.auth.streamToken(uid, mountId) : '';
  const ext = format === 'srt' ? 'srt' : 'vtt';
  const codec = ext === 'srt' ? 'srt' : 'webvtt';
  return streams.map((row) => {
    if (!row || row.Type !== 'Subtitle' || row.DeliveryMethod !== 'External') return row;
    const copy = { ...row };
    if (ext === 'srt') copy.Codec = codec;
    if (!copy.DeliveryUrl) {
      copy.DeliveryUrl = `/videos/${itemId}/${mountId}/subtitles/${copy.Index}/stream.${ext}${key ? `?api_key=${encodeURIComponent(key)}` : ''}`;
    }
    return copy;
  });
}

function subtitleStream(index, lang, title, forced, sdh) {
  const code = String(lang || '').toLowerCase();
  return completeStream({
    Index: index,
    Type: 'Subtitle',
    Codec: 'webvtt',
    Language: code,
    DisplayTitle: SUB_LANG[code] || title || 'Subtitles',
    IsDefault: false,
    IsForced: !!forced,
    IsHearingImpaired: !!sdh,
    IsExternal: true,
    DeliveryMethod: 'External',
  });
}

// Jellyfin's own CC button loads these. A sidecar .srt next to the movie, or a
// text track inside the file. No downloaded subtitle search.
function streamsWithSubtitles(probe, sidecars) {
  const streams = mediaStreamsFromProbe(probe) || [
    completeStream({ Index: 0, Type: 'Video', Codec: 'h264', IsDefault: true, DisplayTitle: 'Video' }),
    completeStream({ Index: 1, Type: 'Audio', Codec: 'aac', IsDefault: true, Language: '', DisplayTitle: 'Audio' }),
  ];
  const byIndex = new Map();
  let index = streams.reduce((n, row) => Math.max(n, Number(row.Index) + 1), 0);
  for (const track of (probe && probe.subs) || []) {
    if (!track || !track.text) continue;
    streams.push(subtitleStream(index, track.lang, track.title, !!track.forced, !!track.sdh));
    byIndex.set(index, { embedded: track.rel, lang: track.lang || '' });
    index += 1;
  }
  for (const file of sidecars || []) {
    streams.push(subtitleStream(index, file.lang, file.title, !!file.forced, !!file.sdh));
    byIndex.set(index, { file: file.file, ext: file.ext, lang: file.lang || '' });
    index += 1;
  }
  return { streams, byIndex };
}

async function attachLocalMedia(ctx, item, parsed) {
  if (!item || !parsed || parsed.type !== 'local' || typeof deps.localMediaInfo !== 'function') return item;
  const info = await deps.localMediaInfo(ctx, parsed.libId, parsed.idx);
  if (!info) return item;
  if (info.seconds) item.RunTimeTicks = Math.round(info.seconds * 10000000);
  const sidecars = typeof deps.localSubtitles === 'function'
    ? (deps.localSubtitles(ctx, parsed.libId, parsed.idx) || [])
    : [];
  const probed = mediaStreamsFromProbe(info.probe);
  if (probed || sidecars.length) {
    const streams = streamsWithSubtitles(info.probe, sidecars).streams;
    const defAudio = chosenAudioIndex(streams);
    item.MediaSources = [completeSource({
      Id: item.Id,
      Name: item.Name || '',
      Protocol: 'File',
      Container: sourceContainer(info.probe, item.Name) || 'mkv',
      IsRemote: false,
      RunTimeTicks: item.RunTimeTicks,
      ...(defAudio != null ? { DefaultAudioStreamIndex: defAudio } : {}),
      DefaultSubtitleStreamIndex: -1,
      MediaStreams: streams,
    })];
    item.MediaSourceCount = item.MediaSources.length;
    item.MediaStreams = streams;
  }
  return item;
}

// Android TV reads the playing audio from DefaultAudioStreamIndex. Left out,
// it sees -1, asks for track 1, restarts the movie, and sees -1 again forever.
function chosenAudioIndex(streams, wanted) {
  const audio = (streams || []).filter((row) => row.Type === 'Audio');
  if (!audio.length) return null;
  const n = Number(wanted);
  const asked = Number.isFinite(n) ? audio.find((row) => row.Index === n) : null;
  return (asked || audio.find((row) => row.IsDefault) || audio[0]).Index;
}

function audioRelFromStreams(streams, wanted) {
  const n = Number(wanted);
  if (!Number.isFinite(n)) return 0;
  const audio = (streams || []).filter((row) => row.Type === 'Audio');
  const at = audio.findIndex((row) => row.Index === n);
  return at >= 0 ? at : 0;
}

// The catalog site hands back 20 titles per page. Keep asking for the next page
// until the shelf the app asked for is full, and tell it how many exist so it
// keeps scrolling instead of stopping at the first page.
async function catalogList(kind, start, limit, view, ageQuery = '') {
  const pageSize = 20;
  const maxPages = 500;
  const today = new Date().toISOString().slice(0, 10);
  const sort = tmdbSort(kind, view);
  const year = view && view.years && view.years[0];
  const rawGenreId = view && view.genreIds && view.genreIds[0];
  let genre = 0;
  if (rawGenreId) {
    const gName = GENRE_BY_ID[rawGenreId];
    const mapped = gName ? genreIdsFromNames([gName], kind)[0] : 0;
    genre = mapped || rawGenreId;
  } else if (view && view.genres && view.genres.length) {
    genre = genreIdsFromNames(view.genres, kind)[0] || 0;
  }
  const voteFloor = !view || !view.sortBy ? (kind === 'movie' ? 300 : 100) : 50;
  const extra = [
    year ? (kind === 'movie' ? `&primary_release_year=${year}` : `&first_air_date_year=${year}`) : '',
    genre ? `&with_genres=${genre}` : '',
    genre && /with_genres/.test(ageQuery) ? '' : ageQuery,
  ].join('');
  const base = view && view.search
    ? (kind === 'movie'
      ? `/search/movie?query=${encodeURIComponent(view.search)}&include_adult=false`
      : `/search/tv?query=${encodeURIComponent(view.search)}&include_adult=false`)
    : (kind === 'movie'
      ? `/discover/movie?sort_by=${sort}&vote_count.gte=${voteFloor}&include_adult=false&primary_release_date.lte=${today}${extra}`
      : `/discover/tv?sort_by=${sort}&vote_count.gte=${voteFloor}&include_adult=false&first_air_date.lte=${today}${extra}`);
  const first = Math.floor(start / pageSize) + 1;
  const last = Math.min(maxPages, Math.floor((start + Math.max(limit, 1) - 1) / pageSize) + 1);
  const pages = await Promise.all(
    Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => tmdbGet(`${base}&page=${first + i}`)),
  );
  const rows = [];
  let total = 0;
  let totalPages = 0;
  for (const data of pages) {
    if (!data || !Array.isArray(data.results)) continue;
    total = Number(data.total_results) || total;
    totalPages = Number(data.total_pages) || totalPages;
    rows.push(...data.results.filter((row) => row && row.id));
  }
  const cappedPages = Math.min(maxPages, totalPages || 0);
  const cappedTotal = Math.min(total || rows.length, cappedPages * pageSize);
  const localStart = start - (first - 1) * pageSize;
  const items = rows.slice(localStart, localStart + limit)
    .map((row) => (kind === 'movie' ? movieItem(row) : seriesItem(row)));
  return { items, total: cappedTotal, paged: true };
}

// Age limits. Playback always refused an over-limit title, but shelves, search and details still
// listed it here. These helpers ask the same server rule the Triboon apps use. An account without
// a limit skips them entirely.
function ageLimited(ctx) {
  return !!(typeof deps.jellyfinAgeLimited === 'function' && typeof deps.jellyfinAgeAllows === 'function'
    && ctx && ctx.user && deps.jellyfinAgeLimited(ctx));
}

async function ageAllowsRef(ctx, parsed) {
  if (!parsed || !ageLimited(ctx)) return true;
  if (parsed.type === 'movie') return deps.jellyfinAgeAllows(ctx, { mediaType: 'movie', tmdbId: parsed.tmdbId });
  if (parsed.type === 'series' || parsed.type === 'season' || parsed.type === 'episode') {
    return deps.jellyfinAgeAllows(ctx, { mediaType: 'tv', tmdbId: parsed.tmdbId });
  }
  if (parsed.type === 'local' || parsed.type === 'localseason') {
    return deps.jellyfinAgeAllows(ctx, { libId: parsed.libId, idx: parsed.idx });
  }
  return true;
}

async function ageAllowedItems(ctx, items) {
  if (!Array.isArray(items) || !items.length || !ageLimited(ctx)) return items;
  const keep = await mapLimit(items, 8, (item) => ageAllowsRef(ctx, item && parseItemId(item.Id)));
  return items.filter((_, i) => keep[i]);
}

// Routes that name one title in their path.
const AGE_GATED = new Set(['item', 'seasons', 'episodes', 'similar', 'playback', 'subtitle']);

// Fill one page of a filtered shelf from its first title on, so a hidden title never leaves a
// short page or shifts the next one. Answers are remembered, so later pages cost little.
const AGE_SCAN_CHUNK = 40;
const AGE_SCAN_MS = 8000;
const AGE_CATALOG_SCAN_MAX = 800;
const AGE_COUNT_SCAN_MAX = 400;
async function ageAllowedPage(ctx, start, limit, load, scanMax) {
  // Limit=0 only asks for the count: exact for a small shelf, the unfiltered count for a large one.
  const want = limit === 0 ? Infinity : start + limit;
  if (limit === 0) scanMax = Math.min(scanMax, AGE_COUNT_SCAN_MAX);
  const deadline = Date.now() + AGE_SCAN_MS;
  const kept = [];
  let raw = 0, total = 0, more = true;
  while (more && kept.length < want && raw < scanMax && Date.now() < deadline) {
    const page = await load(raw, AGE_SCAN_CHUNK);
    const items = (page && page.items) || [];
    total = Number(page && page.total) || 0;
    kept.push(...await ageAllowedItems(ctx, items));
    raw += AGE_SCAN_CHUNK;
    more = items.length > 0 && raw < total;
  }
  // A short page is the end of the list for the app. Promising more would make it ask forever.
  const goesOn = more && (limit === 0 || kept.length >= want);
  return { items: limit === 0 ? [] : kept.slice(start, want), total: goesOn ? Math.max(total, kept.length) : kept.length, paged: true };
}

function catalogFor(ctx, kind, start, limit, view) {
  if (!ageLimited(ctx)) return catalogList(kind, start, limit, view);
  // Ask TMDB for the right shelf first, so few titles need their own check and a strict limit
  // does not scan hundreds of blocked ones.
  const level = Number(deps.jellyfinAgeLevel ? deps.jellyfinAgeLevel(ctx) : 0);
  const query = kind === 'movie'
    ? `&certification_country=US&certification.lte=${encodeURIComponent(['G', 'PG', 'PG-13', 'R'][level] || 'R')}`
    : (level === 0 ? '&with_genres=10762' : '');
  if (limit === 0) return catalogList(kind, start, limit, view, query);
  const scanMax = Math.min(AGE_CATALOG_SCAN_MAX, 400 + 4 * (start + limit));
  return ageAllowedPage(ctx, start, limit, (from, size) => catalogList(kind, from, size, view, query), scanMax);
}

function pageOf(items, ctx) {
  const { start, limit } = windowOf(ctx);
  if (items && items.paged) return { Items: items.items, TotalRecordCount: items.total, StartIndex: start };
  const list = items || [];
  return { Items: list.slice(start, start + limit), TotalRecordCount: list.length, StartIndex: start };
}

// A show's episode list. Apps ask without a Limit and expect every
// episode, so a long show must not stop after the first 40.
function fullPageOf(items, ctx) {
  const q = ctx.url && ctx.url.searchParams;
  const list = items || [];
  const start = Math.max(0, queryInt(q, ['StartIndex', 'startIndex'], 0));
  const limit = queryInt(q, ['Limit', 'limit'], 0);
  const rows = limit > 0 ? list.slice(start, start + limit) : list.slice(start);
  return { Items: rows, TotalRecordCount: list.length, StartIndex: start };
}

const liveChannelUuidCache = new Map();
function liveChannelItemId(chId) {
  const key = String(chId || '');
  const hit = liveChannelUuidCache.get(key);
  if (hit) return hit;
  const hash = crypto.createHash('sha256').update(`triboon-jf-ch:${key}`).digest().subarray(0, 16);
  hash[0] = 12;
  const uuid = uuidFromBytes(hash);
  if (liveChannelUuidCache.size > 100000) liveChannelUuidCache.clear();
  liveChannelUuidCache.set(key, uuid);
  return uuid;
}

function liveProgramItemId(chId, startMs) {
  const hash = crypto.createHash('sha256').update(`triboon-jf-epg:${String(chId || '')}:${Math.round(Number(startMs) || 0)}`).digest().subarray(0, 16);
  hash[0] = 13;
  return uuidFromBytes(hash);
}

function isLiveChannelUuid(id) {
  const s = canonicalUuid(id);
  return ITEM_UUID.test(s) && s.startsWith('0c');
}

function isLiveProgramUuid(id) {
  const s = canonicalUuid(id);
  return ITEM_UUID.test(s) && s.startsWith('0d');
}

const recentLivePrograms = new Map();
const LIVE_PROGRAM_CACHE_CAP = 4000;
function rememberLiveProgram(item) {
  if (!item || !item.Id) return item;
  const key = canonicalUuid(item.Id);
  recentLivePrograms.delete(key);
  recentLivePrograms.set(key, item);
  while (recentLivePrograms.size > LIVE_PROGRAM_CACHE_CAP) {
    recentLivePrograms.delete(recentLivePrograms.keys().next().value);
  }
  return item;
}

function defaultLiveStreams() {
  return [
    completeStream({ Index: 0, Type: 'Video', Codec: 'h264', Width: 1920, Height: 1080, VideoRange: 'SDR', VideoRangeType: 'SDR', IsDefault: true, DisplayTitle: '1080p' }),
    completeStream({ Index: 1, Type: 'Audio', Codec: 'aac', Channels: 2, Language: 'und', IsDefault: true, DisplayTitle: 'Stereo' }),
  ];
}

const liveLogoTagCache = new Map();
function liveLogoTag(ch) {
  if (!ch || !ch.logo) return '';
  const logo = String(ch.logo);
  let tag = liveLogoTagCache.get(logo);
  if (!tag) {
    tag = crypto.createHash('sha256').update(logo).digest('hex').slice(0, 12);
    if (liveLogoTagCache.size > 25000) liveLogoTagCache.clear();
    liveLogoTagCache.set(logo, tag);
  }
  return tag;
}

function tvProgramItem(ch, prog) {
  const chUuid = liveChannelItemId(ch.id);
  const startMs = Number(prog && prog.start) || Date.now();
  const stopMs = Math.max(startMs + 60000, Number(prog && prog.stop) || (startMs + 3600000));
  const logoTag = liveLogoTag(ch);
  const progId = liveProgramItemId(ch.id, startMs);
  const genres = prog && prog.category ? [prog.category] : (ch.group ? [ch.group] : []);
  return rememberLiveProgram({
    Name: (prog && prog.title) || ch.name || 'Live',
    ServerId: doorServerId(),
    Id: progId,
    ChannelId: chUuid,
    ChannelName: ch.name || '',
    ChannelNumber: String(ch.number || ''),
    ChannelType: 'TV',
    ChannelPrimaryImageTag: logoTag || undefined,
    Type: 'Program',
    MediaType: 'Video',
    LocationType: 'Virtual',
    Overview: (prog && prog.desc) || '',
    StartDate: new Date(startMs).toISOString(),
    EndDate: new Date(stopMs).toISOString(),
    RunTimeTicks: Math.round((stopMs - startMs) * 10000),
    IsLive: true,
    IsSeries: false,
    IsMovie: false,
    IsNews: false,
    IsSports: false,
    IsKids: false,
    IsRepeat: false,
    IsPremiere: false,
    IsFolder: false,
    CanDelete: false,
    CanDownload: false,
    Genres: genres,
    GenreItems: genres.map((name) => ({ Name: name, Id: nameGuid(name) })),
    People: [],
    Studios: [],
    Taglines: [],
    ImageTags: logoTag ? { Primary: logoTag } : {},
    BackdropImageTags: [],
    PrimaryImageAspectRatio: logoTag ? 1 : null,
    MediaSources: [completeSource({
      Id: chUuid,
      Protocol: 'Http',
      Container: /mpegurl/i.test(String(ch.nativeMime || '')) ? 'hls' : 'mpegts',
      Name: ch.name || 'Channel',
      IsInfiniteStream: true,
      IsRemote: false,
      SupportsDirectPlay: true,
      SupportsDirectStream: true,
      SupportsTranscoding: true,
      RequiresOpening: false,
      RequiresClosing: false,
      DefaultAudioStreamIndex: 1,
      DefaultSubtitleStreamIndex: -1,
      MediaStreams: defaultLiveStreams(),
    })],
    MediaSourceCount: 1,
    MediaStreams: defaultLiveStreams(),
    UserData: {
      PlaybackPositionTicks: 0,
      PlayCount: 0,
      IsFavorite: !!ch.fav,
      Played: false,
      Key: String(ch.id || chUuid),
      ItemId: progId,
    },
  });
}

function tvChannelItem(ch, curProg) {
  const uuid = liveChannelItemId(ch.id);
  const logoTag = liveLogoTag(ch);
  const item = {
    Name: ch.name || 'Channel',
    ServerId: doorServerId(),
    Id: uuid,
    Number: String(ch.number || ''),
    ChannelNumber: String(ch.number || ''),
    ChannelType: 'TV',
    Type: 'TvChannel',
    MediaType: 'Video',
    LocationType: 'Virtual',
    Overview: (curProg && curProg.desc) || '',
    IsLive: true,
    IsFolder: false,
    CanDelete: false,
    CanDownload: false,
    Genres: ch.group ? [ch.group] : [],
    GenreItems: ch.group ? [{ Name: ch.group, Id: nameGuid(ch.group) }] : [],
    People: [],
    Studios: [],
    Taglines: [],
    ImageTags: logoTag ? { Primary: logoTag } : {},
    BackdropImageTags: [],
    MediaStreams: defaultLiveStreams(),
    MediaSources: [completeSource({
      Id: uuid,
      Protocol: 'Http',
      Container: /mpegurl/i.test(String(ch.nativeMime || '')) ? 'hls' : 'mpegts',
      Name: ch.name || 'Channel',
      IsInfiniteStream: true,
      IsRemote: false,
      SupportsDirectPlay: true,
      SupportsDirectStream: true,
      SupportsTranscoding: true,
      RequiresOpening: false,
      RequiresClosing: false,
      DefaultAudioStreamIndex: 1,
      DefaultSubtitleStreamIndex: -1,
      MediaStreams: defaultLiveStreams(),
    })],
    MediaSourceCount: 1,
    UserData: {
      PlaybackPositionTicks: 0,
      PlayCount: 0,
      IsFavorite: !!ch.fav,
      Played: false,
      Key: String(ch.id || uuid),
      ItemId: uuid,
    },
  };
  if (curProg) item.CurrentProgram = tvProgramItem(ch, curProg);
  return item;
}

function liveChannelMediaSource(ctx, ch, body) {
  const urls = typeof deps.jellyfinLivePlayUrls === 'function' ? deps.jellyfinLivePlayUrls(ctx, ch) : null;
  if (!urls) return null;
  const uuid = liveChannelItemId(ch.id);
  const isNativeHls = /mpegurl/i.test(String(urls.nativeMime || ''));
  const hdr = (ctx && ctx.req && ctx.req.headers) || {};
  const blob = `${hdr['user-agent'] || ''} ${hdr.authorization || ''} ${hdr['x-emby-authorization'] || ''}`;
  const roku = /\bRoku\b/i.test(blob);
  const tizenOrWebOs = /\b(?:Tizen|web0s|webos|SMART-TV)\b/i.test(blob);
  const desktop = desktopWebPlayer(ctx);
  // iOS Safari / Jellyfin Mobile WKWebView uses AVPlayer which cannot play raw MPEG-TS;
  // native Swiftfin/Infuse/VidHub/VLC/Streamyfin/Fladder use VLCKit/mpv and direct-play TS fine.
  const iosWeb = /\b(?:iPhone|iPad|iPod)\b/i.test(blob) && !/\b(?:Swiftfin|Infuse|VidHub|VLC|Streamyfin|Fladder)\b/i.test(blob);
  const off = (v) => v === false || String(v).toLowerCase() === 'false';
  const explicitNoDirect = off(queryField(ctx, body, 'EnableDirectPlay'));
  const playerDisallowsTs = desktop || roku || tizenOrWebOs || iosWeb;
  const canDirect = !explicitNoDirect && (!playerDisallowsTs || isNativeHls);
  const transcodeUrl = (isNativeHls && !explicitNoDirect)
    ? urls.nativeUrl
    : (urls.hasFfmpeg ? urls.hlsUrl : (isNativeHls ? urls.nativeUrl : ''));
  const canTranscode = !!transcodeUrl;
  if (!canDirect && !canTranscode) return null;
  const source = completeSource({
    Id: uuid,
    Protocol: 'Http',
    Container: isNativeHls ? 'hls' : 'mpegts',
    Name: ch.name || 'Channel',
    IsInfiniteStream: true,
    IsRemote: desktop,
    SupportsDirectPlay: canDirect,
    SupportsDirectStream: canDirect,
    SupportsTranscoding: canTranscode,
    RequiresOpening: false,
    RequiresClosing: false,
    DefaultAudioStreamIndex: 1,
    DefaultSubtitleStreamIndex: -1,
    MediaStreams: defaultLiveStreams(),
  });
  if (canDirect) {
    source.Path = /^https?:\/\//i.test(urls.nativeUrl) ? urls.nativeUrl : `${clientAddress(ctx)}${urls.nativeUrl}`;
    source.DirectStreamUrl = urls.nativeUrl;
  }
  if (transcodeUrl) {
    source.TranscodingUrl = transcodeUrl;
    source.TranscodingSubProtocol = 'hls';
    source.TranscodingContainer = 'ts';
  }
  return source;
}

async function findLiveChannel(ctx, itemId) {
  if (!isLiveChannelUuid(itemId) || typeof deps.jellyfinLiveChannels !== 'function') return null;
  const target = canonicalUuid(itemId);
  const chans = await deps.jellyfinLiveChannels(ctx);
  return (chans || []).find((ch) => liveChannelItemId(ch.id) === target) || null;
}

async function findLiveProgram(ctx, itemId) {
  if (!isLiveProgramUuid(itemId)) return null;
  const key = canonicalUuid(itemId);
  const cached = recentLivePrograms.get(key);
  if (cached && cached.ChannelId) {
    const ch = await findLiveChannel(ctx, cached.ChannelId);
    if (ch) return { program: cached, channel: ch };
  }
  if (typeof deps.jellyfinLiveChannels !== 'function' || typeof deps.jellyfinLivePrograms !== 'function') return null;
  const chans = await deps.jellyfinLiveChannels(ctx);
  const now = Date.now();
  const progMap = deps.jellyfinLivePrograms(ctx, chans || [], { from: now - 3600000, to: now + 6 * 3600000 });
  for (const ch of chans || []) {
    for (const p of (progMap && progMap.get(ch.id)) || []) {
      if (liveProgramItemId(ch.id, p.start) === key) {
        const program = tvProgramItem(ch, p);
        return { program, channel: ch };
      }
    }
  }
  return null;
}

async function findLiveChannelForItem(ctx, itemId) {
  if (isLiveChannelUuid(itemId)) return findLiveChannel(ctx, itemId);
  const found = await findLiveProgram(ctx, itemId);
  return found ? found.channel : null;
}

function libraryFolder(id) {
  if (id === 'viewmovies') return baseItem({ id, name: 'Movies', type: 'CollectionFolder', poster: 'shelf', thumb: 'shelf', cover: 'movies', aspect: 0.6666667, extra: { CollectionType: 'movies', IsFolder: true } });
  if (id === 'viewshows') return baseItem({ id, name: 'Shows', type: 'CollectionFolder', poster: 'shelf', thumb: 'shelf', cover: 'shows', aspect: 0.6666667, extra: { CollectionType: 'tvshows', IsFolder: true } });
  if (id === 'viewlivetv') return baseItem({ id, name: 'Live TV', type: 'CollectionFolder', poster: 'shelf', thumb: 'shelf', cover: 'library', aspect: 0.6666667, extra: { CollectionType: 'livetv', IsFolder: true } });
  return null;
}

async function itemById(id, ctx) {
  const rawLower = canonicalUuid(id);
  const namedHit = NAMED_GUID_MAP.get(rawLower);
  if (namedHit) {
    return {
      ServerId: doorServerId(),
      Id: rawLower,
      Name: namedHit.name,
      Type: namedHit.type,
      MediaType: 'Unknown',
      IsFolder: true,
      ImageTags: {},
      BackdropImageTags: [],
      UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, Key: rawLower, ItemId: rawLower },
    };
  }
  if (isLiveChannelUuid(id)) {
    const ch = await findLiveChannel(ctx, id);
    if (!ch) return null;
    const now = Date.now();
    const map = typeof deps.jellyfinLivePrograms === 'function'
      ? deps.jellyfinLivePrograms(ctx, [ch], { from: now - 3600000, to: now + 3600000 })
      : new Map();
    const cur = ((map && map.get(ch.id)) || []).find((p) => p.start <= now && p.stop > now) || null;
    return tvChannelItem(ch, cur);
  }
  if (isLiveProgramUuid(id)) {
    const found = await findLiveProgram(ctx, id);
    return found ? found.program : null;
  }
  id = internalItemId(id);
  const folder = libraryFolder(id);
  if (folder) return folder;
  const parsed = parseItemId(id);
  if (!(await ageAllowsRef(ctx, parsed))) return null;
  if (parsed && parsed.type === 'locallib' && typeof deps.localLibraries === 'function') {
    const lib = deps.localLibraries(ctx).find((row) => row.id === parsed.libId);
    return lib ? localFolder(lib) : null;
  }
  if (parsed && parsed.type === 'localseason') {
    return baseItem({
      id: `l${parsed.libId}i${parsed.idx}s${parsed.season}`,
      name: `Season ${parsed.season}`,
      type: 'Season',
      aspect: 0.6666667,
      extra: { IsFolder: true, SeriesId: localId(parsed.libId, parsed.idx), IndexNumber: parsed.season },
    });
  }
  if (parsed && parsed.type === 'local' && typeof deps.localOne === 'function') {
    return localJellyItem(deps.localOne(ctx, parsed.libId, parsed.idx), parsed.libId);
  }
  if (!parsed) return null;
  if (parsed.type === 'movie') {
    const d = await tmdbGet(`/movie/${parsed.tmdbId}?append_to_response=credits,release_dates`);
    if (d && d.id) {
      rememberPlaySpecMeta(`m:${parsed.tmdbId}`, {
        title: d.title || '',
        year: Number(String(d.release_date || '').slice(0, 4)) || undefined,
        runtime: Number(d.runtime) || 0,
      });
      return movieItem(d);
    }
    return null;
  }
  if (parsed.type === 'series') {
    const d = await tmdbGet(`/tv/${parsed.tmdbId}?append_to_response=credits,content_ratings`);
    if (d && d.id) {
      rememberPlaySpecMeta(`t:${parsed.tmdbId}`, {
        name: d.name || '',
        year: Number(String(d.first_air_date || '').slice(0, 4)) || undefined,
        typical: Array.isArray(d.episode_run_time) ? Number(d.episode_run_time[0]) : 0,
      });
      return seriesItem(d);
    }
    return null;
  }
  if (parsed.type === 'season') {
    const seasons = await seasonsFor(parsed.tmdbId);
    return seasons.find((row) => internalItemId(row.Id) === `n${parsed.tmdbId}s${parsed.season}`) || null;
  }
  if (parsed.type === 'episode') {
    const episodes = await episodesFor(parsed.tmdbId, parsed.season);
    return episodes.find((row) => internalItemId(row.Id) === `e${parsed.tmdbId}s${parsed.season}e${parsed.episode}`) || null;
  }
  if (parsed.type === 'person') {
    const d = await tmdbGet(`/person/${parsed.tmdbId}`);
    if (!d || !d.id) return null;
    if (d.profile_path) rememberTmdbArt(`p${d.id}`, { poster: d.profile_path });
    return baseItem({
      id: `p${d.id}`,
      name: d.name || '',
      overview: d.biography || '',
      type: 'Person',
      poster: d.profile_path ? 'tmdb' : '',
      premiere: d.birthday || null,
      aspect: 0.6666667,
      extra: {
        ...(d.place_of_birth ? { ProductionLocations: [d.place_of_birth] } : {}),
        ...(isoDateOnly(d.deathday) ? { EndDate: isoDateOnly(d.deathday) } : {}),
      },
    });
  }
  return null;
}

function localId(libId, idx) { return `l${libId}i${idx}`; }

// The same keys the Triboon app stores, so a stop in Jellyfin shows up at home too.
function watchKeyFromId(id) {
  const parsed = parseItemId(id);
  if (!parsed) return '';
  if (parsed.type === 'movie') return `tmdb:movie:${parsed.tmdbId}`;
  if (parsed.type === 'series') return `tmdb:tv:${parsed.tmdbId}`;
  if (parsed.type === 'episode') return `tmdb:tv:${parsed.tmdbId}:s${parsed.season}e${parsed.episode}`;
  if (parsed.type === 'season') return `tmdb:tv:${parsed.tmdbId}:s${parsed.season}`;
  if (parsed.type === 'local') return `local:${parsed.libId}:${parsed.idx}`;
  if (parsed.type === 'localseason') return `local:${parsed.libId}:${parsed.idx}:s${parsed.season}`;
  return '';
}

function isContainerWatchItem(itemType, itemId) {
  if (itemType) {
    const t = String(itemType).toLowerCase();
    return t === 'series' || t === 'season' || t === 'boxset';
  }
  const parsed = parseItemId(itemId);
  return !!(parsed && (parsed.type === 'series' || parsed.type === 'season' || parsed.type === 'localseason'));
}

function userDataFromRow(row, fallbackSeconds, itemId, itemType) {
  const position = Math.max(0, Number(row && row.position) || 0);
  const duration = Math.max(0, Number(row && row.duration) || fallbackSeconds || 0);
  const pct = Number(row && row.traktPct) || 0;
  // A Trakt import often has a percent and no minute. The bar and the Resume
  // button need a clock, or the TV starts that movie at the beginning.
  const clock = position > 30 ? position : (pct > 2 && duration > 0 ? Math.round(duration * pct / 100) : position);
  const playedPct = position > 30 && duration
    ? Math.round((position / duration) * 1000) / 10
    : (pct > 2 ? pct : (duration ? Math.round((position / duration) * 1000) / 10 : 0));
  const short = internalItemId(itemId);
  const played = !!(row && row.watched);
  let lastPlayed = null;
  if (played) {
    const at = new Date(row && row.updatedAt || Date.now());
    lastPlayed = Number.isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString();
  }
  // Android TV reads these as numbers. A missing one, or a 404 body, closes the app
  // when you mark watched or favorite. Only container items (Series/Season/BoxSet)
  // carry a non-zero UnplayedItemCount; Roku draws a purple "1" badge on any Movie
  // or Episode poster with UnplayedItemCount > 0.
  return {
    PlaybackPositionTicks: Math.round(clock * 10000000) || 0,
    PlayedPercentage: Number.isFinite(playedPct) ? playedPct : 0,
    PlayCount: played ? 1 : 0,
    IsFavorite: !!(row && row.favorite),
    Played: played,
    UnplayedItemCount: isContainerWatchItem(itemType, itemId) ? (played ? 0 : 1) : 0,
    LastPlayedDate: lastPlayed,
    Key: short || publicItemId(itemId),
    ItemId: publicItemId(short || itemId),
  };
}

const localItemWatchKey = new WeakMap();

function paintWatch(ctx, item) {
  if (!item || !item.Id || typeof deps.jellyfinWatchGet !== 'function') return item;
  const row = deps.jellyfinWatchGet(ctx, watchKeyFromId(item.Id), localItemWatchKey.get(item));
  if (!row) return item;
  const fallback = item.RunTimeTicks ? item.RunTimeTicks / 10000000 : 0;
  item.UserData = userDataFromRow(row, fallback, item.Id, item.Type);
  return item;
}

function paintPage(ctx, page) {
  if (page && Array.isArray(page.Items)) page.Items.forEach((item) => paintWatch(ctx, item));
  return page;
}

function itemFromWatchRow(ctx, row) {
  if (!row || !row.key) return null;
  const meta = row.meta || {};
  const duration = Math.max(0, Number(row.duration) || 0);
  const baseExtra = {
    MediaType: 'Video',
    LocationType: 'Remote',
  };
  const movie = /^tmdb:movie:(\d+)$/.exec(row.key);
  if (movie) {
    const id = `m${movie[1]}`;
    return baseItem({
      id,
      name: meta.title || 'Movie',
      type: 'Movie',
      poster: 'tmdb',
      year: meta.year || null,
      runtime: duration / 60,
      aspect: 0.6666667,
      extra: { ...baseExtra, UserData: userDataFromRow(row, duration, id, 'Movie') },
    });
  }
  const show = /^tmdb:tv:(\d+)$/.exec(row.key);
  if (show) {
    const id = `t${show[1]}`;
    return baseItem({
      id,
      name: meta.title || 'Show',
      type: 'Series',
      poster: 'tmdb',
      year: meta.year || null,
      aspect: 0.6666667,
      extra: { ...baseExtra, IsFolder: true, UserData: userDataFromRow(row, duration, id, 'Series') },
    });
  }
  const ep = /^tmdb:tv:(\d+):s(\d+)e(\d+)$/.exec(row.key);
  if (ep) {
    const id = `e${ep[1]}s${ep[2]}e${ep[3]}`;
    const showName = seriesLabel(meta.title);
    return baseItem({
      id,
      name: meta.episodeTitle || `Episode ${ep[3]}`,
      type: 'Episode',
      poster: 'tmdb',
      thumb: 'tmdb',
      backdrop: 'tmdb',
      year: meta.year || null,
      runtime: duration / 60,
      aspect: 1.7777778,
      extra: {
        ...baseExtra,
        UserData: userDataFromRow(row, duration, id, 'Episode'),
        SeriesId: `t${ep[1]}`,
        SeriesName: showName || meta.title || '',
        SeasonId: `n${ep[1]}s${Number(ep[2])}`,
        SeasonName: `Season ${Number(ep[2])}`,
        ParentIndexNumber: Number(ep[2]),
        IndexNumber: Number(ep[3]),
      },
    });
  }
  // A stable library key (3.4.16) names the item on disk: resolve it to today's position id.
  const stable = parseLocalKey(row.key);
  if (stable && !stable.legacy && typeof deps.localByKey === 'function') {
    const hit = deps.localByKey(ctx, row.key);
    const item = hit ? localJellyItem(hit.item, hit.libId) : null;
    if (!item) return null;
    item.UserData = userDataFromRow(row, duration || (item.RunTimeTicks / 10000000), item.Id, item.Type);
    return item;
  }
  const local = /^local:([a-f0-9]{8,40}):(\d{1,5})$/.exec(row.key);
  if (local && typeof deps.localOne === 'function') {
    const item = localJellyItem(deps.localOne(ctx, local[1], Number(local[2])), local[1]);
    if (!item) return null;
    item.UserData = userDataFromRow(row, duration || (item.RunTimeTicks / 10000000), item.Id, item.Type);
    return item;
  }
  return null;
}

function localFolder(lib) {
  const cover = shelfCoverForKind(lib.kind);
  const poster = cover === 'custom-shows' ? 'xshow' : cover === 'custom-movies' ? 'xmovie' : 'home';
  return baseItem({
    id: `l${lib.id}`,
    name: lib.name || 'Library',
    type: 'CollectionFolder',
    poster,
    thumb: poster,
    cover,
    aspect: 0.6666667,
    extra: { CollectionType: lib.kind === 'tv' ? 'tvshows' : 'movies', IsFolder: true },
  });
}

function localJellyItem(row, libId) {
  if (!row) return null;
  const kind = row.kind || 'movie';
  const poster = typeof row.poster === 'string' && row.poster.startsWith('/') ? row.poster : '';
  const backdrop = typeof row.backdrop === 'string' && row.backdrop.startsWith('/') ? row.backdrop : '';
  const hasArt = !!(poster || backdrop || row.artFile || row.file || row.dir);
  const common = {
    id: localId(libId, row.idx),
    name: row.title || '',
    overview: row.overview || '',
    year: row.year || null,
    poster: poster || (hasArt ? 'local' : ''),
    backdrop,
  };
  const tagKey = (item) => {
    if (item && typeof row._watchKey === 'string' && row._watchKey) localItemWatchKey.set(item, row._watchKey);
    return item;
  };
  if (kind === 'show') {
    return tagKey(baseItem({
      ...common,
      type: 'Series',
      aspect: 0.6666667,
      extra: { IsFolder: true, CommunityRating: Number(row.rating) > 0 ? Number(row.rating) : undefined },
    }));
  }
  if (kind === 'episode') {
    const rawSeason = row.s != null ? Number(row.s) : (row.season != null ? Number(row.season) : 1);
    const season = Number.isFinite(rawSeason) && rawSeason >= 0 ? Math.trunc(rawSeason) : 1;
    const rawEp = row.e != null ? Number(row.e) : (row.episode != null ? Number(row.episode) : NaN);
    const episodeNumber = Number.isFinite(rawEp) && rawEp >= 0 ? Math.trunc(rawEp) : null;
    const showName = seriesLabel(row.title);
    const hasShowIdx = row.showIdx != null && Number.isFinite(Number(row.showIdx));
    return tagKey(baseItem({
      ...common,
      name: row.epTitle || (episodeNumber != null ? `Episode ${episodeNumber}` : row.title || ''),
      type: 'Episode',
      thumb: common.poster || common.backdrop || hasArt ? 'local' : '',
      backdrop: common.backdrop || (hasArt ? 'local' : ''),
      runtime: row.runtime,
      aspect: 1.7777778,
      extra: {
        MediaType: 'Video',
        LocationType: 'FileSystem',
        ...(hasShowIdx ? {
          SeriesId: localId(libId, Number(row.showIdx)),
          SeasonId: `${localId(libId, Number(row.showIdx))}s${season}`,
        } : {}),
        SeriesName: showName || row.title || '',
        SeasonName: season === 0 ? 'Specials' : `Season ${season}`,
        ParentIndexNumber: season,
        IndexNumber: episodeNumber,
        CommunityRating: Number(row.rating) > 0 ? Number(row.rating) : undefined,
      },
    }));
  }
  return tagKey(baseItem({
    ...common,
    type: 'Movie',
    runtime: row.runtime,
    aspect: 0.6666667,
    childCount: 0,
    extra: {
      MediaType: 'Video',
      LocationType: 'FileSystem',
      CommunityRating: Number(row.rating) > 0 ? Number(row.rating) : undefined,
    },
  }));
}

// Every episode of one local show, in season then episode order (F2-2). The browse clamp of
// localPage is 100 rows sorted by title, so a long show lost episodes from the middle; the
// `scan` view lifts the clamp for this one show read only.
const LOCAL_SHOW_PAGE = 2000;
function localRows(ctx, libId, showIdx) {
  if (typeof deps.localPage !== 'function') return [];
  const rows = [];
  for (let offset = 0; offset < 100000; offset += LOCAL_SHOW_PAGE) {
    const page = deps.localPage(ctx, libId, offset, LOCAL_SHOW_PAGE, showIdx, { scan: true });
    const items = (page && page.items) || [];
    rows.push(...items);
    const total = page && Number.isFinite(page.total) ? page.total : null;
    if (items.length < LOCAL_SHOW_PAGE || (total !== null && rows.length >= total)) break;
  }
  return rows.sort((a, b) => episodeOrder(a && (a.s ?? a.season), a && (a.e ?? a.episode))
    - episodeOrder(b && (b.s ?? b.season), b && (b.e ?? b.episode)));
}

function episodeOrder(season, episode) {
  return (Number(season) || 0) * 10000 + (Number(episode) || 0);
}

function seriesLabel(title) {
  return String(title || '').replace(/\s*(?:·\s*)?S\d+E\d+.*$/i, '').replace(/\s*[—-]\s*S\d+E\d+.*$/i, '').trim();
}

function diskPlayNext(ctx) {
  if (typeof deps.localLibraries === 'function' && !deps.localLibraries(ctx).length) return [];
  const rows = typeof deps.jellyfinWatchRows === 'function' ? deps.jellyfinWatchRows(ctx) : [];
  const busy = new Set();
  const byShow = new Map();
  const stableBusy = new Set();
  const stableByShow = new Map();
  for (const row of rows) {
    const key = String(row && row.key || '');
    const stable = parseLocalKey(key);
    if (stable && !stable.legacy && typeof deps.localByKey === 'function') {
      if (stable.season === undefined) continue;
      const stableShowKey = `local:${stable.libId}:${stable.id}`;
      if (!row.watched && Number(row.position) > 30) { stableBusy.add(stableShowKey); continue; }
      if (!row.watched) continue;
      const order = episodeOrder(stable.season, stable.episode);
      const cur = stableByShow.get(stableShowKey);
      if (!cur || order > cur.order) {
        stableByShow.set(stableShowKey, { key, order, updatedAt: row.updatedAt || 0 });
      }
      continue;
    }
    const match = /^local:([a-f0-9]{8,40}):(\d{1,5})$/.exec(key);
    if (!match) continue;
    const disk = typeof deps.localOne === 'function' ? deps.localOne(ctx, match[1], Number(match[2])) : null;
    if (!disk || disk.kind !== 'episode') continue;
    const showKey = `${match[1]}:${disk.showIdx}`;
    if (!row.watched && Number(row.position) > 30) { busy.add(showKey); continue; }
    if (!row.watched) continue;
    const order = episodeOrder(disk.s, disk.e);
    const cur = byShow.get(showKey);
    if (!cur || order > cur.order) {
      byShow.set(showKey, { libId: match[1], showIdx: Number(disk.showIdx), order, updatedAt: row.updatedAt || 0 });
    }
  }
  for (const [stableShowKey, top] of stableByShow.entries()) {
    if (stableBusy.has(stableShowKey)) continue;
    const hit = deps.localByKey(ctx, top.key);
    if (!hit || !hit.item || hit.item.kind !== 'episode') continue;
    const showKey = `${hit.libId}:${hit.item.showIdx}`;
    if (busy.has(showKey)) continue;
    const order = episodeOrder(hit.item.s, hit.item.e);
    const cur = byShow.get(showKey);
    if (!cur || order > cur.order) {
      byShow.set(showKey, { libId: hit.libId, showIdx: Number(hit.item.showIdx), order, updatedAt: top.updatedAt });
    }
  }
  const out = [];
  for (const [showKey, top] of [...byShow.entries()].filter(([key]) => !busy.has(key))
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)) {
    const eps = localRows(ctx, top.libId, top.showIdx)
      .map((row) => ({ row, order: episodeOrder(row.s, row.e) }))
      .filter((ep) => ep.order > top.order)
      .sort((a, b) => a.order - b.order);
    const next = eps[0];
    if (!next) continue;
    const saved = typeof deps.jellyfinWatchGet === 'function'
      ? deps.jellyfinWatchGet(ctx, `local:${top.libId}:${next.row.idx}`, next.row._watchKey) : null;
    if (saved && (saved.watched || Number(saved.position) > 30)) continue;
    const item = localJellyItem(next.row, top.libId);
    if (!item) continue;
    out.push({ at: top.updatedAt || 0, showKey, libId: top.libId, showIdx: top.showIdx, item });
  }
  return out;
}

async function nextUpItems(ctx) {
  const q = ctx.url && ctx.url.searchParams;
  const series = parseItemId(qGet(q, 'SeriesId', 'seriesId'));
  const parent = parseItemId(qGet(q, 'ParentId', 'parentId'));
  const parentRaw = internalItemId(qGet(q, 'ParentId', 'parentId'));
  const ranked = [];
  const catalogOk = parentRaw !== 'viewmovies' && (!parent || parent.type !== 'locallib') && (!series || series.type === 'series');
  if (catalogOk && typeof deps.jellyfinNextCatalog === 'function') {
    const catalog = await deps.jellyfinNextCatalog(ctx, series && series.type === 'series' ? series.tmdbId : null);
    for (const row of catalog || []) {
      if (series && series.type === 'series' && Number(row.tmdbId) !== series.tmdbId) continue;
      ranked.push({
        at: row.updatedAt || 0,
        item: baseItem({
          id: `e${row.tmdbId}s${row.season}e${row.episode}`,
          name: row.episodeName || `Episode ${row.episode}`,
          overview: row.overview || '',
          type: 'Episode',
          poster: row.tmdbId ? 'tmdb' : '',
          thumb: row.tmdbId ? 'tmdb' : '',
          backdrop: row.tmdbId ? 'tmdb' : '',
          runtime: row.runtime || 0,
          aspect: 1.7777778,
          extra: {
            MediaType: 'Video',
            LocationType: 'Remote',
            SeriesId: `t${row.tmdbId}`,
            SeriesName: row.title || '',
            SeasonId: `n${row.tmdbId}s${row.season}`,
            SeasonName: `Season ${row.season}`,
            ParentIndexNumber: row.season,
            IndexNumber: row.episode,
          },
        }),
      });
    }
  }
  if (parentRaw === 'viewshows' || parentRaw === 'viewmovies') {
    return ranked.sort((a, b) => b.at - a.at).map((row) => row.item);
  }
  if (!series || series.type === 'local') {
    for (const row of diskPlayNext(ctx)) {
      if (parent && parent.type === 'locallib' && parent.libId !== row.libId) continue;
      if (series && series.type === 'local' && (series.libId !== row.libId || series.idx !== row.showIdx)) continue;
      ranked.push({ at: row.at, item: row.item });
    }
  }
  return ranked.sort((a, b) => b.at - a.at).map((row) => row.item);
}

function trimCatalog(ctx, page, view) {
  if (!page || !Array.isArray(page.items)) return page;
  const beforeLen = page.items.length;
  let filtered = false;
  if (view.starts) {
    filtered = true;
    page.items = page.items.filter((item) => nameStartsWith(item.Name, view.starts));
  }
  if (view.startsOrGreater) {
    filtered = true;
    const min = String(view.startsOrGreater).trim().toLowerCase();
    page.items = page.items.filter((item) => {
      const stripped = String(item.Name || '').trim().toLowerCase().replace(/^(the|an|a)\s+/, '');
      return stripped >= min;
    });
  }
  if (view.filters.includes('isunplayed') && typeof deps.jellyfinWatchGet === 'function') {
    filtered = true;
    page.items = page.items.filter((item) => {
      const saved = deps.jellyfinWatchGet(ctx, watchKeyFromId(item.Id));
      return !(saved && saved.watched);
    });
  }
  if (filtered && page.items.length < beforeLen && page.total <= beforeLen) {
    page.total = page.items.length;
  }
  return page;
}

function localView(view) {
  const named = genreIdsFromNames(view.genres);
  const genreIds = view.genreIds && view.genreIds.length ? view.genreIds : named;
  return {
    sort: localSort(view),
    genreIds,
    years: view.years,
    q: view.search,
    starts: view.starts,
    before: view.before,
    blocked: view.genres.length > 0 && genreIds.length === 0,
  };
}

async function watchShelf(ctx, kind, start, limit, view) {
  const rows = typeof deps.jellyfinWatchRows === 'function' ? deps.jellyfinWatchRows(ctx) : [];
  const filtered = rows.filter((row) => {
    if (!row || !savedMatches(row, view.filters)) return false;
    if (kind === 'movie') return /^tmdb:movie:/.test(row.key);
    return /^tmdb:tv:\d+$/.test(row.key);
  });
  if (ageLimited(ctx)) {
    // Leave hidden titles out before cutting the page, or a page of them looks like the end.
    const items = await ageAllowedItems(ctx, filtered.map((row) => itemFromWatchRow(ctx, row)).filter(Boolean));
    return { items: items.slice(start, start + limit), total: items.length, paged: true };
  }
  return {
    items: filtered.slice(start, start + limit).map((row) => itemFromWatchRow(ctx, row)).filter(Boolean),
    total: filtered.length,
    paged: true,
  };
}

async function itemsFor(ctx, opts = {}) {
  const found = await listItems(ctx, opts);
  if (!ageLimited(ctx)) return found;
  if (Array.isArray(found)) return ageAllowedItems(ctx, found);
  const items = await ageAllowedItems(ctx, found.items);
  const hidden = (found.items || []).length - (items || []).length;
  return hidden > 0 ? { ...found, items, total: Math.max(items.length, (Number(found.total) || 0) - hidden) } : found;
}

async function listItems(ctx, opts = {}) {
  const q = ctx.url && ctx.url.searchParams;
  const rawIds = String(qGet(q, 'Ids', 'ids') || '').trim();
  if (rawIds) {
    const ids = rawIds.split(/[|,]/).map((s) => s.trim()).filter(Boolean).slice(0, 50);
    const loaded = (await mapLimit(ids, 6, (id) => itemById(id, ctx).catch(() => null))).filter(Boolean);
    return { items: loaded, total: loaded.length, paged: true };
  }
  const parent = internalItemId(qGet(q, 'ParentId', 'parentId'));
  const typeList = listParam(q, ['IncludeItemTypes', 'includeItemTypes']).map((s) => s.toLowerCase());
  const types = typeList.join(',');
  const { start, limit } = windowOf(ctx);
  const personIds = listParam(q, ['PersonIds', 'personIds']);
  if (personIds.length) {
    const parsedPerson = parseItemId(personIds[0]);
    if (!parsedPerson || parsedPerson.type !== 'person') return { items: [], total: 0, paged: true };
    const credits = await tmdbGet(`/person/${parsedPerson.tmdbId}/combined_credits`);
    const raw = [...((credits && credits.cast) || []), ...((credits && credits.crew) || [])];
    const seen = new Set();
    const out = [];
    for (const { row } of sortedPersonCredits(raw, q)) {
      const mt = row.media_type === 'tv' ? 'series' : (row.media_type === 'movie' ? 'movie' : '');
      if (!mt) continue;
      if (typeList.length && !typeList.includes(mt)) continue;
      const key = `${mt}:${row.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(mt === 'movie' ? movieItem(row) : seriesItem(row));
    }
    const shown = ageLimited(ctx) ? await ageAllowedItems(ctx, out.slice(0, 80)) : out;
    return { items: shown.slice(start, start + limit), total: shown.length, paged: true };
  }
  const view = queryView(ctx);
  // Roku / Swiftfin sometimes query /Items?SeasonId=... or /Items?SeriesId=... without ParentId.
  const effectiveParent = parent
    || internalItemId(qGet(q, 'SeasonId', 'seasonId'))
    || internalItemId(qGet(q, 'SeriesId', 'seriesId'));
  const localParent = parseItemId(effectiveParent);
  if (!(await ageAllowsRef(ctx, localParent))) return { items: [], total: 0, paged: true };
  if (localParent && localParent.type === 'locallib' && typeof deps.localPage === 'function') {
    const wanted = localView(view);
    if (opts.latest && !view.sortBy) wanted.sort = 'added.desc';
    if (wanted.blocked) return { items: [], total: 0, paged: true };
    if (watchFilters(view.filters)) {
      const all = deps.localPage(ctx, localParent.libId, 0, 8000, undefined, { ...wanted, scan: true });
      const rows = ((all && all.items) || []).filter((row) => {
        const saved = typeof deps.jellyfinWatchGet === 'function'
          ? deps.jellyfinWatchGet(ctx, `local:${localParent.libId}:${row.idx}`, row._watchKey) : null;
        return savedMatches(saved, view.filters);
      });
      if (ageLimited(ctx)) {
        const items = await ageAllowedItems(ctx, rows.map((row) => localJellyItem(row, localParent.libId)).filter(Boolean));
        return { items: items.slice(start, start + limit), total: items.length, paged: true };
      }
      return {
        items: rows.slice(start, start + limit).map((row) => localJellyItem(row, localParent.libId)).filter(Boolean),
        total: rows.length,
        paged: true,
      };
    }
    if (ageLimited(ctx)) {
      return ageAllowedPage(ctx, start, limit, (from, size) => {
        const part = deps.localPage(ctx, localParent.libId, from, size, undefined, wanted);
        return part && {
          items: part.items.map((row) => localJellyItem(row, localParent.libId)).filter(Boolean),
          total: part.total,
        };
      }, Infinity);
    }
    const page = deps.localPage(ctx, localParent.libId, start, Math.max(limit, 1), undefined, wanted);
    if (!page) return [];
    const mapped = limit === 0 ? [] : page.items.map((row) => localJellyItem(row, localParent.libId)).filter(Boolean);
    return {
      items: mapped,
      total: page.total,
      paged: true,
    };
  }
  if (localParent && localParent.type === 'local') {
    const list = localRows(ctx, localParent.libId, localParent.idx)
      .map((row) => localJellyItem(row, localParent.libId))
      .filter(Boolean);
    return { items: list, total: list.length, full: true };
  }
  if (localParent && localParent.type === 'localseason') {
    const list = localRows(ctx, localParent.libId, localParent.idx)
      .filter((row) => {
        const s = row.s != null ? Number(row.s) : (row.season != null ? Number(row.season) : 1);
        return (Number.isFinite(s) ? Math.trunc(s) : 1) === localParent.season;
      })
      .map((row) => localJellyItem(row, localParent.libId))
      .filter(Boolean);
    return { items: list, total: list.length, full: true };
  }
  const onlyMarked = view.filters.some((filter) => filter === 'isplayed' || filter === 'isresumable' || filter === 'isfavorite');
  if (!effectiveParent && onlyMarked) {
    const rows = (typeof deps.jellyfinWatchRows === 'function' ? deps.jellyfinWatchRows(ctx) : [])
      .filter((row) => savedMatches(row, view.filters));
    const items = await ageAllowedItems(ctx, rows.map((row) => itemFromWatchRow(ctx, row)).filter((item) => {
      if (!item) return false;
      if (!typeList.length) return true;
      return typeList.includes(String(item.Type || '').toLowerCase());
    }));
    return { items: items.slice(start, start + limit), total: items.length, paged: true };
  }
  if (!effectiveParent && view.search) return searchShelf(ctx, types, start, limit, view);
  const wantMovie = typeList.includes('movie');
  const wantSeries = typeList.includes('series');
  const wantVideo = typeList.includes('video') || typeList.includes('episode');
  if (!effectiveParent && typeList.length && !wantMovie && !wantSeries && !wantVideo) {
    // Unsupported item types (BoxSet, Audio, MusicAlbum, Book, Playlist, Photo...) return empty cleanly.
    return { items: [], total: 0, paged: true };
  }
  if (!effectiveParent && wantMovie && wantSeries) {
    if (onlyMarked) {
      const m = await watchShelf(ctx, 'movie', 0, start + limit, view);
      const s = await watchShelf(ctx, 'series', 0, start + limit, view);
      const combined = m.items.concat(s.items);
      return { items: combined.slice(start, start + limit), total: m.total + s.total, paged: true };
    }
    const [movies, shows] = await Promise.all([
      catalogFor(ctx, 'movie', start, limit, view).then((p) => trimCatalog(ctx, p, view)),
      catalogFor(ctx, 'series', start, limit, view).then((p) => trimCatalog(ctx, p, view)),
    ]);
    return {
      items: movies.items.concat(shows.items).slice(0, limit),
      total: movies.total + shows.total,
      paged: true,
    };
  }
  if (effectiveParent === 'viewmovies' || (!effectiveParent && wantMovie)) {
    if (onlyMarked) return watchShelf(ctx, 'movie', start, limit, view);
    return trimCatalog(ctx, await catalogFor(ctx, 'movie', start, limit, view), view);
  }
  if (effectiveParent === 'viewshows' || (!effectiveParent && wantSeries)) {
    if (onlyMarked) return watchShelf(ctx, 'series', start, limit, view);
    return trimCatalog(ctx, await catalogFor(ctx, 'series', start, limit, view), view);
  }
  const parsed = parseItemId(effectiveParent);
  if (parsed && parsed.type === 'series') {
    const list = await seasonsFor(parsed.tmdbId);
    return { items: list, total: list.length, full: true };
  }
  if (parsed && parsed.type === 'season') {
    const list = await episodesFor(parsed.tmdbId, parsed.season);
    return { items: list, total: list.length, full: true };
  }
  if (!effectiveParent && !types) {
    const [movies, shows] = await Promise.all([
      catalogFor(ctx, 'movie', start, limit),
      catalogFor(ctx, 'series', start, limit),
    ]);
    return { items: movies.items.concat(shows.items), total: movies.total + shows.total, paged: true };
  }
  return [];
}

async function searchShelf(ctx, types, start, limit, view) {
  const wanted = String(types || '').toLowerCase().split(/[|,]/).map((part) => part.trim()).filter(Boolean);
  const wantMovie = !wanted.length || wanted.includes('movie');
  const wantShow = !wanted.length || wanted.includes('series') || wanted.includes('episode');
  const wantPerson = wanted.includes('person');
  const jobs = [];
  if (wantMovie) jobs.push(catalogFor(ctx, 'movie', 0, Math.max(limit, 1), view));
  if (wantShow) jobs.push(catalogFor(ctx, 'series', 0, Math.max(limit, 1), view));
  if (wantPerson && view && view.search) {
    jobs.push(tmdbGet(`/search/person?query=${encodeURIComponent(view.search)}&include_adult=false`).then((d) => ({
      items: ((d && d.results) || []).filter((r) => r && r.id && r.name).slice(0, Math.max(limit, 1)).map((r) => {
        if (r.profile_path) rememberTmdbArt(`p${r.id}`, { poster: r.profile_path });
        return baseItem({ id: `p${r.id}`, name: r.name, type: 'Person', poster: r.profile_path ? 'tmdb' : '', aspect: 0.6666667 });
      }),
    })));
  }
  const pages = await Promise.all(jobs);
  let items = [];
  if (typeof deps.localSearch === 'function' && (wantMovie || wantShow)) {
    for (const hit of deps.localSearch(ctx, view.search, Math.max(limit, 1)) || []) {
      const item = hit && localJellyItem(hit.item, hit.libId);
      if (!item) continue;
      if (wanted.length && !wanted.includes(String(item.Type || '').toLowerCase())) continue;
      items.push(item);
    }
  }
  for (const page of pages) items = items.concat((page && page.items) || []);
  const seen = new Set();
  items = items.filter((item) => {
    if (!item || !item.Id || seen.has(item.Id)) return false;
    seen.add(item.Id);
    return true;
  });
  items = await ageAllowedItems(ctx, items);
  return { items: items.slice(start, start + limit), total: items.length, paged: true };
}

async function seasonsFor(tmdbId) {
  const data = await tmdbGet(`/tv/${tmdbId}`);
  const seasons = data && Array.isArray(data.seasons) ? data.seasons : [];
  if (data) rememberTmdbArt(`t${tmdbId}`, { poster: data.poster_path, backdrop: data.backdrop_path });
  return seasons.filter((s) => s && Number(s.season_number) > 0).map((s) => {
    const seasonPoster = s.poster_path || (data && data.poster_path);
    rememberTmdbArt(`n${tmdbId}s${s.season_number}`, { poster: seasonPoster, backdrop: data && data.backdrop_path });
    return baseItem({
      id: `n${tmdbId}s${s.season_number}`,
      name: s.name || `Season ${s.season_number}`,
      type: 'Season',
      overview: s.overview || '',
      year: Number(String(s.air_date || '').slice(0, 4)) || null,
      premiere: s.air_date || null,
      poster: seasonPoster,
      backdrop: data && data.backdrop_path,
      aspect: 0.6666667,
      childCount: Number(s.episode_count) || 0,
      extra: { IsFolder: true, SeriesId: `t${tmdbId}`, SeriesName: data.name || '', IndexNumber: s.season_number },
    });
  });
}

async function episodesFor(tmdbId, season, preloadedShow = null) {
  const [show, data] = await Promise.all([
    preloadedShow ? Promise.resolve(preloadedShow) : tmdbGet(`/tv/${tmdbId}`),
    tmdbGet(`/tv/${tmdbId}/season/${season}`),
  ]);
  const eps = data && Array.isArray(data.episodes) ? data.episodes : [];
  if (show) {
    rememberTmdbArt(`t${tmdbId}`, { poster: show.poster_path, backdrop: show.backdrop_path });
    rememberPlaySpecMeta(`t:${tmdbId}`, {
      name: show.name || '',
      year: Number(String(show.first_air_date || '').slice(0, 4)) || undefined,
      typical: Array.isArray(show.episode_run_time) ? Number(show.episode_run_time[0]) : 0,
    });
  }
  if (eps.length) {
    const runtimes = new Map();
    for (const ep of eps) {
      if (ep && ep.episode_number) runtimes.set(Number(ep.episode_number), Number(ep.runtime) || 0);
    }
    rememberPlaySpecMeta(`s:${tmdbId}:${season}`, { runtimes });
  }
  return eps.filter((ep) => ep && ep.episode_number).map((ep) => {
    const epPoster = ep.still_path || (show && show.backdrop_path) || (show && show.poster_path);
    const epBackdrop = ep.still_path || (show && show.backdrop_path);
    rememberTmdbArt(`e${tmdbId}s${season}e${ep.episode_number}`, { poster: epPoster, backdrop: epBackdrop });
    return baseItem({
      id: `e${tmdbId}s${season}e${ep.episode_number}`,
      name: ep.name || `Episode ${ep.episode_number}`,
      type: 'Episode',
      overview: ep.overview || '',
      year: Number(String(ep.air_date || '').slice(0, 4)) || null,
      premiere: ep.air_date || null,
      runtime: ep.runtime,
      poster: epPoster,
      thumb: epPoster,
      backdrop: epBackdrop,
      aspect: ep.still_path || (show && show.backdrop_path) ? 1.7777778 : 0.6666667,
      extra: {
        MediaType: 'Video',
        LocationType: 'Remote',
        SeriesId: `t${tmdbId}`,
        SeriesName: (show && show.name) || '',
        SeasonId: `n${tmdbId}s${season}`,
        SeasonName: (data && data.name) || `Season ${season}`,
        ParentIndexNumber: season,
        IndexNumber: ep.episode_number,
        ...detailExtra({ vote_average: ep.vote_average, credits: { cast: ep.guest_stars, crew: ep.crew } }, 'tv'),
      },
    });
  });
}

function warmJellyfinPlay(ctx, itemId, parsed) {
  if (!parsed || (parsed.type !== 'movie' && parsed.type !== 'episode')) return;
  if (requestedVersionQuality(itemId)) return;
  if (typeof deps.jellyfinPrepare !== 'function') return;
  // The details page starts the file search for the default 1080p version so pressing Play
  // joins the warm mount immediately; picking 4K in the Version dropdown mounts 4K on demand.
  playSpec(parsed).then((spec) => {
    if (!spec) return;
    spec.resumeFrac = resumeFracFor(resumeStartSeconds(ctx, itemId, null, spec.runtime), spec.runtime);
    spec.allow4k = false;
    deps.jellyfinPrepare(ctx, spec);
  }).catch(() => {});
}

// Android TV and Roku send the movie id as MediaSourceId, never our mount id.
// Remember the mount each person last played for each movie + version quality, so a second
// PlaybackInfo (audio switch, seek, replay) reuses it while switching 1080p <-> 4K mounts fresh.
const lastMount = new Map();
const LAST_MOUNT_CAP = 500;

function lastMountKey(uid, itemId, quality = '') {
  return `${uid}:${internalItemId(itemId).toLowerCase()}:${quality || 'default'}`;
}

function rememberMount(uid, itemId, mountId, quality = '') {
  if (!uid || !itemId || !mountId) return;
  const key = lastMountKey(uid, itemId, quality);
  lastMount.delete(key);
  lastMount.set(key, String(mountId));
  if (quality) {
    const latestKey = lastMountKey(uid, itemId, 'latest');
    lastMount.delete(latestKey);
    lastMount.set(latestKey, String(mountId));
  }
  while (lastMount.size > LAST_MOUNT_CAP) lastMount.delete(lastMount.keys().next().value);
}

function liveStream(mountId, uid) {
  if (!mountId || typeof deps.jellyfinStream !== 'function') return null;
  const found = deps.jellyfinStream(mountId, uid);
  return found && (found.hlsUrl || found.remuxUrl || found.streamUrl) ? found : null;
}

function reusableMount(uid, itemId, sentId) {
  const direct = liveStream(sentId, uid);
  if (direct) return { id: sentId, stream: direct };
  const baseSent = stripVersionSuffix(sentId);
  if (sentId && itemId && internalItemId(baseSent).toLowerCase() !== internalItemId(itemId).toLowerCase()) return null;
  const targetId = itemId || baseSent;
  if (!targetId) return null;
  const q = requestedVersionQuality(sentId) || requestedVersionQuality(itemId);
  const candidates = q ? [lastMountKey(uid, targetId, q)] : [lastMountKey(uid, targetId, 'latest'), lastMountKey(uid, targetId, 'default')];
  for (const key of candidates) {
    const remembered = lastMount.get(key);
    const stream = liveStream(remembered, uid);
    if (stream) return { id: remembered, stream };
    if (remembered) lastMount.delete(key);
  }
  return null;
}

// Real audio rows for a usenet mount, once its tracks are known. Embedded
// captions are left out: those are served through the subtitle map instead.
const mountProbes = new Map();
const PROBE_WAIT_MS = 1500;

async function mountProbe(mountId, uid) {
  if (!mountId) return null;
  if (mountProbes.has(mountId)) return mountProbes.get(mountId);
  if (typeof deps.jellyfinTracks !== 'function') return null;
  let timer;
  const got = await Promise.race([
    Promise.resolve().then(() => deps.jellyfinTracks(mountId, uid)).catch(() => null),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), PROBE_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  const video = got && Array.isArray(got.video) ? got.video : [];
  const audio = got && Array.isArray(got.audio) ? got.audio : [];
  if (!video.length && !audio.length) return null;
  const probe = {
    video, audio,
    duration: Number(got.duration) || null,
    format: String(got.format || ''),
    bitRate: Number(got.bitRate) || null,
  };
  mountProbes.set(mountId, probe);
  while (mountProbes.size > 200) mountProbes.delete(mountProbes.keys().next().value);
  return probe;
}

// The TV reads the caption it is showing from DefaultSubtitleStreamIndex.
// Undefined looks like a caption is on when it is off.
function chosenSubtitleIndex(streams, wanted) {
  if (wanted == null || wanted === '') return -1;
  const n = Number(wanted);
  if (!Number.isFinite(n) || n < 0) return -1;
  return (streams || []).some((row) => row.Type === 'Subtitle' && row.Index === n) ? n : -1;
}

const playSpecMetaCache = new Map();
const PLAY_SPEC_META_CAP = 1000;
const PLAY_SPEC_META_TTL_MS = 30 * 60 * 1000;
function rememberPlaySpecMeta(key, val) {
  if (!key || !val) return;
  playSpecMetaCache.delete(key);
  playSpecMetaCache.set(key, { val, exp: Date.now() + PLAY_SPEC_META_TTL_MS });
  while (playSpecMetaCache.size > PLAY_SPEC_META_CAP) {
    playSpecMetaCache.delete(playSpecMetaCache.keys().next().value);
  }
}
function getPlaySpecMeta(key) {
  const hit = playSpecMetaCache.get(key);
  if (!hit) return null;
  if (hit.exp <= Date.now()) { playSpecMetaCache.delete(key); return null; }
  return hit.val;
}

async function playSpec(parsed) {
  if (!parsed) return null;
  if (parsed.type === 'movie') {
    const cached = getPlaySpecMeta(`m:${parsed.tmdbId}`);
    let title = cached && cached.title;
    let year = cached && cached.year;
    let runtime = cached ? cached.runtime : 0;
    if (!title) {
      const d = await tmdbGet(`/movie/${parsed.tmdbId}`);
      if (!d || !d.title) return null;
      title = d.title;
      year = Number(String(d.release_date || '').slice(0, 4)) || undefined;
      runtime = Number(d.runtime) || 0;
      rememberPlaySpecMeta(`m:${parsed.tmdbId}`, { title, year, runtime });
    }
    return {
      q: `${title}${year ? ` ${year}` : ''}`,
      tmdbId: parsed.tmdbId,
      mediaType: 'movie',
      year,
      runtime,
    };
  }
  if (parsed.type !== 'episode') return null;
  const cachedShow = getPlaySpecMeta(`t:${parsed.tmdbId}`);
  const cachedSeason = getPlaySpecMeta(`s:${parsed.tmdbId}:${parsed.season}`);
  const [show, season] = await Promise.all([
    cachedShow && cachedShow.name ? Promise.resolve(null) : tmdbGet(`/tv/${parsed.tmdbId}`),
    cachedSeason ? Promise.resolve(null) : tmdbGet(`/tv/${parsed.tmdbId}/season/${parsed.season}`),
  ]);
  const showName = (cachedShow && cachedShow.name) || (show && show.name) || '';
  if (!showName) return null;
  const year = cachedShow ? cachedShow.year : (Number(String((show && show.first_air_date) || '').slice(0, 4)) || undefined);
  const typical = cachedShow ? cachedShow.typical : (Array.isArray(show && show.episode_run_time) ? Number(show.episode_run_time[0]) : 0);
  if (show && show.name) rememberPlaySpecMeta(`t:${parsed.tmdbId}`, { name: show.name, year, typical });
  let epRuntime = 0;
  if (cachedSeason && cachedSeason.runtimes) {
    epRuntime = Number(cachedSeason.runtimes.get(Number(parsed.episode))) || 0;
  } else if (season && Array.isArray(season.episodes)) {
    const ep = season.episodes.find((row) => row.episode_number === parsed.episode);
    epRuntime = Number(ep && ep.runtime) || 0;
  }
  const code = `S${pad2(parsed.season)}E${pad2(parsed.episode)}`;
  return {
    q: `${showName} ${code}`,
    tmdbId: parsed.tmdbId,
    mediaType: 'tv',
    season: parsed.season,
    ep: parsed.episode,
    year,
    runtime: epRuntime || typical || 0,
  };
}

// An audio or caption switch mid-movie sends PositionTicks instead of
// StartTimeTicks. Without it the movie restarts at 0:00.
function ticksField(body, q, name) {
  const lower = name.toLowerCase();
  const pairs = [
    ...(body && typeof body === 'object' ? Object.entries(body) : []),
    ...(q ? [...q] : []),
  ];
  for (const [key, value] of pairs) {
    if (key.toLowerCase() === lower && Number(value) > 0) return Number(value);
  }
  return 0;
}

function streamStart(ctx, body) {
  const q = ctx && ctx.url && ctx.url.searchParams;
  const ticks = ticksField(body, q, 'StartTimeTicks') || ticksField(body, q, 'PositionTicks');
  if (ticks > 0) return Math.min(10 * 86400, Math.round(ticks / 10000000));
  const start = Number(q && q.get('start'));
  return start > 0 ? Math.min(10 * 86400, Math.round(start)) : 0;
}

// Same fraction the Triboon app sends on Continue Watching. The mount warms
// that minute before the first picture, instead of the opening of the file.
function resumeFracFor(startSeconds, runtimeMinutes) {
  const start = Math.max(0, Number(startSeconds) || 0);
  const runtime = Math.max(0, Number(runtimeMinutes) || 0) * 60;
  if (!(start >= 1) || !(runtime > start + 1)) return 0;
  return Math.min(0.98, start / runtime);
}

// The TV sends 0 when it has no saved minute. A Trakt percent is that minute.
// A real pause already rides in StartTimeTicks, and 0 then means "play from the start".
function traktResumeSeconds(row, runtimeMinutes) {
  if (!row || row.watched) return 0;
  const pos = Math.max(0, Number(row.position) || 0);
  if (pos > 30) return 0;
  const pct = Number(row.traktPct) || 0;
  const runtime = Math.max(0, Number(runtimeMinutes) || 0) * 60;
  if (!(pct > 2) || !(runtime > 60)) return 0;
  return Math.min(Math.floor(runtime * 0.98), Math.round((runtime * pct) / 100));
}

function resumeStartSeconds(ctx, itemId, body, runtimeMinutes) {
  const asked = streamStart(ctx, body);
  if (asked >= 1) return asked;
  const key = watchKeyFromId(itemId);
  if (!key || typeof deps.jellyfinWatchGet !== 'function') return 0;
  return traktResumeSeconds(deps.jellyfinWatchGet(ctx, key), runtimeMinutes);
}

function itemUuid(id) {
  const s = canonicalUuid(id);
  return ITEM_UUID.test(s) ? s : '';
}

// Roku's native HLS player drops muxed audio inside fMP4 (.m4s) segments and chokes
// on fMP4 discontinuity pads, so serve MPEG-TS HLS (&fmt=ts) to Roku and any client
// whose HLS TranscodingProfile explicitly requests ts without mp4.
function wantsTsHls(ctx, body) {
  const hdr = (ctx && ctx.req && ctx.req.headers) || {};
  const blob = `${hdr['user-agent'] || ''} ${hdr.authorization || ''} ${hdr['x-emby-authorization'] || ''}`;
  if (/\bRoku\b/i.test(blob)) return true;
  const profile = queryField(ctx, body, 'DeviceProfile');
  const tps = objField(profile, 'TranscodingProfiles');
  if (!Array.isArray(tps)) return false;
  const hlsVideo = tps.filter((p) => p
    && String(objField(p, 'Type') || 'Video').toLowerCase() === 'video'
    && String(objField(p, 'Protocol') || '').toLowerCase() === 'hls');
  if (!hlsVideo.length) return false;
  const hasTs = hlsVideo.some((p) => /\b(?:ts|mpegts)\b/i.test(String(objField(p, 'Container') || '')));
  const hasMp4 = hlsVideo.some((p) => /\b(?:mp4|fmp4)\b/i.test(String(objField(p, 'Container') || '')));
  return hasTs && !hasMp4;
}

// Older 1080p Roku sticks lack an HEVC/AV1 decoder; when serving MPEG-TS HLS,
// ask /api/hls to transcode video to H.264 if DeviceProfile explicitly excludes the source codec.
function tsNeedsVideoTranscode(body, probe) {
  const video = probe && probe.video && probe.video[0];
  if (!video || !video.codec) return false;
  const profile = queryField(null, body, 'DeviceProfile');
  if (!profile || typeof profile !== 'object') return false;
  const profiles = [
    ...(Array.isArray(objField(profile, 'DirectPlayProfiles')) ? objField(profile, 'DirectPlayProfiles') : []),
    ...(Array.isArray(objField(profile, 'TranscodingProfiles')) ? objField(profile, 'TranscodingProfiles') : []),
  ].filter((p) => p && String(objField(p, 'Type') || 'Video').toLowerCase() === 'video' && objField(p, 'VideoCodec'));
  if (!profiles.length) return false;
  return !profiles.some((p) => listMatches(objField(p, 'VideoCodec'), video.codec, CODEC_NAMES));
}

function playPath(payload, startSeconds, audioRel, itemId, durationSeconds, opts = {}) {
  // Short pieces, not one endless file. A phone, TV, or desktop that
  // downloads the whole movie holds it all in memory. The official phone
  // app also refuses anything except an HLS playlist.
  const rel = payload && (payload.hlsUrl || payload.remuxUrl);
  if (!rel) return '';
  let pathOnly = rel.replace(/^https?:\/\/[^/]+/i, '');
  // The phone reads the movie id from the address. A mount id is not one, so
  // play says "source error" and the picture never starts. The address has to
  // end in .m3u8 or the phone will not treat it as a playlist.
  const qpos = pathOnly.indexOf('?');
  const bare = qpos === -1 ? pathOnly : pathOnly.slice(0, qpos);
  const isHls = /\/api\/hls\/[^/]+$/.test(bare);
  if (isHls) {
    const movie = itemUuid(itemId);
    const mid = movie ? `/${movie}` : '';
    let qs = qpos === -1 ? '' : pathOnly.slice(qpos);
    if (opts.playSessionId && qs) {
      qs = qs.replace(/([?&])ps=[^&]*(&?)/g, (_, pre, post) => (pre === '?' ? (post ? '?' : '') : (post ? '&' : '')));
      if (qs === '?' || qs === '&') qs = '';
    }
    pathOnly = `${bare}${mid}/master.m3u8${qs}`;
  }
  const join = pathOnly.includes('?') ? '&' : '?';
  const start = Math.max(0, Math.round(Number(startSeconds) || 0));
  const audio = Math.max(0, parseInt(audioRel, 10) || 0);
  const dur = Math.round(Number(durationSeconds) || 0);
  const durQ = dur >= 1 && dur <= 10 * 3600 ? `&dur=${dur}` : '';
  const fmtQ = isHls && opts.ts ? '&fmt=ts' : '';
  const tcQ = isHls && opts.ts && opts.transcode ? '&transcode=1' : '';
  const psQ = isHls && opts.playSessionId ? `&ps=${encodeURIComponent(String(opts.playSessionId))}` : '';
  // Skip asks again with a new start, because the live pipe itself cannot jump.
  return `${pathOnly}${join}start=${start}&audio=${audio}&audioSafe=1${durQ}${fmtQ}${tcQ}${psQ}`;
}

// A browser following a redirect needs the full address. PlaybackInfo does not.
// The apps add the server themselves.
function servedPlayUrl(ctx, payload, startSeconds, audioRel, itemId, durationSeconds, opts = {}) {
  const rel = playPath(payload, startSeconds, audioRel, itemId, durationSeconds, opts);
  if (!rel) return '';
  if (/^https?:\/\//i.test(rel)) return rel;
  return `${clientAddress(ctx)}${rel}`;
}

// Desktop still wants a web-shaped source. Android TV 0.19 drops that shape
// and crashes the next time you press play.
const qcExchange = new Map();
const qcMeta = new Map();
const displayPrefsStore = new Map();
const playSessionMounts = new Map();
const stoppedPlaySessions = new Set();
const deviceMounts = new Map();

function playSessionMapKey(uid, playSessionId) {
  return `${uid}:${playSessionId}`;
}

function recordStoppedPlaySession(uid, playSessionId) {
  if (!uid || !playSessionId) return;
  const k = playSessionMapKey(uid, playSessionId);
  stoppedPlaySessions.delete(k);
  stoppedPlaySessions.add(k);
  while (stoppedPlaySessions.size > 1000) stoppedPlaySessions.delete(stoppedPlaySessions.values().next().value);
}

function rememberPlaySessionMount(uid, playSessionId, deviceId, mountId, itemId = '', mediaSourceId = '') {
  if (!uid || !mountId) return;
  const normItem = itemId ? internalItemId(itemId).toLowerCase() : '';
  const normMs = String(mediaSourceId || '').trim();
  if (playSessionId) {
    const pk = playSessionMapKey(uid, playSessionId);
    playSessionMounts.delete(pk);
    playSessionMounts.set(pk, {
      uid,
      playSessionId: String(playSessionId),
      mountId: String(mountId),
      itemId: normItem,
      mediaSourceId: normMs,
      deviceId: String(deviceId || ''),
    });
    while (playSessionMounts.size > 500) playSessionMounts.delete(playSessionMounts.keys().next().value);
  }
  if (deviceId) {
    const k = `${uid}:${deviceId}`;
    deviceMounts.delete(k);
    deviceMounts.set(k, {
      mountId: String(mountId),
      playSessionId: String(playSessionId || ''),
      itemId: normItem,
      mediaSourceId: normMs,
      deviceId: String(deviceId || ''),
    });
    while (deviceMounts.size > 500) deviceMounts.delete(deviceMounts.keys().next().value);
  }
}

function recMatchesStopMedia(rec, { mediaSourceId = '', itemId = '' } = {}) {
  if (!rec) return false;
  const wantItem = itemId ? internalItemId(itemId).toLowerCase() : '';
  const wantMs = String(mediaSourceId || '').trim();
  if (wantItem) {
    if (!rec.itemId || rec.itemId !== wantItem) return false;
  }
  if (wantMs) {
    const baseMs = wantMs.includes(':') ? wantMs.slice(0, wantMs.indexOf(':')) : wantMs;
    const msAsItem = internalItemId(baseMs).toLowerCase();
    const matchesMount = rec.mountId && (rec.mountId === wantMs || rec.mountId === baseMs);
    const matchesMs = rec.mediaSourceId && (rec.mediaSourceId === wantMs || rec.mediaSourceId === baseMs);
    const matchesItem = rec.itemId && (rec.itemId === msAsItem || rec.itemId === wantMs.toLowerCase());
    if (!matchesMount && !matchesMs && !matchesItem) return false;
  }
  return true;
}

// Resolve exact Jellyfin stop targets without ever letting a stale, contradictory, or under-scoped
// selector kill another movie or another device's stream (6th Audit #2 + 7th Audit #4).
function resolveJellyfinStopTargets(uid, { playSessionId = '', deviceId = '', mediaSourceId = '', itemId = '' } = {}) {
  if (!uid) return { targets: [], matchedExplicit: false };
  const ps = String(playSessionId || '').trim();
  const dev = String(deviceId || '').trim();
  const ms = String(mediaSourceId || '').trim();
  const it = String(itemId || '').trim();
  const targets = [];

  const unlinkDeviceRecIfMatches = (devId, matchPsId) => {
    if (!devId || !matchPsId) return;
    const devKey = `${uid}:${devId}`;
    const devRec = deviceMounts.get(devKey);
    if (devRec && devRec.playSessionId === matchPsId) deviceMounts.delete(devKey);
  };

  if (ps) {
    const pk = playSessionMapKey(uid, ps);
    const rec = playSessionMounts.get(pk);
    if (!rec || rec.uid !== uid) return { targets: [], matchedExplicit: false };
    if (dev && rec.deviceId && rec.deviceId !== dev) return { targets: [], matchedExplicit: false };
    if ((ms || it) && !recMatchesStopMedia(rec, { mediaSourceId: ms, itemId: it })) {
      return { targets: [], matchedExplicit: false };
    }
    playSessionMounts.delete(pk);
    recordStoppedPlaySession(uid, ps);
    unlinkDeviceRecIfMatches(rec.deviceId, ps);
    targets.push({ stopId: rec.mountId, stopOpts: { playSessionId: ps, deviceId: rec.deviceId || dev } });
    return { targets, matchedExplicit: true };
  }

  if (dev) {
    const devKey = `${uid}:${dev}`;
    const devRec = deviceMounts.get(devKey);
    const seenPs = new Set();
    if (!ms && !it) {
      if (devRec) {
        deviceMounts.delete(devKey);
        if (devRec.playSessionId) {
          playSessionMounts.delete(playSessionMapKey(uid, devRec.playSessionId));
          recordStoppedPlaySession(uid, devRec.playSessionId);
        }
        targets.push({
          stopId: devRec.mountId,
          stopOpts: devRec.playSessionId ? { playSessionId: devRec.playSessionId, deviceId: dev } : { deviceId: dev },
        });
      }
      return { targets, matchedExplicit: targets.length > 0 };
    }
    // Selector carries both DeviceId and MediaSourceId/ItemId (no PlaySessionId): ONLY stop
    // sessions on this device that actually match the requested movie/source — NEVER kill a newer
    // Movie B currently tracked in deviceMounts when a delayed stop arrives for Movie A!
    if (devRec && recMatchesStopMedia(devRec, { mediaSourceId: ms, itemId: it })) {
      deviceMounts.delete(devKey);
      if (devRec.playSessionId) {
        playSessionMounts.delete(playSessionMapKey(uid, devRec.playSessionId));
        recordStoppedPlaySession(uid, devRec.playSessionId);
        seenPs.add(devRec.playSessionId);
      }
      targets.push({
        stopId: devRec.mountId,
        stopOpts: devRec.playSessionId ? { playSessionId: devRec.playSessionId, deviceId: dev } : { deviceId: dev },
      });
    }
    for (const [k, rec] of [...playSessionMounts.entries()]) {
      const recPs = (rec && rec.playSessionId) || k;
      if (!rec || rec.uid !== uid || rec.deviceId !== dev || seenPs.has(recPs)) continue;
      if (!recMatchesStopMedia(rec, { mediaSourceId: ms, itemId: it })) continue;
      playSessionMounts.delete(k);
      recordStoppedPlaySession(uid, recPs);
      unlinkDeviceRecIfMatches(dev, recPs);
      seenPs.add(recPs);
      targets.push({ stopId: rec.mountId, stopOpts: { playSessionId: recPs, deviceId: dev } });
    }
    return { targets, matchedExplicit: targets.length > 0 };
  }

  if (ms || it) {
    // MediaSourceId/ItemId-only stop with NO PlaySessionId and NO DeviceId: never kill tracked
    // device-bound streams (or multiple concurrent streams) belonging to other devices.
    const matches = [];
    for (const [k, rec] of playSessionMounts.entries()) {
      if (!rec || rec.uid !== uid) continue;
      if (recMatchesStopMedia(rec, { mediaSourceId: ms, itemId: it })) matches.push([k, rec]);
    }
    if (matches.length === 1 && !matches[0][1].deviceId) {
      const [mapKey, rec] = matches[0];
      const recPs = (rec && rec.playSessionId) || mapKey;
      playSessionMounts.delete(mapKey);
      recordStoppedPlaySession(uid, recPs);
      targets.push({ stopId: rec.mountId, stopOpts: { playSessionId: recPs } });
      return { targets, matchedExplicit: true };
    }
    const resolved = reusableMount(uid, it || ms, ms);
    const anonMountId = (resolved && resolved.id) || (matches.length === 1 ? matches[0][1].mountId : ms);
    if (anonMountId) {
      targets.push({ stopId: anonMountId, stopOpts: { onlyAnonymous: true } });
    }
    return { targets, matchedExplicit: false };
  }

  return { targets: [], matchedExplicit: false };
}

function hasActivePlaySessionForItem(uid, itemId) {
  if (!uid || !itemId) return false;
  const norm = internalItemId(itemId).toLowerCase();
  for (const rec of playSessionMounts.values()) {
    if (rec && rec.uid === uid && rec.itemId && rec.itemId === norm) return true;
  }
  return false;
}

function desktopWebPlayer(ctx) {
  const hdr = (ctx && ctx.req && ctx.req.headers) || {};
  const blob = `${hdr['user-agent'] || ''} ${hdr.authorization || ''} ${hdr['x-emby-authorization'] || ''}`;
  // Native players (including Jellyfin Desktop / Jellyfin Media Player / Kodi / VidHub / Streamyfin /
  // Fladder / VLC / AppleTV) must evaluate direct play instead of being forced onto transcoded HLS.
  if (/Android|Tizen|Web0S|web0s|iPhone|iPad|iPod|Swiftfin|Infuse|VidHub|Streamyfin|Fladder|Kodi|JellyCon|\bmpv\b|\bVLC\b|AppleTV|tvOS|CFNetwork|Roku|Jellyfin Mobile|JellyfinDesktop|Jellyfin(?:%20|\s+)Desktop|Jellyfin(?:%20|\s+)Media(?:%20|\s+)Player/i.test(blob)) return false;
  if (/Emby/i.test(blob) && /Windows/i.test(blob)) return true;
  return /Chrome\/|Edg\/|Firefox\/|Safari\//i.test(blob);
}

// Every app adds the server it already signed into. A full http address gets
// glued on a second time, so Android, Fire TV, and Roku ask for a page that
// is not there. The website, Samsung, and LG do the same glue.
function playUrlForClient(ctx, payload, startSeconds, audioRel, itemId, durationSeconds, opts = {}) {
  const ts = opts.ts !== undefined ? opts.ts : wantsTsHls(ctx, opts.body);
  return playPath(payload, startSeconds, audioRel, itemId, durationSeconds, { ...opts, ts });
}

function playLink(ctx, payload, startSeconds) {
  return servedPlayUrl(ctx, payload, startSeconds);
}

async function handleKind(kind, ctx) {
  if (doorStore.getStore() !== ctx) return doorStore.run(ctx, () => handleKind(kind, ctx));
  const { auth, send, readJson, throttled, clientIp, clearLoginThrottle } = deps;
  const cors = jellyfinCors(ctx && ctx.req);
  const brand = ctx && ctx.brand;
  if (ctx && ctx.door === 'emby') {
    if (!embyDoorOpen()) return send(ctx.res, 404, { error: 'not found' });
  } else if (!jellyfinEnabled(settingsPeek())) {
    return send(ctx.res, 404, { error: 'not found' });
  }
  if (kind === 'ping') {
    drainReq(ctx.req);
    return sendJsonPrimitive(ctx, 200, 'Jellyfin Server', cors);
  }
  if (kind === 'utcTime') {
    return sendJsonPrimitive(ctx, 200, new Date().toISOString(), cors);
  }
  if (kind === 'brandingCss') {
    ctx.res.writeHead(200, { ...cors, 'content-type': 'text/css; charset=utf-8', 'content-length': '0' });
    return ctx.res.end();
  }
  if (kind === 'emptyPage' && ctx.m && ctx.m[1] && !owns(ctx, ctx.m[1])) {
    return send(ctx.res, 403, { error: 'not your shelf' }, cors);
  }
  if (kind === 'infoPublic') return send(ctx.res, 200, publicInfo(ctx), { ...cors, 'cache-control': 'no-store' });
  if (kind === 'info') {
    return send(ctx.res, 200, {
      ...publicInfo(ctx),
      OperatingSystemDisplayName: 'Triboon',
      SystemArchitecture: 'X64',
      EncoderLocation: 'System',
      HasPendingRestart: false,
      HasUpdateAvailable: false,
      SupportsLibraryMonitor: false,
      CanSelfRestart: false,
      CanLaunchWebBrowser: false,
      CompletedInstallations: [],
    }, cors);
  }
  if (kind === 'systemConfig' || kind === 'startup') {
    return send(ctx.res, 200, {
      ServerName: brand && brand.serverName ? brand.serverName : jellyfinServerName(),
      IsStartupWizardCompleted: true,
      UICulture: 'en-US',
      MetadataCountryCode: 'US',
    }, cors);
  }
  if (kind === 'branding') {
    return send(ctx.res, 200, { LoginDisclaimer: '', CustomCss: '', SplashscreenEnabled: false }, cors);
  }
  if (kind === 'quickConnect') {
    const enabled = brand ? !!brand.quickConnect : jellyfinQuickConnectOn();
    return sendJsonPrimitive(ctx, 200, enabled, cors);
  }
  if (kind === 'qcInitiate') {
    drainReq(ctx.req);
    const enabled = brand ? !!brand.quickConnect : jellyfinQuickConnectOn();
    if (!enabled) return send(ctx.res, 400, { error: 'quick connect is off' }, cors);
    if (throttled(ctx, `jfqc:${clientIp(ctx)}`, { max: 30, windowMs: 600000, lockMs: 600000 })) return;
    // Three minutes: the code is on the TV, and the person approves it in the Triboon app.
    const created = auth.qcCreate((brand && brand.qcLabel) || 'Jellyfin', 3 * 60 * 1000, {
      source: 'jellyfin',
      creatorIp: clientIp(ctx),
    });
    const meta = {
      DeviceId: authQuoted(ctx, 'DeviceId'),
      DeviceName: authQuoted(ctx, 'Device'),
      AppName: authQuoted(ctx, 'Client'),
      AppVersion: authQuoted(ctx, 'Version'),
      DateAdded: new Date().toISOString(),
    };
    qcMeta.delete(created.secret);
    qcMeta.set(created.secret, meta);
    while (qcMeta.size > 200) qcMeta.delete(qcMeta.keys().next().value);
    return send(ctx.res, 200, {
      Authenticated: false,
      Secret: created.secret,
      Code: created.code,
      ...meta,
    }, cors);
  }
  if (kind === 'qcConnect') {
    const enabled = brand ? !!brand.quickConnect : jellyfinQuickConnectOn();
    if (!enabled) return send(ctx.res, 400, { error: 'quick connect is off' }, cors);
    const q = ctx.url && ctx.url.searchParams;
    const secret = qGet(q, 'secret', 'Secret');
    const code = auth.qcFindBySecret(secret);
    const polled = code ? auth.qcPoll(code, { secret, expectedSource: 'jellyfin' }) : { status: 'expired' };
    const meta = qcMeta.get(String(secret || '')) || {
      DeviceId: authQuoted(ctx, 'DeviceId'),
      DeviceName: authQuoted(ctx, 'Device'),
      AppName: authQuoted(ctx, 'Client'),
      AppVersion: authQuoted(ctx, 'Version'),
      DateAdded: new Date().toISOString(),
    };
    if (polled && polled.status === 'pending') {
      return send(ctx.res, 200, {
        Authenticated: false,
        Secret: String(secret || ''),
        Code: String(code || ''),
        ...meta,
      }, cors);
    }
    if (!polled || polled.status !== 'approved' || !polled.token) {
      qcMeta.delete(String(secret || ''));
      return send(ctx.res, 404, { error: 'expired' }, cors);
    }
    const claims = auth.verifyToken(polled.token, 'session');
    const user = claims && auth.getUser(claims.uid);
    if (!claims || !user || !auth.claimsValidForUser(claims, user)) return send(ctx.res, 404, { error: 'expired' }, cors);
    qcMeta.delete(String(secret || ''));
    // Keep a short-lived one-time exchange slot so Jellyfin 10.8+ clients that follow
    // GET /QuickConnect/Connect with POST /Users/AuthenticateWithQuickConnect also succeed.
    if (secret) {
      const now = Date.now();
      for (const [k, v] of qcExchange) if (now - v.at > 30000) qcExchange.delete(k);
      qcExchange.set(String(secret), { token: polled.token, uid: user.id, at: now });
      while (qcExchange.size > 100) qcExchange.delete(qcExchange.keys().next().value);
    }
    return send(ctx.res, 200, {
      Authenticated: true,
      Secret: String(secret || ''),
      Code: String(code || ''),
      ...meta,
      User: userDto(user),
      AccessToken: polled.token,
      ServerId: doorServerId(),
    }, cors);
  }
  if (kind === 'qcAuthenticate') {
    const enabled = brand ? !!brand.quickConnect : jellyfinQuickConnectOn();
    if (!enabled) return send(ctx.res, 400, { error: 'quick connect is off' }, cors);
    let body = {};
    try { body = (await readJson(ctx.req)) || {}; } catch {
      return send(ctx.res, 400, { error: 'bad json' }, cors);
    }
    const secret = String(body.Secret || body.secret || '').trim();
    if (!secret) return send(ctx.res, 400, { error: 'secret required' }, cors);
    let token = '';
    const stashed = qcExchange.get(secret);
    if (stashed) {
      qcExchange.delete(secret);
      if (Date.now() - stashed.at <= 30000) token = stashed.token;
    }
    if (!token) {
      const code = auth.qcFindBySecret(secret);
      const polled = code ? auth.qcPoll(code, { secret, expectedSource: 'jellyfin' }) : null;
      if (polled && polled.status === 'approved' && polled.token) token = polled.token;
    }
    if (!token) return send(ctx.res, 401, { error: 'quick connect not approved' }, cors);
    const claims = auth.verifyToken(token, 'session');
    const user = claims && auth.getUser(claims.uid);
    if (!claims || !user || !auth.claimsValidForUser(claims, user)) return send(ctx.res, 401, { error: 'unknown user' }, cors);
    return send(ctx.res, 200, {
      User: userDto(user),
      SessionInfo: sessionInfoDto(ctx, user),
      AccessToken: token,
      ServerId: doorServerId(),
    }, cors);
  }
  if (kind === 'qcAuthorize') {
    const enabled = brand ? !!brand.quickConnect : jellyfinQuickConnectOn();
    if (!enabled) return send(ctx.res, 400, { error: 'quick connect is off' }, cors);
    if (throttled(ctx, `qcapprove:${ctx.user.id}`, { max: 10, windowMs: 60000, lockMs: 60000 })) return;
    let body = {};
    try { body = await readJson(ctx.req); } catch { body = {}; }
    const q = ctx.url && ctx.url.searchParams;
    const code = String((body && (body.Code || body.code)) || qGet(q, 'code', 'Code') || '');
    try {
      auth.qcApprove(code, ctx.user.id);
      return sendJsonPrimitive(ctx, 200, true, cors);
    } catch (e) {
      return send(ctx.res, 400, { error: e.message || 'code expired or unknown' }, cors);
    }
  }
  if (kind === 'locale') {
    return send(ctx.res, 200, [{ Name: 'English', Value: 'en-us' }], cors);
  }
  if (kind === 'cultures') {
    return send(ctx.res, 200, [{
      Name: 'English',
      DisplayName: 'English',
      TwoLetterISOLanguageName: 'en',
      ThreeLetterISOLanguageName: 'eng',
      ThreeLetterISOLanguageNames: ['eng'],
    }], cors);
  }
  if (kind === 'countries') {
    return send(ctx.res, 200, [{
      Name: 'United States',
      DisplayName: 'United States',
      TwoLetterISORegionName: 'US',
      ThreeLetterISORegionName: 'USA',
    }], cors);
  }
  if (kind === 'ratings') {
    return send(ctx.res, 200, [
      { Name: 'G', Value: 1 }, { Name: 'PG', Value: 5 }, { Name: 'PG-13', Value: 7 },
      { Name: 'R', Value: 9 }, { Name: 'NC-17', Value: 10 },
      { Name: 'TV-Y', Value: 1 }, { Name: 'TV-G', Value: 1 }, { Name: 'TV-PG', Value: 5 },
      { Name: 'TV-14', Value: 8 }, { Name: 'TV-MA', Value: 9 },
    ], cors);
  }
  if (kind === 'me') return send(ctx.res, 200, userDto(ctx.user), cors);
  if (kind === 'userById') {
    if (!owns(ctx, ctx.m[1])) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    const user = userFromJellyfinId(ctx.m[1]);
    if (!user) return send(ctx.res, 404, { error: 'not found' }, cors);
    return send(ctx.res, 200, userDto(user), cors);
  }
  if (kind === 'userConfig') {
    if (!owns(ctx, ctx.m[1])) { drainReq(ctx.req); return send(ctx.res, 403, { error: 'not your shelf' }, cors); }
    drainReq(ctx.req);
    ctx.res.writeHead(204, { ...cors, 'x-content-type-options': 'nosniff' });
    return ctx.res.end();
  }
  if (kind === 'userImage') {
    return send(ctx.res, 404, { error: 'not found' }, cors);
  }
  if (kind === 'nextup') {
    const q = ctx.url && ctx.url.searchParams;
    const userId = qGet(q, 'userId', 'UserId');
    if (userId && !owns(ctx, userId)) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    const items = await ageAllowedItems(ctx, await nextUpItems(ctx));
    return send(ctx.res, 200, paintPage(ctx, pageOf(items, ctx)), cors);
  }
  if (kind === 'emptyPage') return send(ctx.res, 200, emptyPage(), cors);
  if (kind === 'counts') {
    return send(ctx.res, 200, {
      MovieCount: 0,
      SeriesCount: 0,
      EpisodeCount: 0,
      ArtistCount: 0,
      ProgramCount: 0,
      TrailerCount: 0,
      SongCount: 0,
      AlbumCount: 0,
      MusicVideoCount: 0,
      BoxSetCount: 0,
      BookCount: 0,
      ItemCount: 0,
    }, cors);
  }
  if (kind === 'displayPrefs' || kind === 'saveDisplayPrefs') {
    // The phone player requires every one of these. A missing field closes play.
    // Android TV also asks for "livetv" by that name. A 404 there is the error it shows.
    const q = ctx.url && ctx.url.searchParams;
    const userId = qGet(q, 'userId', 'UserId');
    if (userId && !owns(ctx, userId)) { drainReq(ctx.req); return send(ctx.res, 403, { error: 'not your shelf' }, cors); }
    const prefId = (ctx.m && ctx.m[1]) || 'usersettings';
    const client = String(qGet(q, 'client', 'Client') || 'emby').slice(0, 40);
    const uid = (ctx.user && ctx.user.id) || 'anon';
    const storeKey = `${uid}:${client.toLowerCase()}:${prefId.toLowerCase()}`;
    const basePrefs = {
      Id: prefId,
      Client: client,
      SortBy: 'SortName',
      SortOrder: 'Ascending',
      RememberSorting: true,
      RememberIndexing: false,
      ScrollDirection: 'Vertical',
      ShowBackdrop: true,
      ShowSidebar: false,
      PrimaryImageHeight: 0,
      PrimaryImageWidth: 0,
      CustomPrefs: prefId.toLowerCase() === 'usersettings' ? jellyfinDefaultDisplayCustomPrefs() : {},
    };
    if (kind === 'saveDisplayPrefs') {
      let body = {};
      try { body = (await readJson(ctx.req)) || {}; } catch { body = {}; }
      const prev = displayPrefsStore.get(storeKey) || basePrefs;
      const next = { ...prev, Id: prefId, Client: client };
      if (typeof body.SortBy === 'string') next.SortBy = body.SortBy.slice(0, 64);
      if (typeof body.SortOrder === 'string') next.SortOrder = body.SortOrder.slice(0, 32);
      if (typeof body.RememberSorting === 'boolean') next.RememberSorting = body.RememberSorting;
      if (typeof body.RememberIndexing === 'boolean') next.RememberIndexing = body.RememberIndexing;
      if (typeof body.ScrollDirection === 'string') next.ScrollDirection = body.ScrollDirection.slice(0, 32);
      if (typeof body.ShowBackdrop === 'boolean') next.ShowBackdrop = body.ShowBackdrop;
      if (typeof body.ShowSidebar === 'boolean') next.ShowSidebar = body.ShowSidebar;
      if (Number.isFinite(Number(body.PrimaryImageHeight))) next.PrimaryImageHeight = Math.trunc(Number(body.PrimaryImageHeight));
      if (Number.isFinite(Number(body.PrimaryImageWidth))) next.PrimaryImageWidth = Math.trunc(Number(body.PrimaryImageWidth));
      if (body.CustomPrefs && typeof body.CustomPrefs === 'object' && !Array.isArray(body.CustomPrefs)) {
        const clean = {};
        for (const [k, v] of Object.entries(body.CustomPrefs).slice(0, 50)) {
          if (typeof k === 'string' && k.length <= 80 && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v == null)) {
            clean[k] = v == null ? null : String(v).slice(0, 500);
          }
        }
        next.CustomPrefs = clean;
      }
      displayPrefsStore.delete(storeKey);
      displayPrefsStore.set(storeKey, next);
      while (displayPrefsStore.size > 500) displayPrefsStore.delete(displayPrefsStore.keys().next().value);
      ctx.res.writeHead(204, { ...cors, 'x-content-type-options': 'nosniff' });
      return ctx.res.end();
    }
    const saved = displayPrefsStore.get(storeKey);
    return send(ctx.res, 200, saved ? { ...basePrefs, ...saved, Id: prefId, Client: client } : basePrefs, cors);
  }
  if (kind === 'sessions') return send(ctx.res, 200, ctx.user ? [sessionInfoDto(ctx, ctx.user)] : [], cors);
  if (kind === 'plugins') return send(ctx.res, 200, [], cors);
  if (kind === 'rootFolder') {
    if (ctx.m && ctx.m[1] && !owns(ctx, ctx.m[1])) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    return send(ctx.res, 200, baseItem({
      id: 'root',
      name: 'Root',
      type: 'AggregateFolder',
      extra: { IsFolder: true },
    }), cors);
  }
  if (kind === 'genres') {
    const q = ctx.url && ctx.url.searchParams;
    const parent = internalItemId(qGet(q, 'ParentId', 'parentId'));
    const ids = parent === 'viewshows'
      ? [10759, 16, 35, 80, 99, 18, 10751, 10762, 9648, 10763, 10764, 10765, 10766, 10767, 10768, 37]
      : (parent === 'viewmovies'
        ? [28, 12, 16, 35, 80, 99, 18, 10751, 14, 36, 27, 10402, 9648, 10749, 878, 53, 10752, 10770, 37]
        : Object.keys(GENRE_BY_ID).map(Number));
    const names = [...new Set(ids.map((id) => GENRE_BY_ID[id]).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const items = names.map((name) => {
      const id = nameGuid(name);
      return {
        ServerId: doorServerId(),
        Id: id,
        Name: name,
        Type: 'Genre',
        MediaType: 'Unknown',
        IsFolder: true,
        ImageTags: {},
        BackdropImageTags: [],
        UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, Key: id, ItemId: id },
      };
    });
    return send(ctx.res, 200, pageOf(items, ctx), cors);
  }
  if (kind === 'persons') {
    const q = ctx.url && ctx.url.searchParams;
    const term = qGet(q, 'searchTerm', 'SearchTerm').trim();
    if (term.length < 2) return send(ctx.res, 200, emptyPage(), cors);
    const data = await tmdbGet(`/search/person?query=${encodeURIComponent(term)}&include_adult=false`);
    const rows = (data && Array.isArray(data.results)) ? data.results : [];
    const items = rows.filter((r) => r && r.id && r.name).map((r) => {
      if (r.profile_path) rememberTmdbArt(`p${r.id}`, { poster: r.profile_path });
      return baseItem({ id: `p${r.id}`, name: r.name, type: 'Person', poster: r.profile_path ? 'tmdb' : '', aspect: 0.6666667 });
    });
    return send(ctx.res, 200, pageOf(items, ctx), cors);
  }
  if (kind === 'namedGenre' || kind === 'namedStudio' || kind === 'namedPerson') {
    let label = '';
    try { label = decodeURIComponent(String((ctx.m && ctx.m[1]) || '')).trim(); } catch { label = String((ctx.m && ctx.m[1]) || '').trim(); }
    if (!label) return send(ctx.res, 404, { error: 'not found' }, cors);
    if (kind === 'namedPerson') {
      const data = await tmdbGet(`/search/person?query=${encodeURIComponent(label)}&include_adult=false`);
      const hit = data && Array.isArray(data.results) && data.results.find((r) => r && r.id);
      if (!hit) return send(ctx.res, 404, { error: 'not found' }, cors);
      const full = await itemById(`p${hit.id}`, ctx);
      return full ? send(ctx.res, 200, full, cors) : send(ctx.res, 404, { error: 'not found' }, cors);
    }
    const isStudio = kind === 'namedStudio';
    const id = nameGuid(isStudio ? `studio:${label}` : label);
    return send(ctx.res, 200, {
      ServerId: doorServerId(),
      Id: id,
      Name: label,
      Type: isStudio ? 'Studio' : 'Genre',
      MediaType: 'Unknown',
      IsFolder: true,
      ImageTags: {},
      BackdropImageTags: [],
      UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, Key: id, ItemId: id },
    }, cors);
  }
  // Roku asks for trailers, extra parts, and the image list right before play.
  // A 404 there leaves it reading a missing list, and the app closes.
  if (kind === 'emptyList') return send(ctx.res, 200, [], cors);
  if (kind === 'emptyItemPage') return send(ctx.res, 200, emptyPage(), cors);
  if (kind === 'encodingConfig') {
    return send(ctx.res, 200, {
      EnableHardwareEncoding: false,
      HardwareAccelerationType: 'none',
      EnableTonemapping: false,
      AllowHevcEncoding: false,
      AllowAv1Encoding: false,
      EnableSubtitleExtraction: true,
    }, cors);
  }
  if (kind === 'resume') {
    const q = ctx.url && ctx.url.searchParams;
    const userId = (ctx.m && ctx.m[1]) || qGet(q, 'userId', 'UserId');
    if (userId && !owns(ctx, userId)) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    const media = listParam(q, ['MediaTypes', 'mediaTypes']).map((part) => part.toLowerCase());
    const incTypes = listParam(q, ['IncludeItemTypes', 'includeItemTypes']).map((part) => part.toLowerCase());
    const excTypes = listParam(q, ['ExcludeItemTypes', 'excludeItemTypes']).map((part) => part.toLowerCase());
    const allWanted = [...media, ...incTypes];
    const wantsVideo = allWanted.some((part) => part === 'video' || part === 'movie' || part === 'episode' || part === 'series');
    const wantsAudio = allWanted.some((part) => part === 'audio' || part === 'audiobook' || part === 'book' || part === 'music');
    // Continue Listening asks for music. These rows are movies and episodes.
    if (wantsAudio && !wantsVideo) {
      const { start } = windowOf(ctx);
      return send(ctx.res, 200, { Items: [], TotalRecordCount: 0, StartIndex: start }, cors);
    }
    const parentRaw = internalItemId(qGet(q, 'ParentId', 'parentId'));
    const parentParsed = parseItemId(parentRaw);
    const rows = typeof deps.jellyfinWatchResume === 'function' ? deps.jellyfinWatchResume(ctx) : [];
    const { start, limit } = windowOf(ctx);
    const ranked = [];
    const busyShows = new Set();
    const matchesParentAndType = (item) => {
      if (!item) return false;
      const typeLc = String(item.Type || '').toLowerCase();
      if (incTypes.length && !incTypes.includes(typeLc)) return false;
      if (excTypes.length && excTypes.includes(typeLc)) return false;
      if (!parentRaw) return true;
      const short = internalItemId(item.Id);
      if (parentRaw === 'viewmovies') return item.Type === 'Movie' && /^m\d+$/.test(short);
      if (parentRaw === 'viewshows') return (item.Type === 'Episode' || item.Type === 'Series') && /^[et]\d+/.test(short);
      if (parentParsed && parentParsed.type === 'locallib') return short.startsWith(`l${parentParsed.libId}i`);
      return true;
    };
    for (const row of rows) {
      const item = itemFromWatchRow(ctx, row);
      if (!matchesParentAndType(item)) continue;
      ranked.push({ at: row.updatedAt || 0, item });
      const show = /^tmdb:tv:(\d+)/i.exec(String(row.key || ''));
      if (show) busyShows.add(show[1]);
    }
    // The website puts the next episode on the same Continue Watching row.
    if (typeof deps.jellyfinNextCatalog === 'function') {
      const catalog = await deps.jellyfinNextCatalog(ctx);
      for (const row of catalog || []) {
        if (!row || !row.tmdbId || busyShows.has(String(row.tmdbId))) continue;
        busyShows.add(String(row.tmdbId));
        const item = paintWatch(ctx, baseItem({
          id: `e${row.tmdbId}s${row.season}e${row.episode}`,
          name: row.episodeName || `Episode ${row.episode}`,
          overview: row.overview || '',
          type: 'Episode',
          poster: row.tmdbId ? 'tmdb' : '',
          thumb: row.tmdbId ? 'tmdb' : '',
          backdrop: row.tmdbId ? 'tmdb' : '',
          runtime: row.runtime || 0,
          aspect: 1.7777778,
          extra: {
            MediaType: 'Video',
            LocationType: 'Remote',
            SeriesId: `t${row.tmdbId}`,
            SeriesName: row.title || '',
            SeasonId: `n${row.tmdbId}s${row.season}`,
            SeasonName: `Season ${row.season}`,
            ParentIndexNumber: row.season,
            IndexNumber: row.episode,
          },
        }));
        if (matchesParentAndType(item)) ranked.push({ at: row.updatedAt || 0, item });
      }
    }
    for (const row of diskPlayNext(ctx)) {
      if (ranked.some((have) => have.item && have.item.Id === row.item.Id)) continue;
      const item = paintWatch(ctx, row.item);
      if (matchesParentAndType(item)) ranked.push({ at: row.at || 0, item });
    }
    ranked.sort((a, b) => b.at - a.at);
    const shown = await ageAllowedItems(ctx, ranked.map((row) => row.item));
    const items = shown.slice(start, start + limit);
    return send(ctx.res, 200, { Items: items, TotalRecordCount: shown.length, StartIndex: start }, cors);
  }
  if (kind === 'progress' || kind === 'stopped') {
    let body = {};
    try { body = await readJson(ctx.req); } catch { body = {}; }
    const nowPlaying = body && (body.NowPlayingItem || body.nowPlayingItem);
    const itemId = String(queryField(ctx, body, 'ItemId') || (nowPlaying && nowPlaying.Id) || '');
    const mediaSourceId = String(queryField(ctx, body, 'MediaSourceId') || '');
    const playSessId = String(queryField(ctx, body, 'PlaySessionId') || '');
    const failed = body && (body.Failed === true || body.failed === true);
    const key = watchKeyFromId(itemId);
    const ticksRaw = queryField(ctx, body, 'PositionTicks') || (body && body.PlaybackPositionTicks) || 0;
    const ticksVal = Number(ticksRaw) || 0;
    const uid = ctx.user && ctx.user.id;
    const position = progressSeconds(uid, itemId, ticksVal / 10000000);
    if (!failed && key && position > 0 && typeof deps.jellyfinWatchSave === 'function') {
      const prev = (typeof deps.jellyfinWatchGet === 'function' && deps.jellyfinWatchGet(ctx, key)) || {};
      let duration = Number(prev.duration) || 0;
      const meta = { ...(prev.meta || {}) };
      if (!duration) {
        const resMount = reusableMount(uid, itemId, mediaSourceId);
        const probed = resMount && mountProbes.get(resMount.id);
        if (probed && Number(probed.duration) > 0) duration = Math.round(Number(probed.duration));
      }
      if (!duration || !meta.title) {
        const item = await itemById(itemId, ctx);
        if (item) {
          if (!duration && item.RunTimeTicks) duration = Math.round(item.RunTimeTicks / 10000000);
          if (item.SeriesName) {
            meta.title = item.SeriesName;
            if (item.Type === 'Episode' && item.Name && !meta.episodeTitle) meta.episodeTitle = item.Name;
          } else if (!meta.title) meta.title = item.Name || '';
          if (!meta.year && item.ProductionYear) meta.year = item.ProductionYear;
          const parsed = parseItemId(itemId);
          if (parsed && parsed.type === 'movie') { meta.type = 'movie'; meta.tmdbId = parsed.tmdbId; }
          if (parsed && parsed.type === 'episode') { meta.type = 'episode'; meta.tmdbId = parsed.tmdbId; }
        }
      }
      let saveErr = null;
      try {
        deps.jellyfinWatchSave(ctx, key, { position, duration, meta });
      } catch (err) {
        saveErr = err;
      }
      if (saveErr && kind !== 'stopped') {
        return send(ctx.res, (saveErr && saveErr.status) || 503, { error: (saveErr && saveErr.message) || 'watch history temporarily unavailable' }, cors);
      }
      if (saveErr) ctx._jellyfinSaveErr = saveErr;
    }
    if (kind === 'stopped') {
      const deviceId = String(queryField(ctx, body, 'DeviceId') || authQuoted(ctx, 'DeviceId') || '').trim();
      const { targets, matchedExplicit } = resolveJellyfinStopTargets(uid, {
        playSessionId: playSessId,
        deviceId,
        mediaSourceId,
        itemId,
      });
      if ((!playSessId || matchedExplicit) && !hasActivePlaySessionForItem(uid, itemId)) {
        clearResumeOrigin(uid, itemId);
        clearDirectGrantsForUser(uid, itemId);
      }
      if (typeof deps.jellyfinStopPlayback === 'function') {
        for (const t of targets) deps.jellyfinStopPlayback(ctx, t.stopId, t.stopOpts);
      }
      if (ctx._jellyfinSaveErr) {
        const err = ctx._jellyfinSaveErr;
        return send(ctx.res, (err && err.status) || 503, { error: (err && err.message) || 'watch history temporarily unavailable' }, cors);
      }
    }
    ctx.res.writeHead(204, { ...cors, 'x-content-type-options': 'nosniff' });
    return ctx.res.end();
  }
  if (kind === 'stopEncodings') {
    drainReq(ctx.req);
    const uid = ctx.user && ctx.user.id;
    const mediaSourceId = String(queryField(ctx, null, 'MediaSourceId') || '').trim();
    const playSessionId = String(queryField(ctx, null, 'PlaySessionId') || '').trim();
    const deviceId = String(queryField(ctx, null, 'DeviceId') || authQuoted(ctx, 'DeviceId') || '').trim();
    const hasSelector = !!(mediaSourceId || playSessionId || deviceId);
    const { targets } = resolveJellyfinStopTargets(uid, {
      playSessionId,
      deviceId,
      mediaSourceId,
    });
    if (typeof deps.jellyfinStopPlayback === 'function') {
      if (targets.length) {
        for (const t of targets) deps.jellyfinStopPlayback(ctx, t.stopId, t.stopOpts);
      } else if (!hasSelector) {
        deps.jellyfinStopPlayback(ctx, '');
      }
    }
    ctx.res.writeHead(204, { ...cors, 'x-content-type-options': 'nosniff' });
    return ctx.res.end();
  }
  if (kind === 'logout' || kind === 'capabilities' || kind === 'ack') {
    drainReq(ctx.req);
    if (kind === 'logout' && ctx.user && ctx.user.id) clearDirectGrantsForUser(ctx.user.id);
    ctx.res.writeHead(204, { ...cors, 'x-content-type-options': 'nosniff' });
    return ctx.res.end();
  }
  if (kind === 'publicUsers') return send(ctx.res, 200, [], cors);
  if (kind === 'views') {
    if (!owns(ctx, ctx.m[1])) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    const libs = typeof deps.localLibraries === 'function' ? deps.localLibraries(ctx) : [];
    const items = [libraryFolder('viewmovies'), libraryFolder('viewshows'), ...libs.map(localFolder)];
    if (typeof deps.jellyfinLiveTvEnabled === 'function' && deps.jellyfinLiveTvEnabled(ctx.user)) {
      items.push(libraryFolder('viewlivetv'));
    }
    return send(ctx.res, 200, {
      Items: items,
      TotalRecordCount: items.length,
      StartIndex: 0,
    }, cors);
  }
  if (AGE_GATED.has(kind) && ageLimited(ctx)) {
    const gated = parseItemId(kind === 'subtitle' ? ctx.m[1] : (ctx.m[2] || ctx.m[1]));
    if (!(await ageAllowsRef(ctx, gated))) {
      drainReq(ctx.req);
      return kind === 'playback'
        ? send(ctx.res, 403, { error: 'restricted' }, cors)
        : send(ctx.res, 404, { error: 'not found' }, cors);
    }
  }
  if (kind === 'item') {
    const userId = ctx.m[2] ? ctx.m[1] : '';
    const itemId = ctx.m[2] || ctx.m[1];
    if (userId && !owns(ctx, userId)) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    if (isLiveChannelUuid(itemId)) {
      const ch = await findLiveChannel(ctx, itemId);
      if (!ch) return send(ctx.res, 404, { error: 'not found' }, cors);
      const now = Date.now();
      const map = typeof deps.jellyfinLivePrograms === 'function'
        ? deps.jellyfinLivePrograms(ctx, [ch], { from: now - 3600000, to: now + 3600000 })
        : new Map();
      const cur = ((map && map.get(ch.id)) || []).find((p) => p.start <= now && p.stop > now) || null;
      return send(ctx.res, 200, tvChannelItem(ch, cur), cors);
    }
    if (isLiveProgramUuid(itemId)) {
      const found = await findLiveProgram(ctx, itemId);
      if (!found) return send(ctx.res, 404, { error: 'not found' }, cors);
      return send(ctx.res, 200, found.program, cors);
    }
    const item = await itemById(itemId, ctx);
    if (!item) return send(ctx.res, 404, { error: 'not found' }, cors);
    const parsedItem = parseItemId(itemId);
    await attachLocalMedia(ctx, item, parsedItem);
    attachCatalogVersions(ctx, item, parsedItem);
    warmJellyfinPlay(ctx, itemId, parsedItem);
    return send(ctx.res, 200, paintWatch(ctx, item), cors);
  }
  if (kind === 'search') {
    const q = ctx.url && ctx.url.searchParams;
    const term = String(qGet(q, 'searchTerm', 'SearchTerm') || '').trim();
    const limit = Math.min(50, Math.max(1, queryInt(q, ['Limit', 'limit'], 24)));
    if (term.length < 2) return send(ctx.res, 200, { SearchHints: [], TotalRecordCount: 0 }, cors);
    const view = queryView(ctx);
    view.search = term;
    const reqTypes = listParam(q, ['IncludeItemTypes', 'includeItemTypes']).map((s) => s.toLowerCase());
    const effectiveTypes = reqTypes.length ? reqTypes.join(',') : 'movie,series';
    const found = await searchShelf(ctx, effectiveTypes, 0, limit, view);
    const hints = (found.items || []).map((item) => ({
      ItemId: item.Id,
      Id: item.Id,
      Name: item.Name,
      Type: item.Type,
      MediaType: item.MediaType || (item.Type === 'Person' ? 'Unknown' : 'Video'),
      ProductionYear: item.ProductionYear || null,
      PrimaryImageTag: item.ImageTags && item.ImageTags.Primary || null,
      PrimaryImageAspectRatio: item.PrimaryImageAspectRatio || 0.6666667,
      RunTimeTicks: item.RunTimeTicks || null,
      IsFolder: item.IsFolder === true || item.Type === 'Series',
    }));
    return send(ctx.res, 200, { SearchHints: hints, TotalRecordCount: found.total || hints.length }, cors);
  }
  if (kind === 'shelf' || kind === 'latest') {
    if (ctx.m && ctx.m[1] && !owns(ctx, ctx.m[1])) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    const q = ctx.url && ctx.url.searchParams;
    const parentRaw = internalItemId(qGet(q, 'ParentId', 'parentId'));
    const incTypes = listParam(q, ['IncludeItemTypes', 'includeItemTypes']).map((s) => s.toLowerCase());
    if (parentRaw === 'viewlivetv' || incTypes.includes('tvchannel')) {
      const all = typeof deps.jellyfinLiveChannels === 'function' ? await deps.jellyfinLiveChannels(ctx) : [];
      const wantFav = /^true$/i.test(qGet(q, 'IsFavorite', 'isFavorite'));
      const list = wantFav ? all.filter((c) => c.fav) : all;
      const start = Math.max(0, queryInt(q, ['StartIndex', 'startIndex'], 0));
      const limit = Math.min(500, Math.max(0, queryInt(q, ['Limit', 'limit'], kind === 'latest' ? 16 : 100)));
      const slice = limit > 0 ? list.slice(start, start + limit) : list.slice(start);
      const now = Date.now();
      const progMap = typeof deps.jellyfinLivePrograms === 'function'
        ? deps.jellyfinLivePrograms(ctx, slice, { from: now - 3600000, to: now + 3600000 })
        : new Map();
      const chItems = slice.map((ch) => {
        const cur = ((progMap && progMap.get(ch.id)) || []).find((p) => p.start <= now && p.stop > now) || null;
        return tvChannelItem(ch, cur);
      });
      if (kind === 'latest') return send(ctx.res, 200, chItems, cors);
      return send(ctx.res, 200, { Items: chItems, TotalRecordCount: list.length, StartIndex: start }, cors);
    }
    const items = await itemsFor(ctx, { latest: kind === 'latest' });
    if (kind === 'latest') {
      const list = items && (items.paged || items.full) ? items.items : items;
      const limit = Math.min(100, Math.max(1, queryInt(q, ['Limit', 'limit'], 16)));
      return send(ctx.res, 200, (list || []).slice(0, limit).map((item) => paintWatch(ctx, item)), cors);
    }
    if (items && items.full) return send(ctx.res, 200, paintPage(ctx, fullPageOf(items.items, ctx)), cors);
    return send(ctx.res, 200, paintPage(ctx, pageOf(items, ctx)), cors);
  }
  if (kind === 'seasons') {
    const q = ctx.url && ctx.url.searchParams;
    const userId = qGet(q, 'userId', 'UserId');
    if (userId && !owns(ctx, userId)) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    const parsed = parseItemId(ctx.m[1]);
    if (parsed && parsed.type === 'local') {
      const eps = localRows(ctx, parsed.libId, parsed.idx);
      const seasonOf = (row) => {
        const s = row.s != null ? Number(row.s) : (row.season != null ? Number(row.season) : 1);
        return Number.isFinite(s) && s >= 0 ? Math.trunc(s) : 1;
      };
      const nums = [...new Set(eps.map(seasonOf))].sort((a, b) => a - b);
      const items = nums.map((n) => baseItem({
        id: `${localId(parsed.libId, parsed.idx)}s${n}`,
        name: n === 0 ? 'Specials' : `Season ${n}`,
        type: 'Season',
        poster: 'local',
        aspect: 0.6666667,
        childCount: eps.filter((row) => seasonOf(row) === n).length,
        extra: { IsFolder: true, SeriesId: localId(parsed.libId, parsed.idx), IndexNumber: n },
      }));
      return send(ctx.res, 200, paintPage(ctx, pageOf(items, ctx)), cors);
    }
    if (!parsed || parsed.type !== 'series') return send(ctx.res, 404, { error: 'not found' }, cors);
    return send(ctx.res, 200, paintPage(ctx, pageOf(await seasonsFor(parsed.tmdbId), ctx)), cors);
  }
  if (kind === 'episodes') {
    const q = ctx.url && ctx.url.searchParams;
    const userId = qGet(q, 'userId', 'UserId');
    if (userId && !owns(ctx, userId)) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    const parsed = parseItemId(ctx.m[1]);
    const seasonId = qGet(q, 'seasonId', 'SeasonId');
    const seasonNumRaw = qGet(q, 'season', 'Season');
    const seasonNum = seasonNumRaw !== '' && /^\d+$/.test(seasonNumRaw) ? parseInt(seasonNumRaw, 10) : null;
    const startItemIdRaw = String(qGet(q, 'startItemId', 'StartItemId') || '').trim();
    const adjacentToRaw = String(qGet(q, 'adjacentTo', 'AdjacentTo') || '').trim();
    const sliceEpisodes = (list) => {
      if (!Array.isArray(list) || !list.length) return [];
      const matchIdx = (raw) => {
        const want = internalItemId(raw).toLowerCase();
        const wantPub = canonicalUuid(raw);
        return list.findIndex((it) => it && it.Id
          && (internalItemId(it.Id).toLowerCase() === want || String(it.Id).toLowerCase() === wantPub));
      };
      if (adjacentToRaw) {
        const idx = matchIdx(adjacentToRaw);
        if (idx >= 0) return list.slice(Math.max(0, idx - 1), idx + 2);
      }
      if (startItemIdRaw) {
        const idx = matchIdx(startItemIdRaw);
        if (idx >= 0) return list.slice(idx);
      }
      return list;
    };
    if (parsed && parsed.type === 'local') {
      const season = parseItemId(seasonId || '');
      const wantSeason = season && season.type === 'localseason' ? season.season : seasonNum;
      let eps = localRows(ctx, parsed.libId, parsed.idx);
      if (wantSeason != null) {
        eps = eps.filter((row) => {
          const s = row.s != null ? Number(row.s) : (row.season != null ? Number(row.season) : 1);
          return (Number.isFinite(s) && s >= 0 ? Math.trunc(s) : 1) === wantSeason;
        });
      }
      const mapped = sliceEpisodes(eps.map((row) => localJellyItem(row, parsed.libId)).filter(Boolean));
      // Same as the usenet branch: apps ask without a Limit and expect every episode.
      return send(ctx.res, 200, paintPage(ctx, fullPageOf(mapped, ctx)), cors);
    }
    const season = parseItemId(seasonId || '');
    const n = season && season.type === 'season' ? season.season : (seasonNum != null ? seasonNum : (parsed && parsed.season));
    if (!parsed || parsed.type !== 'series') return send(ctx.res, 404, { error: 'not found' }, cors);
    if (n == null || n === 0) {
      if (n === 0) {
        return send(ctx.res, 200, paintPage(ctx, fullPageOf(sliceEpisodes(await episodesFor(parsed.tmdbId, 0)), ctx)), cors);
      }
      const show = await tmdbGet(`/tv/${parsed.tmdbId}`);
      let nums = ((show && show.seasons) || []).map((row) => Number(row.season_number)).filter((row) => row > 0);
      const startParsed = startItemIdRaw ? parseItemId(startItemIdRaw) : null;
      if (startParsed && startParsed.type === 'episode' && startParsed.tmdbId === parsed.tmdbId && !adjacentToRaw) {
        nums = nums.filter((s) => s >= startParsed.season);
      }
      const groups = await mapLimit(nums, 6, (row) => episodesFor(parsed.tmdbId, row, show));
      return send(ctx.res, 200, paintPage(ctx, fullPageOf(sliceEpisodes(groups.flat()), ctx)), cors);
    }
    return send(ctx.res, 200, paintPage(ctx, fullPageOf(sliceEpisodes(await episodesFor(parsed.tmdbId, n)), ctx)), cors);
  }
  if (kind === 'similar') {
    if (ctx.m[2] && !owns(ctx, ctx.m[1])) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    const parsed = parseItemId(ctx.m[2] || ctx.m[1]);
    if (!parsed || (parsed.type !== 'movie' && parsed.type !== 'series')) {
      return send(ctx.res, 200, pageOf([], ctx), cors);
    }
    const path = parsed.type === 'movie'
      ? `/movie/${parsed.tmdbId}/recommendations`
      : `/tv/${parsed.tmdbId}/recommendations`;
    const data = await tmdbGet(path);
    const rows = data && Array.isArray(data.results) ? data.results : [];
    const items = await ageAllowedItems(ctx, rows.filter((row) => row && row.id)
      .map((row) => (parsed.type === 'movie' ? movieItem(row) : seriesItem(row))));
    return send(ctx.res, 200, paintPage(ctx, pageOf(items, ctx)), cors);
  }
  if (kind === 'theme') {
    if (ctx.m[2] && !owns(ctx, ctx.m[1])) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    return send(ctx.res, 200, {
      OwnerId: publicItemId(ctx.m[2] || ctx.m[1]),
      ThemeVideosResult: emptyPage(),
      ThemeSongsResult: emptyPage(),
      SoundtrackSongsResult: emptyPage(),
    }, cors);
  }
  if (kind === 'image') {
    const imageKind = String(ctx.m[2] || 'primary').toLowerCase();
    // We only have Primary, Backdrop, and Thumb art. Return 404 for Logo/Banner/Art/Disc/etc.
    // instead of pasting a vertical movie poster into the transparent title-logo slot.
    if (imageKind !== 'primary' && imageKind !== 'backdrop' && imageKind !== 'thumb') {
      return send(ctx.res, 404, { error: 'not found' }, cors);
    }
    const parsed = parseItemId(ctx.m[1]);
    const wide = imageKind === 'backdrop';
    let file = '';
    const pipeFile = async (imgFile) => {
      let stat;
      try { stat = await fs.promises.stat(imgFile); } catch { return false; }
      const etag = `W/"${stat.size}-${Math.round(stat.mtimeMs || 0)}"`;
      if (ctx.req && ctx.req.headers && ctx.req.headers['if-none-match'] === etag) {
        ctx.res.writeHead(304, { ...cors, etag, 'cache-control': 'private, max-age=86400' });
        ctx.res.end();
        return true;
      }
      const type = imageMime(imgFile, Math.floor(stat.mtimeMs || 0));
      ctx.res.writeHead(200, {
        ...cors, etag, 'content-type': type, 'content-length': stat.size,
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox; default-src 'none'",
      });
      if (ctx.req.method === 'HEAD') { ctx.res.end(); return true; }
      const rs = fs.createReadStream(imgFile);
      rs.on('error', () => { try { ctx.res.destroy(); } catch {} });
      if (typeof ctx.res.once === 'function') ctx.res.once('close', () => { if (!rs.destroyed) rs.destroy(); });
      rs.pipe(ctx.res);
      return true;
    };
    const short = internalItemId(ctx.m[1]);
    if (short === 'viewmovies' || short === 'viewshows' || short === 'viewlivetv') {
      const cover = shelfCoverFile(short === 'viewshows' ? 'shows' : (short === 'viewlivetv' ? 'library' : 'movies'));
      if (cover && await pipeFile(cover)) return;
    } else if ((isLiveChannelUuid(ctx.m[1]) || isLiveProgramUuid(ctx.m[1])) && typeof deps.jellyfinLiveLogo === 'function') {
      let chUuid = canonicalUuid(ctx.m[1]);
      if (isLiveProgramUuid(chUuid)) {
        const prog = recentLivePrograms.get(chUuid);
        chUuid = prog && prog.ChannelId ? canonicalUuid(prog.ChannelId) : '';
      }
      const logo = chUuid ? await deps.jellyfinLiveLogo(chUuid, liveChannelItemId) : null;
      if (!logo || !logo.buf) return send(ctx.res, 404, { error: 'not found' }, cors);
      ctx.res.writeHead(200, {
        ...cors,
        'content-type': logo.type || 'image/png',
        'content-length': String(logo.buf.length),
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox; default-src 'none'",
      });
      return ctx.req.method === 'HEAD' ? ctx.res.end() : ctx.res.end(logo.buf);
    } else if (parsed && parsed.type === 'locallib') {
      const libs = typeof deps.localLibraries === 'function' ? deps.localLibraries(ctx) : [];
      const lib = libs.find((row) => row.id === parsed.libId);
      const cover = shelfCoverFile(shelfCoverForKind(lib && lib.kind));
      if (cover && await pipeFile(cover)) return;
      if (typeof deps.localPage === 'function' && typeof deps.localImage === 'function') {
        const page = deps.localPage(ctx, parsed.libId, 0, 24, null, { sort: 'title.asc' });
        for (const row of (page && page.items) || []) {
          const img = deps.localImage(ctx, parsed.libId, row.idx, wide);
          if (img && img.tmdb) { file = img.tmdb; break; }
          if (img && img.file && await pipeFile(img.file)) return;
        }
      }
    } else if (parsed && parsed.type === 'movie') {
      const cached = tmdbArtCache.get(`m${parsed.tmdbId}`);
      file = cached && (wide ? cached.backdrop : cached.poster);
      if (!file) {
        const d = await tmdbGet(`/movie/${parsed.tmdbId}`);
        if (d) rememberTmdbArt(`m${parsed.tmdbId}`, { poster: d.poster_path, backdrop: d.backdrop_path });
        file = d && (wide ? d.backdrop_path : d.poster_path);
      }
    } else if (parsed && parsed.type === 'series') {
      const cached = tmdbArtCache.get(`t${parsed.tmdbId}`);
      file = cached && (wide ? cached.backdrop : cached.poster);
      if (!file) {
        const d = await tmdbGet(`/tv/${parsed.tmdbId}`);
        if (d) rememberTmdbArt(`t${parsed.tmdbId}`, { poster: d.poster_path, backdrop: d.backdrop_path });
        file = d && (wide ? d.backdrop_path : d.poster_path);
      }
    } else if (parsed && parsed.type === 'season') {
      const cached = tmdbArtCache.get(`n${parsed.tmdbId}s${parsed.season}`);
      file = cached && (wide ? cached.backdrop : cached.poster);
      if (!file) {
        if (wide) {
          const cachedShow = tmdbArtCache.get(`t${parsed.tmdbId}`);
          file = cachedShow && cachedShow.backdrop;
          if (!file) {
            const show = await tmdbGet(`/tv/${parsed.tmdbId}`);
            if (show) rememberTmdbArt(`t${parsed.tmdbId}`, { poster: show.poster_path, backdrop: show.backdrop_path });
            file = show && show.backdrop_path;
          }
        } else {
          const d = await tmdbGet(`/tv/${parsed.tmdbId}/season/${parsed.season}`);
          file = d && d.poster_path;
          if (!file) {
            const cachedShow = tmdbArtCache.get(`t${parsed.tmdbId}`);
            file = cachedShow && cachedShow.poster;
            if (!file) {
              const show = await tmdbGet(`/tv/${parsed.tmdbId}`);
              if (show) rememberTmdbArt(`t${parsed.tmdbId}`, { poster: show.poster_path, backdrop: show.backdrop_path });
              file = show && show.poster_path;
            }
          }
        }
        if (file) rememberTmdbArt(`n${parsed.tmdbId}s${parsed.season}`, wide ? { backdrop: file } : { poster: file });
      }
    } else if (parsed && parsed.type === 'episode') {
      const cached = tmdbArtCache.get(`e${parsed.tmdbId}s${parsed.season}e${parsed.episode}`);
      file = cached && (wide ? cached.backdrop : cached.poster);
      if (!file) {
        const season = await tmdbGet(`/tv/${parsed.tmdbId}/season/${parsed.season}`);
        const ep = season && Array.isArray(season.episodes) && season.episodes.find((row) => row.episode_number === parsed.episode);
        file = (ep && ep.still_path) || '';
        if (!file) {
          const landscape = wide || imageKind === 'thumb';
          const cachedShow = tmdbArtCache.get(`t${parsed.tmdbId}`);
          file = (cachedShow && (landscape ? (cachedShow.backdrop || cachedShow.poster) : (cachedShow.poster || cachedShow.backdrop))) || '';
          if (!file) {
            const show = await tmdbGet(`/tv/${parsed.tmdbId}`);
            if (show) rememberTmdbArt(`t${parsed.tmdbId}`, { poster: show.poster_path, backdrop: show.backdrop_path });
            file = (show && (landscape ? (show.backdrop_path || show.poster_path) : (show.poster_path || show.backdrop_path)))
              || (season && season.poster_path)
              || '';
          }
        }
        if (file) rememberTmdbArt(`e${parsed.tmdbId}s${parsed.season}e${parsed.episode}`, wide ? { backdrop: file } : { poster: file });
      }
    } else if (parsed && parsed.type === 'person') {
      const cached = tmdbArtCache.get(`p${parsed.tmdbId}`);
      file = cached && cached.poster;
      if (!file) {
        const d = await tmdbGet(`/person/${parsed.tmdbId}`);
        if (d && d.profile_path) rememberTmdbArt(`p${parsed.tmdbId}`, { poster: d.profile_path });
        file = d && d.profile_path;
      }
    } else if (parsed && (parsed.type === 'local' || parsed.type === 'localseason') && typeof deps.localImage === 'function') {
      // Poster tags are loaded by the picture itself, which cannot send the login header.
      // An episode often has no still of its own. Use the show's picture so Continue
      // Watching and Next Up are not a blank TV icon.
      const img = parsed.type === 'local'
        ? episodePicture(ctx, parsed.libId, parsed.idx, wide || imageKind === 'thumb')
        : localPicture(ctx, parsed.libId, parsed.idx, wide);
      if (img && img.tmdb) file = img.tmdb;
      else if (img && img.file) {
        if (!(await pipeFile(img.file))) return send(ctx.res, 404, { error: 'not found' }, cors);
        return;
      }
    }
    return sendPoster(ctx, cors, file, wide || imageKind === 'thumb');
  }
  if ((kind === 'video' || kind === 'videoHls') && (isLiveChannelUuid(ctx.m[1]) || isLiveProgramUuid(ctx.m[1]))) {
    const ch = await findLiveChannelForItem(ctx, ctx.m[1]);
    if (!ch) return send(ctx.res, 404, { error: 'not found' }, cors);
    const urls = typeof deps.jellyfinLivePlayUrls === 'function' ? deps.jellyfinLivePlayUrls(ctx, ch) : null;
    if (!urls) return send(ctx.res, 503, { error: 'live stream unavailable' }, cors);
    const wantStatic = kind === 'video' && /^true$/i.test(String(queryField(ctx, null, 'static') || ''));
    const isNativeHls = /mpegurl/i.test(String(urls.nativeMime || ''));
    const rel = wantStatic || isNativeHls ? urls.nativeUrl : (urls.hasFfmpeg ? urls.hlsUrl : urls.nativeUrl);
    if (!rel) return send(ctx.res, 503, { error: 'live stream unavailable' }, cors);
    const location = /^https?:\/\//i.test(rel) ? rel : `${clientAddress(ctx)}${rel}`;
    ctx.res.writeHead(302, { ...cors, location, 'cache-control': 'no-store' });
    return ctx.res.end();
  }
  if (kind === 'video' && /^true$/i.test(String(queryField(ctx, null, 'static') || ''))) {
    // Direct play: the app wants the original bytes. Hand it our ranged file
    // address, which seeks and reads ahead like our own Android player.
    const uid = ctx.user && ctx.user.id;
    const sentId = ctx.directGrant ? (ctx.directGrantMountId || ctx.m[1]) : String(queryField(ctx, null, 'MediaSourceId') || ctx.m[1]);
    const reused = reusableMount(uid, ctx.m[1], sentId);
    let rel = reused && reused.stream.streamUrl;
    if (!rel) {
      if (ctx.directGrant) return send(ctx.res, 401, { error: 'authentication required' }, cors);
      const parsed = parseItemId(ctx.m[1]);
      let played = null;
      if (parsed && parsed.type === 'local' && typeof deps.jellyfinLocalPlay === 'function') {
        played = await deps.jellyfinLocalPlay(ctx, parsed.libId, parsed.idx);
      } else {
        const spec = await playSpec(parsed);
        if (!spec || typeof deps.jellyfinPlay !== 'function') return send(ctx.res, 404, { error: 'not found' }, cors);
        spec.resumeFrac = resumeFracFor(resumeStartSeconds(ctx, ctx.m[1], null, spec.runtime), spec.runtime);
        spec.allow4k = jellyfinAllows4kForRequest(ctx, null);
        played = await deps.jellyfinPlay(ctx, spec);
      }
      if (played && played.sent) return;
      if (!played || played.status !== 200) {
        return send(ctx.res, (played && played.status) || 502, (played && played.body) || { error: 'play failed' }, cors);
      }
      rel = played.body && played.body.streamUrl;
      if (rel) rememberMount(uid, ctx.m[1], played.body.id);
    }
    if (!rel) return send(ctx.res, 409, { error: 'not streamable' }, cors);
    debug.log('jellyfin', `original file opened${ctx.req.headers.range ? ` at ${String(ctx.req.headers.range).slice(0, 40)}` : ''} — ${jellyfinAppLabel(ctx)}`);
    const location = /^https?:\/\//i.test(rel) ? rel : `${clientAddress(ctx)}${rel}`;
    ctx.res.writeHead(302, { ...cors, location, 'cache-control': 'no-store' });
    return ctx.res.end();
  }
  if (kind === 'video' || kind === 'videoHls') {
    const q = ctx.url && ctx.url.searchParams;
    const uid = ctx.user && ctx.user.id;
    const mountId = qGet(q, 'mediaSourceId', 'MediaSourceId');
    const reused = reusableMount(uid, ctx.m[1], mountId || ctx.m[1]);
    const found = reused && reused.stream;
    const pickUrl = (src) => (kind === 'videoHls' ? (src && (src.hlsUrl || src.remuxUrl)) : (src && (src.remuxUrl || src.hlsUrl)));
    let rel = pickUrl(found);
    let startRuntime = 0;
    if (!rel) {
      const parsed = parseItemId(ctx.m[1]);
      let played = null;
      if (parsed && parsed.type === 'local' && typeof deps.jellyfinLocalPlay === 'function') {
        played = await deps.jellyfinLocalPlay(ctx, parsed.libId, parsed.idx);
      } else {
        const spec = await playSpec(parsed);
        if (!spec || typeof deps.jellyfinPlay !== 'function') return send(ctx.res, 404, { error: 'not found' }, cors);
        startRuntime = spec.runtime;
        spec.resumeFrac = resumeFracFor(resumeStartSeconds(ctx, ctx.m[1], null, spec.runtime), spec.runtime);
        played = await deps.jellyfinPlay(ctx, spec);
      }
      if (played && played.sent) return;
      if (!played || played.status !== 200) {
        return send(ctx.res, (played && played.status) || 502, (played && played.body) || { error: 'play failed' }, cors);
      }
      rel = pickUrl(played.body);
      if (played.body && played.body.id) rememberMount(uid, ctx.m[1], played.body.id);
    }
    if (!rel) return send(ctx.res, 503, { error: 'ffmpeg not available on this server' }, cors);
    const start = resumeStartSeconds(ctx, ctx.m[1], null, startRuntime);
    const url = servedPlayUrl(ctx, { hlsUrl: rel }, start, 0, ctx.m[1], startRuntime ? Math.round(Number(startRuntime) * 60) : 0, { ts: wantsTsHls(ctx, null) });
    if (!url) return send(ctx.res, 503, { error: 'ffmpeg not available on this server' }, cors);
    ctx.res.writeHead(302, { ...cors, location: url, 'cache-control': 'no-store' });
    return ctx.res.end();
  }
  if (kind === 'subtitle') {
    const parsed = parseItemId(ctx.m[1]);
    const index = parseInt(ctx.m[3], 10);
    const wantSrt = /^(srt|subrip)$/i.test(String(ctx.m[4] || ''));
    const uid = ctx.user && ctx.user.id;
    const resolvedSub = uid ? reusableMount(uid, ctx.m[1], ctx.m[2]) : null;
    const mountKey = (resolvedSub && resolvedSub.id) || ctx.m[2];
    let body = parsed && parsed.type === 'local' && typeof deps.localSubtitleBody === 'function'
      ? await deps.localSubtitleBody(ctx, parsed.libId, parsed.idx, index)
      : (typeof deps.jellyfinSubtitleBody === 'function' ? await deps.jellyfinSubtitleBody(ctx, mountKey, index) : null);
    if (body && typeof deps.subtitleOnPlayerClock === 'function') {
      body = mountKey !== ctx.m[2]
        ? await deps.subtitleOnPlayerClock(mountKey, body)
        : await deps.subtitleOnPlayerClock(ctx.m[2], body);
    }
    if (!body) return send(ctx.res, 404, { error: 'not found' }, cors);
    const out = wantSrt ? vttToSrt(body) : String(body || '');
    ctx.res.writeHead(200, {
      ...cors,
      'content-type': wantSrt ? 'application/x-subrip; charset=utf-8' : 'text/vtt; charset=utf-8',
      'content-length': String(Buffer.byteLength(out)),
      // Same address for a fresh start and a resume of the same mount, but the
      // clock shift differs. A cached copy would put the words seconds off.
      'cache-control': 'no-store',
    });
    return ctx.req.method === 'HEAD' ? ctx.res.end() : ctx.res.end(out);
  }
  if (kind === 'bitrate') {
    // The phone measures the line by downloading this blob. A missing page
    // is a 404, and that 404 closes the whole app.
    const q = ctx.url && ctx.url.searchParams;
    const asked = parseInt(qGet(q, 'size', 'Size') || '102400', 10);
    const size = Math.max(1024, Math.min(Number.isFinite(asked) ? asked : 102400, 1000000));
    ctx.res.writeHead(200, {
      ...cors,
      'content-type': 'application/octet-stream',
      'content-length': String(size),
      'cache-control': 'no-store',
    });
    return ctx.req.method === 'HEAD' ? ctx.res.end() : ctx.res.end(Buffer.alloc(size));
  }
  if (kind === 'playback') {
    // Press play only. Looking through Movies or Shows never reaches this.
    // A later seek sends the same mount id plus a start time, so we do not
    // open a second usenet download just to move the bar.
    const pbUserId = ctx.m[2] ? ctx.m[1] : '';
    const itemId = ctx.m[2] || ctx.m[1];
    if (pbUserId && !owns(ctx, pbUserId)) { drainReq(ctx.req); return send(ctx.res, 403, { error: 'not your shelf' }, cors); }
    let body = {};
    if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD') {
      try { body = (await readJson(ctx.req)) || {}; } catch (e) {
        return send(ctx.res, (e && e.status) || 400, { error: 'bad json' }, cors);
      }
    }
    const parsed = parseItemId(itemId);
    const sentId = String(queryField(ctx, body, 'MediaSourceId') || '');
    const playSessId = String(queryField(ctx, body, 'PlaySessionId') || '');
    const uid = ctx.user && ctx.user.id;
    if (isLiveChannelUuid(itemId) || isLiveProgramUuid(itemId)) {
      const ch = await findLiveChannelForItem(ctx, itemId);
      if (!ch) return send(ctx.res, 404, { error: 'not found' }, cors);
      const source = liveChannelMediaSource(ctx, ch, body);
      if (!source) return send(ctx.res, 503, { error: 'live stream unavailable' }, cors);
      const liveGrantAddr = typeof deps.directGrantAddress === 'function' ? deps.directGrantAddress(ctx) : '';
      if (source.SupportsDirectPlay && liveGrantAddr && uid) {
        issueDirectGrant(liveGrantAddr, uid, (ctx.user && ctx.user.sessionEpoch) || 0, itemId, source.Id);
      }
      return send(ctx.res, 200, { PlaySessionId: playSessId || source.Id, MediaSources: [source] }, cors);
    }
    const isPlaybackRaw = queryField(ctx, body, 'IsPlayback');
    const isProbeOnly = isPlaybackRaw === false || /^false$/i.test(String(isPlaybackRaw ?? ''));
    const versionQuality = requestedVersionQuality(sentId) || requestedVersionQuality(itemId);
    const reused = reusableMount(uid, itemId, sentId);
    // Detail-page track-picker probes pass IsPlayback=false; avoid mounting Usenet or evicting
    // an active session until Play is actually pressed.
    if (isProbeOnly && !reused) {
      let probe = null;
      let sidecars = [];
      let runtimeTicks = 0;
      let name = '';
      if (parsed && parsed.type === 'local') {
        const info = typeof deps.localMediaInfo === 'function' ? await deps.localMediaInfo(ctx, parsed.libId, parsed.idx) : null;
        probe = info && info.probe;
        if (info && info.seconds) runtimeTicks = Math.round(info.seconds * 10000000);
        sidecars = typeof deps.localSubtitles === 'function' ? deps.localSubtitles(ctx, parsed.libId, parsed.idx) : [];
        const row = typeof deps.localOne === 'function' ? deps.localOne(ctx, parsed.libId, parsed.idx) : null;
        name = (row && (row.title || row.name)) || '';
      } else {
        const s = await playSpec(parsed);
        if (!s) return send(ctx.res, 404, { error: 'not found' }, cors);
        if (s.runtime) runtimeTicks = ticks(s.runtime) || 0;
        name = s.q || '';
        if (!versionQuality && jellyfinAllows4kForRequest(ctx, body)) {
          const baseId = publicItemId(itemId);
          return send(ctx.res, 200, {
            PlaySessionId: playSessId || itemId,
            MediaSources: [
              placeholderSource(`${baseId}-1080p`, runtimeTicks, { name: '1080p', videoTitle: '1080p HD', width: 1920, height: 1080 }),
              placeholderSource(`${baseId}-4k`, runtimeTicks, { name: '4K', videoTitle: '4K UHD', width: 3840, height: 2160 }),
            ],
          }, cors);
        }
      }
      const streams = streamsWithSubtitles(probe, sidecars).streams;
      const defAudio = chosenAudioIndex(streams);
      const source = completeSource({
        Id: sentId || itemId,
        Protocol: desktopWebPlayer(ctx) ? 'Http' : 'File',
        Container: probe ? sourceContainer(probe, name) : 'mp4',
        Name: name,
        SupportsDirectPlay: false,
        SupportsDirectStream: false,
        SupportsTranscoding: true,
        IsRemote: desktopWebPlayer(ctx),
        ...(defAudio != null ? { DefaultAudioStreamIndex: defAudio } : {}),
        DefaultSubtitleStreamIndex: -1,
        MediaStreams: streams,
      });
      if (runtimeTicks) source.RunTimeTicks = runtimeTicks;
      return send(ctx.res, 200, { PlaySessionId: playSessId || itemId, MediaSources: [source] }, cors);
    }
    let spec = null;
    let playedBody = null;
    if (reused) {
      const { id, stream } = reused;
      playedBody = {
        id, remuxUrl: stream.remuxUrl, hlsUrl: stream.hlsUrl, streamUrl: stream.streamUrl,
        name: stream.name, size: stream.size, sessionId: playSessId || crypto.randomBytes(12).toString('hex'),
      };
      if (parsed && parsed.type === 'local' && typeof deps.localOne === 'function') {
        const row = deps.localOne(ctx, parsed.libId, parsed.idx);
        spec = { runtime: row && row.runtime };
      } else spec = await playSpec(parsed);
    } else if (parsed && parsed.type === 'local') {
      if (typeof deps.jellyfinLocalPlay !== 'function') return send(ctx.res, 404, { error: 'not found' }, cors);
      const played = await deps.jellyfinLocalPlay(ctx, parsed.libId, parsed.idx);
      if (!played || played.status !== 200) {
        return send(ctx.res, (played && played.status) || 502, (played && played.body) || { error: 'play failed' }, cors);
      }
      playedBody = played.body;
      spec = { q: playedBody.candidate && playedBody.candidate.name, runtime: playedBody.runtime };
    } else {
      spec = await playSpec(parsed);
      if (!spec) return send(ctx.res, 404, { error: 'not found' }, cors);
      if (typeof deps.jellyfinPlay !== 'function') return send(ctx.res, 404, { error: 'not found' }, cors);
      spec.resumeFrac = resumeFracFor(resumeStartSeconds(ctx, itemId, body, spec.runtime), spec.runtime);
      if (versionQuality === '1080p') {
        spec.allow4k = false;
      } else if (versionQuality === '4k') {
        spec.allow4k = jellyfinAllows4kForRequest(ctx, body);
        if (spec.allow4k) spec.preferResolutionRank = 4;
      } else {
        spec.allow4k = jellyfinAllows4kForRequest(ctx, body);
      }
      // No waiting on the details warm-up here: play joins a ready or
      // in-flight warm-up itself and races the rest, while the warm-up walks
      // one source at a time in the background lane.
      const played = await deps.jellyfinPlay(ctx, spec);
      if (played && played.sent) return;
      if (!played || played.status !== 200) {
        return send(ctx.res, (played && played.status) || 502, (played && played.body) || { error: 'play failed' }, cors);
      }
      playedBody = played.body;
    }
    rememberMount(uid, itemId, playedBody && playedBody.id, versionQuality);
    let probe = null;
    if (parsed && parsed.type === 'local' && typeof deps.localMediaInfo === 'function') {
      const info = await deps.localMediaInfo(ctx, parsed.libId, parsed.idx);
      if (info && info.seconds && spec && !spec.runtime) spec.runtime = info.seconds / 60;
      probe = info && info.probe;
    } else if (playedBody && playedBody.id) {
      if (typeof deps.jellyfinSubtitleWarm === 'function') deps.jellyfinSubtitleWarm(ctx, playedBody.id, spec);
      probe = await mountProbe(playedBody.id, uid);
    }
    if (probe && Number(probe.duration) > 0 && spec && !spec.runtime) {
      spec.runtime = Number(probe.duration) / 60;
    }
    const sidecars = parsed && parsed.type === 'local' && typeof deps.localSubtitles === 'function'
      ? deps.localSubtitles(ctx, parsed.libId, parsed.idx) : [];
    let streams = streamsWithSubtitles(probe, sidecars).streams;
    if (playedBody && playedBody.id && typeof deps.jellyfinSubtitleStreams === 'function') {
      const more = await deps.jellyfinSubtitleStreams(ctx, playedBody.id, streams.length, spec);
      if (more && more.length) streams = streams.concat(more.map(completeStream));
    }
    const resumeAt = resumeStartSeconds(ctx, itemId, body, spec && spec.runtime);
    const durationSeconds = spec && spec.runtime ? Math.round(Number(spec.runtime) * 60) : 0;
    const audioIndex = chosenAudioIndex(streams, queryField(ctx, body, 'AudioStreamIndex'));
    const audioRel = audioRelFromStreams(streams, audioIndex);
    const desktop = desktopWebPlayer(ctx);
    const check = desktop ? { ok: false, why: 'desktop web player' } : directPlayCheck(ctx, body, probe, {
      streamUrl: playedBody.streamUrl, name: playedBody.name, size: playedBody.size, audioRel,
    });
    const grantAddr = typeof deps.directGrantAddress === 'function' ? deps.directGrantAddress(ctx) : 'ok';
    const needsDirectGrant = /Android(?:%20|\s)*TV/i.test(jellyfinAppLabel(ctx));
    const direct = check.ok && (!needsDirectGrant || !!grantAddr);
    debug.log('jellyfin', `play ${direct ? 'original file' : 'encoded copy'} — ${!direct && check.ok ? 'no direct-grant address behind proxy' : check.why} — ${jellyfinAppLabel(ctx)}`);
    if (typeof deps.jellyfinMarkDirect === 'function') deps.jellyfinMarkDirect(playedBody.id, direct);
    // Never reuse a previously stopped PlaySessionId (or one active on another mount): mint a fresh
    // session id so the returning viewer is cleanly registered as an active consumer while delayed
    // segments/stops from the old stopped play remain tombstoned (8th Audit #5).
    const reusedStopped = !!(playSessId && (
      stoppedPlaySessions.has(playSessionMapKey(uid, playSessId))
      || (typeof deps.jellyfinIsPlaySessionStopped === 'function' && deps.jellyfinIsPlaySessionStopped(playedBody.id, uid, playSessId))
      || (playSessionMounts.has(playSessionMapKey(uid, playSessId)) && playSessionMounts.get(playSessionMapKey(uid, playSessId)).mountId !== String(playedBody.id))
    ));
    const playSessionIdOut = (playSessId && !reusedStopped) ? playSessId : crypto.randomBytes(12).toString('hex');
    const tsHls = wantsTsHls(ctx, body);
    const tsTranscode = tsHls && !direct && tsNeedsVideoTranscode(body, probe);
    const url = playUrlForClient(ctx, playedBody, resumeAt, audioRel, itemId, durationSeconds, { body, ts: tsHls, transcode: tsTranscode, playSessionId: playSessionIdOut });
    if (!url && !direct) return send(ctx.res, 503, { error: 'ffmpeg not available on this server' }, cors);
    streams = stampSubtitleUrls(streams, itemId, playedBody.id, uid, prefersSrtSubtitles(body) ? 'srt' : 'vtt');
    const runtimeTicks = spec ? ticks(spec.runtime) : null;
    const hls = url.includes('/api/hls/');
    // The original file runs on the movie's own clock; TS HLS and piped HTTP remux always emit
    // a 0-based stream clock starting at resumeAt, so keep them strictly zero-based without
    // flipping to absolute once elapsed seconds cross resumeAt.
    rememberResumeOrigin(uid, itemId, direct ? 0 : resumeAt, { zeroBased: !direct && (tsHls || !hls) });
    const source = completeSource({
      // Android TV 0.19 keeps only File sources that are not remote. Anything
      // else is dropped, and pressing play again crashes on the empty list.
      // The id has to be the one the TV sent, or that second press crashes too.
      Id: sentId || String(playedBody.id),
      Protocol: desktop ? 'Http' : 'File',
      Container: direct ? (sourceContainer(probe, playedBody.name) || 'mkv') : 'mp4',
      Name: (playedBody.candidate && playedBody.candidate.name) || (spec && spec.q) || '',
      SupportsDirectPlay: direct,
      SupportsDirectStream: false,
      SupportsTranscoding: !!url,
      IsRemote: desktop,
      MediaStreams: streams,
    });
    if (direct) {
      if (playedBody.size) source.Size = playedBody.size;
      const rate = sourceBitRate(probe, playedBody.size);
      if (rate) source.Bitrate = rate;
    }
    if (url) {
      source.TranscodingUrl = url;
      source.TranscodingSubProtocol = hls ? 'hls' : 'http';
      source.TranscodingContainer = (hls && tsHls) ? 'ts' : 'mp4';
    }
    if (audioIndex != null) source.DefaultAudioStreamIndex = audioIndex;
    const askedSub = queryField(ctx, body, 'SubtitleStreamIndex');
    source.DefaultSubtitleStreamIndex = chosenSubtitleIndex(streams, askedSub);
    if (runtimeTicks) source.RunTimeTicks = runtimeTicks;
    rememberPlaySessionMount(uid, playSessionIdOut, authQuoted(ctx, 'DeviceId'), playedBody.id, itemId, source.Id);
    if (direct && typeof deps.directGrantAddress === 'function' && grantAddr) issueDirectGrant(grantAddr, uid, (ctx.user && ctx.user.sessionEpoch) || 0, itemId, playedBody.id);
    return send(ctx.res, 200, { PlaySessionId: playSessionIdOut, MediaSources: [source] }, cors);
  }
  if (kind === 'liveTvInfo') {
    const enabled = !!(typeof deps.jellyfinLiveTvEnabled === 'function' && deps.jellyfinLiveTvEnabled(ctx.user));
    return send(ctx.res, 200, {
      Services: enabled ? [{ Name: 'Triboon Live TV', Status: 'Ok', IsVisible: true }] : [],
      IsEnabled: enabled,
      EnabledUsers: enabled && ctx.user ? [jellyfinUserId(ctx.user)] : [],
    }, cors);
  }
  if (kind === 'liveTvGuideInfo') {
    const now = Date.now();
    return send(ctx.res, 200, {
      StartDate: new Date(now - 3600000).toISOString(),
      EndDate: new Date(now + 24 * 3600000).toISOString(),
    }, cors);
  }
  if (kind === 'liveTvChannels') {
    const q = ctx.url && ctx.url.searchParams;
    const all = typeof deps.jellyfinLiveChannels === 'function' ? await deps.jellyfinLiveChannels(ctx) : [];
    const wantFav = /^true$/i.test(qGet(q, 'IsFavorite', 'isFavorite'));
    const term = String(qGet(q, 'SearchTerm', 'searchTerm') || '').trim().toLowerCase();
    let list = all;
    if (wantFav) list = list.filter((c) => c.fav);
    if (term) list = list.filter((c) => String(c.name || '').toLowerCase().includes(term) || String(c.group || '').toLowerCase().includes(term));
    const start = Math.max(0, queryInt(q, ['StartIndex', 'startIndex'], 0));
    const limit = Math.min(500, Math.max(0, queryInt(q, ['Limit', 'limit'], 100)));
    const slice = limit > 0 ? list.slice(start, start + limit) : list.slice(start);
    const addCur = !/^false$/i.test(qGet(q, 'AddCurrentProgram', 'addCurrentProgram') || 'true');
    const now = Date.now();
    const progMap = addCur && typeof deps.jellyfinLivePrograms === 'function'
      ? deps.jellyfinLivePrograms(ctx, slice, { from: now - 3600000, to: now + 3600000 })
      : new Map();
    const items = slice.map((ch) => {
      const cur = ((progMap && progMap.get(ch.id)) || []).find((p) => p.start <= now && p.stop > now) || null;
      return tvChannelItem(ch, cur);
    });
    return send(ctx.res, 200, { Items: items, TotalRecordCount: list.length, StartIndex: start }, cors);
  }
  if (kind === 'liveTvChannel') {
    const ch = await findLiveChannel(ctx, ctx.m[1]);
    if (!ch) return send(ctx.res, 404, { error: 'not found' }, cors);
    const now = Date.now();
    const map = typeof deps.jellyfinLivePrograms === 'function'
      ? deps.jellyfinLivePrograms(ctx, [ch], { from: now - 3600000, to: now + 3600000 })
      : new Map();
    const cur = ((map && map.get(ch.id)) || []).find((p) => p.start <= now && p.stop > now) || null;
    return send(ctx.res, 200, tvChannelItem(ch, cur), cors);
  }
  if (kind === 'liveTvProgram') {
    const found = await findLiveProgram(ctx, ctx.m[1]);
    if (!found) return send(ctx.res, 404, { error: 'not found' }, cors);
    return send(ctx.res, 200, found.program, cors);
  }
  if (kind === 'liveTvTimerDefaults') {
    return send(ctx.res, 200, {
      PrePaddingSeconds: 0,
      PostPaddingSeconds: 0,
      IsPrePaddingRequired: false,
      IsPostPaddingRequired: false,
    }, cors);
  }
  if (kind === 'liveTvPrograms' || kind === 'liveTvRecommended') {
    if (!(typeof deps.jellyfinLiveTvEnabled === 'function' && deps.jellyfinLiveTvEnabled(ctx.user))) {
      return send(ctx.res, 200, emptyPage(), cors);
    }
    let body = {};
    if (ctx.req.method === 'POST') {
      try { body = (await readJson(ctx.req)) || {}; } catch { body = {}; }
    }
    const libSeriesId = String(queryField(ctx, body, 'LibrarySeriesId') || '').trim();
    if (libSeriesId) return send(ctx.res, 200, emptyPage(), cors);
    const rawIds = queryField(ctx, body, 'ChannelIds') || '';
    const wantIds = new Set(
      (Array.isArray(rawIds) ? rawIds : String(rawIds).split(/[|,]/))
        .map((s) => canonicalUuid(s))
        .filter(Boolean),
    );
    const all = typeof deps.jellyfinLiveChannels === 'function' ? await deps.jellyfinLiveChannels(ctx) : [];
    const targetChans = wantIds.size
      ? all.filter((c) => wantIds.has(liveChannelItemId(c.id)))
      : (kind === 'liveTvRecommended'
        ? [...all.filter((c) => c.fav), ...all.filter((c) => !c.fav)].slice(0, 24)
        : all.slice(0, 48));
    const now = Date.now();
    const minEnd = Date.parse(String(queryField(ctx, body, 'MinEndDate') || '')) || (now - 30 * 60000);
    const maxStart = Date.parse(String(queryField(ctx, body, 'MaxStartDate') || '')) || (now + 6 * 3600000);
    const isAiringRaw = String(queryField(ctx, body, 'IsAiring') ?? '').trim();
    const hasAiredRaw = String(queryField(ctx, body, 'HasAired') ?? '').trim();
    const hasAiredFalse = hasAiredRaw !== '' && /^false$/i.test(hasAiredRaw);
    const isAiring = isAiringRaw !== '' ? /^true$/i.test(isAiringRaw) : (kind === 'liveTvRecommended' && !hasAiredFalse);
    const wantUpcomingOnly = hasAiredFalse && !isAiring;
    const progMap = typeof deps.jellyfinLivePrograms === 'function'
      ? deps.jellyfinLivePrograms(ctx, targetChans, { from: minEnd, to: maxStart })
      : new Map();
    const rows = [];
    for (const ch of targetChans) {
      for (const p of (progMap && progMap.get(ch.id)) || []) {
        if (isAiring && !(p.start <= now && p.stop > now)) continue;
        if (wantUpcomingOnly && p.start <= now) continue;
        if (p.stop <= minEnd || p.start >= maxStart) continue;
        rows.push(tvProgramItem(ch, p));
      }
    }
    const start = Math.max(0, Number(queryField(ctx, body, 'StartIndex')) || 0);
    const limit = Math.min(500, Math.max(0, Number(queryField(ctx, body, 'Limit')) || 0));
    const items = limit > 0 ? rows.slice(start, start + limit) : rows.slice(start);
    return send(ctx.res, 200, { Items: items, TotalRecordCount: rows.length, StartIndex: start }, cors);
  }
  if (kind === 'liveTvStreamOpen') {
    let body = {};
    try { body = (await readJson(ctx.req)) || {}; } catch { body = {}; }
    const itemId = String(queryField(ctx, body, 'ItemId') || queryField(ctx, body, 'OpenToken') || '');
    const ch = await findLiveChannelForItem(ctx, itemId);
    if (!ch) return send(ctx.res, 404, { error: 'not found' }, cors);
    const source = liveChannelMediaSource(ctx, ch, body);
    if (!source) return send(ctx.res, 503, { error: 'live stream unavailable' }, cors);
    return send(ctx.res, 200, { MediaSource: source }, cors);
  }
  if (kind === 'segments') {
    // The phone requires the page counts. A list with only Items makes it
    // throw, and the movie page closes.
    return send(ctx.res, 200, emptyPage(), cors);
  }
  if (kind === 'intros') {
    if (ctx.m && ctx.m[2] && !owns(ctx, ctx.m[1])) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    return send(ctx.res, 200, emptyPage(), cors);
  }
  if (kind === 'socket') return send(ctx.res, 426, { error: 'websocket required' }, cors);
  if (kind === 'endpoint') {
    return send(ctx.res, 200, { IsLocal: true, IsInNetwork: true }, cors);
  }
  if (kind === 'filters') {
    const q = ctx.url && ctx.url.searchParams;
    const parent = internalItemId(qGet(q, 'ParentId', 'parentId'));
    const parsed = parseItemId(parent);
    let genres = [];
    let years = [];
    if (parsed && parsed.type === 'locallib' && typeof deps.localFacets === 'function') {
      const facets = deps.localFacets(ctx, parsed.libId) || {};
      genres = (facets.genres || []).map((id) => GENRE_BY_ID[id]).filter(Boolean);
      years = facets.years || [];
    } else if (parent === 'viewmovies' || parent === 'viewshows') {
      const ids = parent === 'viewshows'
        ? [10759, 16, 35, 80, 99, 18, 10751, 10762, 9648, 10763, 10764, 10765, 10766, 10767, 10768, 37]
        : [28, 12, 16, 35, 80, 99, 18, 10751, 14, 36, 27, 10402, 9648, 10749, 878, 53, 10752, 10770, 37];
      genres = ids.map((id) => GENRE_BY_ID[id]).filter(Boolean);
      const now = new Date().getFullYear();
      years = Array.from({ length: now - 1979 }, (_, i) => now - i);
    }
    return send(ctx.res, 200, { Genres: genres, Tags: [], OfficialRatings: [], Years: years }, cors);
  }
  if (kind === 'getUserData') {
    if (ctx.m && ctx.m[1] && !owns(ctx, ctx.m[1])) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    const itemId = ctx.m[2];
    if (isLiveChannelUuid(itemId) || isLiveProgramUuid(itemId)) {
      const ch = await findLiveChannelForItem(ctx, itemId);
      if (!ch) return send(ctx.res, 404, { error: 'not found' }, cors);
      return send(ctx.res, 200, {
        PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: !!ch.fav, Played: false,
        Key: String(ch.id), ItemId: liveChannelItemId(ch.id),
      }, cors);
    }
    const key = watchKeyFromId(itemId);
    const prev = (key && typeof deps.jellyfinWatchGet === 'function' && deps.jellyfinWatchGet(ctx, key)) || {};
    return send(ctx.res, 200, userDataFromRow(prev, Number(prev.duration) || 0, itemId), cors);
  }
  if (kind === 'favorite' || kind === 'unfavorite' || kind === 'played' || kind === 'unplayed' || kind === 'userdata') {
    if (ctx.m && ctx.m[1] && !owns(ctx, ctx.m[1])) return send(ctx.res, 403, { error: 'not your shelf' }, cors);
    const itemId = ctx.m[2];
    const key = watchKeyFromId(itemId);
    // userdata carries the flags in a body; the others carry them in the path.
    let want = { favorite: undefined, watched: undefined, position: undefined };
    if (kind === 'userdata') {
      let body = {};
      try { body = (await readJson(ctx.req)) || {}; } catch { body = {}; }
      if (typeof body.IsFavorite === 'boolean') want.favorite = body.IsFavorite;
      if (typeof body.Played === 'boolean') want.watched = body.Played;
      if (Number.isFinite(Number(body.PlaybackPositionTicks))) {
        want.position = Math.max(0, Math.round(Number(body.PlaybackPositionTicks) / 10000000));
      }
    } else {
      if (kind === 'favorite') want.favorite = true;
      if (kind === 'unfavorite') want.favorite = false;
      if (kind === 'played') want.watched = true;
      if (kind === 'unplayed') want.watched = false;
    }
    if (isLiveChannelUuid(itemId) || isLiveProgramUuid(itemId)) {
      const ch = await findLiveChannelForItem(ctx, itemId);
      if (!ch) return send(ctx.res, 404, { error: 'not found' }, cors);
      let fav = !!ch.fav;
      if (want.favorite !== undefined && typeof deps.jellyfinLiveFavorite === 'function') {
        try {
          fav = deps.jellyfinLiveFavorite(ctx, ch, want.favorite);
        } catch (err) {
          return send(ctx.res, (err && err.status) || 503, { error: (err && err.message) || 'favorites temporarily unavailable' }, cors);
        }
      }
      return send(ctx.res, 200, {
        PlaybackPositionTicks: 0,
        PlayCount: 0,
        IsFavorite: !!fav,
        Played: false,
        Key: String(ch.id),
        ItemId: liveChannelItemId(ch.id),
      }, cors);
    }
    const fallback = {
      position: 0,
      duration: 0,
      favorite: want.favorite === true,
      watched: want.watched === true,
    };
    try {
      if (!key || typeof deps.jellyfinWatchSave !== 'function') {
        return send(ctx.res, 200, userDataFromRow(fallback, 0, itemId), cors);
      }
      // This read is a lookup hint only. Playback can advance while itemById
      // runs, so only the fields the client actually sent may overwrite a row.
      const prev = (typeof deps.jellyfinWatchGet === 'function' && deps.jellyfinWatchGet(ctx, key, null, { forWrite: true })) || {};
      let item = null;
      if (!Number(prev.duration) || !(prev.meta && prev.meta.title)) {
        try { item = await itemById(itemId, ctx); } catch { item = null; }
      }
      const patch = { userData: true, meta: {} };
      if (item && item.RunTimeTicks) patch.duration = Math.round(item.RunTimeTicks / 10000000);
      if (item && item.Name) patch.meta.title = item.Name;
      if (item && item.ProductionYear) patch.meta.year = item.ProductionYear;
      for (const field of ['favorite', 'position', 'watched']) {
        if (want[field] !== undefined) patch[field] = want[field];
      }
      const saved = deps.jellyfinWatchSave(ctx, key, patch);
      const row = saved && typeof saved === 'object' ? saved : { ...prev, ...patch };
      return send(ctx.res, 200, userDataFromRow(row, row.duration, itemId), cors);
    } catch (err) {
      if (err && Number(err.status) >= 400) {
        return send(ctx.res, Number(err.status), { error: err.message || 'watch history temporarily unavailable' }, cors);
      }
      return send(ctx.res, 500, { error: 'unable to save user data' }, cors);
    }
  }
  if (kind === 'login') {
    let body = {};
    try { body = (await readJson(ctx.req)) || {}; } catch (e) {
      return send(ctx.res, (e && e.status) || 400, { error: 'bad json' }, cors);
    }
    const name = String(body.Username || body.username || body.Name || body.name || '');
    // Same cap as the Triboon sign-in (audit S2-11): account creation refuses longer names, so a
    // longer one never signs in; refuse it before any throttle key is built from it.
    if (name.length > JELLYFIN_LOGIN_NAME_MAX) {
      if (deps.loginIpLocked(ctx)) return;
      deps.noteLoginFailure(ctx);
      return send(ctx.res, 400, { error: 'invalid credentials' }, cors);
    }
    const pass = String(body.Pw ?? body.Password ?? body.password ?? '');
    const uname = name.toLowerCase();
    const ip = clientIp(ctx);
    const key = `login:${uname}:${ip}`;
    const acctKey = `login-acct:${uname}`;
    if (deps.loginIpLocked(ctx)) return;
    if (throttled(ctx, key, { max: 10, windowMs: 15 * 60000, lockMs: 15 * 60000 })) return;
    if (uname && throttled(ctx, acctKey, { max: 40, windowMs: 15 * 60000, lockMs: 15 * 60000 })) return;
    let result;
    try { result = auth.login(name, pass); }
    catch { deps.noteLoginFailure(ctx); return send(ctx.res, 401, { error: 'invalid credentials' }, cors); }
    if (result.twoFactorRequired) {
      clearLoginThrottle(key);
      clearLoginThrottle(acctKey);
      return send(ctx.res, 401, { error: 'sign in to this account in the Triboon app' }, cors);
    }
    clearLoginThrottle(key);
    clearLoginThrottle(acctKey);
    const user = auth.getUser(result.user.id);
    return send(ctx.res, 200, {
      User: userDto(user),
      SessionInfo: sessionInfoDto(ctx, user),
      AccessToken: result.token,
      ServerId: doorServerId(),
    }, cors);
  }
  return send(ctx.res, 404, { error: 'not found' }, cors);
}

const serveJellyfin = (ctx) => handleKind(ctx.kind, ctx);

// The phone asks for a live line at /socket. A plain 404 makes it say the
// server dropped. This line only stays awake. A message cannot start a movie.
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const SOCKET_CAP = 32;
const jellyfinSockets = new Set();

function wsAccept(key) {
  return crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64');
}

function wsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const len = data.length;
  let header;
  if (len < 126) header = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function rejectUpgrade(socket, code, text) {
  debug.fail('jellyfin', `live line refused ${code} ${text}`);
  const reason = { 401: 'Unauthorized', 404: 'Not Found', 426: 'Upgrade Required', 503: 'Service Unavailable' }[code] || 'Bad Request';
  const body = JSON.stringify({ error: text });
  const head = `HTTP/1.1 ${code} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n`;
  try { socket.end(head + body); } catch { try { socket.destroy(); } catch {} }
}

function readWsFrames(buf, onFrame, frag) {
  while (buf.length >= 2) {
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return buf;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return buf;
      const big = buf.readBigUInt64BE(2);
      if (big > 65536n) return null;
      len = Number(big);
      offset = 10;
    }
    if (len > 65536) return null;
    const maskLen = masked ? 4 : 0;
    if (buf.length < offset + maskLen + len) return buf;
    let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
    if (masked) {
      const mask = buf.subarray(offset, offset + 4);
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    buf = buf.subarray(offset + maskLen + len);
    // Control frames (close=8, ping=9, pong=10) must not be fragmented and may interleave.
    if (opcode >= 8) {
      if (!fin) return null;
      const stop = onFrame(opcode, payload);
      if (stop) return buf;
      continue;
    }
    // Reassemble RFC 6455 fragmented data messages within 64 KB cap.
    if (opcode !== 0 && !fin) {
      if (!frag || frag.opcode != null) return null;
      frag.opcode = opcode;
      frag.chunks = [Buffer.from(payload)];
      frag.bytes = payload.length;
      continue;
    }
    if (opcode === 0) {
      if (!frag || frag.opcode == null) return null;
      frag.bytes += payload.length;
      if (frag.bytes > 65536) return null;
      frag.chunks.push(Buffer.from(payload));
      if (!fin) continue;
      const fullOp = frag.opcode;
      const fullPayload = Buffer.concat(frag.chunks);
      frag.opcode = null;
      frag.chunks = [];
      frag.bytes = 0;
      const stop = onFrame(fullOp, fullPayload);
      if (stop) return buf;
      continue;
    }
    if (frag && frag.opcode != null) return null;
    const stop = onFrame(opcode, payload);
    if (stop) return buf;
  }
  return buf;
}

function attachJellyfinSocket(server) {
  if (!server || server.__triboonJellyfinSocket) return;
  server.__triboonJellyfinSocket = true;
  server.on('upgrade', (req, socket, head) => {
    try { openJellyfinSocket(req, socket, head); }
    catch { try { socket.destroy(); } catch {} }
  });
}

function closeJellyfinSockets() {
  try { posterAgent.destroy(); } catch {}
  const pending = [];
  for (const live of jellyfinSockets) {
    pending.push(new Promise((resolve) => {
      if (live.destroyed) return resolve();
      const timer = setTimeout(resolve, 1000);
      if (typeof timer.unref === 'function') timer.unref();
      live.once('close', () => { clearTimeout(timer); resolve(); });
      if (live.__jfEnding) return;
      live.__jfEnding = true;
      try { live.end(); } catch { resolve(); }
    }));
  }
  return Promise.all(pending);
}

function openJellyfinSocket(req, socket, head) {
  let pathname = '/';
  try { pathname = normalizeJellyfinPath(new URL(req.url || '/', 'http://x').pathname); } catch {}
  const embyLine = pathname === '/embywebsocket' || pathname === '/emby/embywebsocket' || pathname === '/emby/socket';
  if (pathname !== '/socket' && !embyLine) {
    socket.destroy();
    return;
  }
  const enabled = embyLine ? !!embySocketOpen() : !!(deps && jellyfinEnabled(settingsPeek()));
  const token = jellyfinToken(req);
  if (!enabled) return rejectUpgrade(socket, 404, 'not found');
  const claims = token && deps.auth.verifyToken(token, 'session');
  const user = claims && deps.auth.getUser(claims.uid);
  if (!claims || !user || !deps.auth.claimsValidForUser(claims, user)) {
    return rejectUpgrade(socket, 401, 'authentication required');
  }
  const key = req.headers['sec-websocket-key'];
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key) {
    return rejectUpgrade(socket, 426, 'websocket required');
  }
  if (jellyfinSockets.size >= SOCKET_CAP) return rejectUpgrade(socket, 503, 'too many connections');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n`
    + '\r\n'
  );
  jellyfinSockets.add(socket);
  socket.setTimeout(0);
  let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let alive = Date.now();
  const send = (obj) => {
    if (socket.destroyed || socket.__jfEnding) return;
    try { socket.write(wsFrame(1, JSON.stringify(obj))); } catch {}
  };
  // Android TV reads this the moment the app opens. Without MessageId it
  // closes. The phone on the emulator does not require the id.
  const wsNote = (type, data) => {
    const msg = { MessageType: type, MessageId: crypto.randomUUID() };
    if (data !== undefined) msg.Data = data;
    return msg;
  };
  send(wsNote('ForceKeepAlive', 60));
  const beat = setInterval(() => {
    if (socket.destroyed) return;
    if (Date.now() - alive > 120000) {
      if (!socket.__jfEnding && !socket.destroyed) {
        socket.__jfEnding = true;
        try { socket.destroy(); } catch {}
      }
      return;
    }
    send(wsNote('KeepAlive'));
  }, 30000);
  if (typeof beat.unref === 'function') beat.unref();
  const cleanup = () => {
    clearInterval(beat);
    jellyfinSockets.delete(socket);
  };
  socket.on('close', cleanup);
  socket.on('error', () => { try { if (!socket.destroyed) socket.destroy(); } catch {} });
  const frag = { opcode: null, chunks: [], bytes: 0 };
  const take = (chunk) => {
    alive = Date.now();
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > 1024 * 1024) {
      try { if (!socket.destroyed) socket.destroy(); } catch {}
      return;
    }
    const next = readWsFrames(buf, (opcode, payload) => {
      if (opcode === 8) {
        if (!socket.__jfEnding) {
          socket.__jfEnding = true;
          try { socket.end(wsFrame(8, payload)); } catch {}
        }
        return true;
      }
      if (opcode === 9) {
        try { socket.write(wsFrame(10, payload)); } catch {}
        return false;
      }
      if (opcode !== 1) return false;
      let msg = null;
      try { msg = JSON.parse(payload.toString('utf8')); } catch { return false; }
      if (msg && msg.MessageType === 'KeepAlive') send(wsNote('KeepAlive'));
      return false;
    }, frag);
    if (next == null) {
      debug.fail('jellyfin', 'live line closed because the message was not a valid websocket frame');
      try { if (!socket.destroyed) socket.destroy(); } catch {}
      return;
    }
    buf = next;
  };
  socket.on('data', take);
  if (buf.length) take(Buffer.alloc(0));
}

const JELLYFIN_ROUTES = [
  { m: 'GET', re: /^\/system\/ping$/, auth: 'public', kind: 'ping', h: serveJellyfin },
  { m: 'POST', re: /^\/system\/ping$/, auth: 'public', kind: 'ping', h: serveJellyfin },
  { m: 'GET', re: /^\/getutctime$/, auth: 'public', kind: 'utcTime', h: serveJellyfin },
  { m: 'GET', re: /^\/system\/info\/public$/, auth: 'public', kind: 'infoPublic', h: serveJellyfin },
  { m: 'GET', re: /^\/system\/info$/, auth: 'user', kind: 'info', h: serveJellyfin },
  { m: 'GET', re: /^\/system\/endpoint$/, auth: 'user', kind: 'endpoint', h: serveJellyfin },
  { m: 'GET', re: /^\/system\/configuration$/, auth: 'user', kind: 'systemConfig', h: serveJellyfin },
  { m: 'GET', re: /^\/system\/configuration\/encoding$/, auth: 'user', kind: 'encodingConfig', h: serveJellyfin },
  { m: 'GET', re: /^\/startup\/configuration$/, auth: 'public', kind: 'startup', h: serveJellyfin },
  { m: 'GET', re: /^\/branding\/configuration$/, auth: 'public', kind: 'branding', h: serveJellyfin },
  { m: 'GET', re: /^\/branding\/css(?:\.css)?$/, auth: 'public', kind: 'brandingCss', h: serveJellyfin },
  { m: 'GET', re: /^\/quickconnect\/enabled$/, auth: 'public', kind: 'quickConnect', h: serveJellyfin },
  { m: 'POST', re: /^\/quickconnect\/initiate$/, auth: 'public', kind: 'qcInitiate', h: serveJellyfin },
  { m: 'GET', re: /^\/quickconnect\/initiate$/, auth: 'public', kind: 'qcInitiate', h: serveJellyfin },
  { m: 'GET', re: /^\/quickconnect\/connect$/, auth: 'public', kind: 'qcConnect', h: serveJellyfin },
  { m: 'POST', re: /^\/quickconnect\/authorize$/, auth: 'user', kind: 'qcAuthorize', h: serveJellyfin },
  { m: 'GET', re: /^\/localization\/options$/, auth: 'public', kind: 'locale', h: serveJellyfin },
  { m: 'GET', re: /^\/localization\/cultures$/, auth: 'public', kind: 'cultures', h: serveJellyfin },
  { m: 'GET', re: /^\/localization\/countries$/, auth: 'public', kind: 'countries', h: serveJellyfin },
  { m: 'GET', re: /^\/localization\/parentalratings$/, auth: 'public', kind: 'ratings', h: serveJellyfin },
  { m: 'POST', re: /^\/users\/authenticatebyname$/, auth: 'public', kind: 'login', h: serveJellyfin },
  { m: 'POST', re: /^\/users\/authenticatewithquickconnect$/, auth: 'public', kind: 'qcAuthenticate', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/me$/, auth: 'user', kind: 'me', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/public$/, auth: 'public', kind: 'publicUsers', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/images\/([a-z]+)(?:\/\d+)?$/, auth: 'public', kind: 'userImage', h: serveJellyfin },
  { m: 'GET', re: /^\/userimage$/, auth: 'public', kind: 'userImage', h: serveJellyfin },
  { m: 'POST', re: /^\/users\/([a-z0-9-]{4,64})\/configuration$/, auth: 'user', kind: 'userConfig', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/suggestions$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/root$/, auth: 'user', kind: 'rootFolder', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/resume$/, auth: 'user', kind: 'resume', h: serveJellyfin },
  { m: 'GET', re: /^\/useritems\/resume$/, auth: 'user', kind: 'resume', h: serveJellyfin },
  { m: 'POST', re: /^\/users\/([a-z0-9-]{4,64})\/favoriteitems\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'favorite', h: serveJellyfin },
  { m: 'DELETE', re: /^\/users\/([a-z0-9-]{4,64})\/favoriteitems\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'unfavorite', h: serveJellyfin },
  { m: 'POST', re: /^\/users\/([a-z0-9-]{4,64})\/playeditems\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'played', h: serveJellyfin },
  { m: 'DELETE', re: /^\/users\/([a-z0-9-]{4,64})\/playeditems\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'unplayed', h: serveJellyfin },
  // The user is the signed-in account, so group 1 stays empty and group 2
  // is the item, the same shape as the older /Users/{id}/ routes above.
  { m: 'POST', re: /^\/()userfavoriteitems\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'favorite', h: serveJellyfin },
  { m: 'DELETE', re: /^\/()userfavoriteitems\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'unfavorite', h: serveJellyfin },
  { m: 'POST', re: /^\/()userplayeditems\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'played', h: serveJellyfin },
  { m: 'DELETE', re: /^\/()userplayeditems\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'unplayed', h: serveJellyfin },
  { m: 'GET', re: /^\/()useritems\/([a-z0-9-]{1,64})\/userdata$/, auth: 'user', kind: 'getUserData', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/userdata$/, auth: 'user', kind: 'getUserData', h: serveJellyfin },
  { m: 'POST', re: /^\/()useritems\/([a-z0-9-]{1,64})\/userdata$/, auth: 'user', kind: 'userdata', h: serveJellyfin },
  { m: 'POST', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/userdata$/, auth: 'user', kind: 'userdata', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/playbackinfo$/, auth: 'user', kind: 'playback', h: serveJellyfin },
  { m: 'POST', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/playbackinfo$/, auth: 'user', kind: 'playback', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/latest$/, auth: 'user', kind: 'latest', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items$/, auth: 'user', kind: 'shelf', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/intros$/, auth: 'user', kind: 'intros', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'item', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/views\/?$/, auth: 'user', kind: 'views', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})$/, auth: 'user', kind: 'userById', h: serveJellyfin },
  { m: 'GET', re: /^\/userviews$/, auth: 'user', kind: 'views', h: serveJellyfin },
  { m: 'GET', re: /^\/userviews\/groupingoptions$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/groupingoptions$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/root$/, auth: 'user', kind: 'rootFolder', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/suggestions$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/counts$/, auth: 'user', kind: 'counts', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/filters2$/, auth: 'user', kind: 'filters', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/filters$/, auth: 'user', kind: 'filters', h: serveJellyfin },
  { m: 'GET', re: /^\/movies\/recommendations$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/genres$/, auth: 'user', kind: 'genres', h: serveJellyfin },
  { m: 'GET', re: /^\/genres\/([^/]{1,80})$/, auth: 'user', kind: 'namedGenre', h: serveJellyfin },
  { m: 'GET', re: /^\/musicgenres$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/persons$/, auth: 'user', kind: 'persons', h: serveJellyfin },
  { m: 'GET', re: /^\/persons\/([^/]{1,80})$/, auth: 'user', kind: 'namedPerson', h: serveJellyfin },
  { m: 'GET', re: /^\/studios$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/studios\/([^/]{1,80})$/, auth: 'user', kind: 'namedStudio', h: serveJellyfin },
  { m: 'GET', re: /^\/artists(?:\/albumartists)?$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/playlists$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/years$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/channels$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/trailers$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/syncplay\/list$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/scheduledtasks$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/fallbackfont\/fonts$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/devices$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/devices\/info$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'POST', re: /^\/devices\/options$/, auth: 'user', kind: 'ack', h: serveJellyfin },
  { m: 'POST', re: /^\/clientlog\/document$/, auth: 'user', kind: 'ack', h: serveJellyfin },
  // Roku's detail page asks for special features; a missing list is a crash there.
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/specialfeatures$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/specialfeatures$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/externalidinfos$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'POST', re: /^\/sessions\/playing\/ping$/, auth: 'user', kind: 'ack', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/latest$/, auth: 'user', kind: 'latest', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/images\/(primary|backdrop|thumb|logo|banner|art|disc|box|boxrear|menu|chapter|screenshot)(?:\/\d+)?$/, auth: 'public', kind: 'image', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/thememedia$/, auth: 'user', kind: 'theme', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/thememedia$/, auth: 'user', kind: 'theme', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/theme(?:songs|videos)$/, auth: 'user', kind: 'emptyItemPage', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/theme(?:songs|videos)$/, auth: 'user', kind: 'emptyItemPage', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/ancestors$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/ancestors$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/images$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/localtrailers$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/localtrailers$/, auth: 'user', kind: 'emptyList', h: serveJellyfin },
  { m: 'GET', re: /^\/videos\/([a-z0-9-]{1,64})\/additionalparts$/, auth: 'user', kind: 'emptyItemPage', h: serveJellyfin },
  { m: 'GET', re: /^\/videos\/([a-z0-9-]{1,64})\/([a-z0-9-]{1,64})\/subtitles\/(\d+)(?:\/\d+)?\/stream(?:\.([a-z0-9-]{1,64}))?$/, auth: 'user', kind: 'subtitle', h: serveJellyfin },
  { m: 'GET', re: /^\/videos\/([a-z0-9-]{1,64})\/(?:master|main|live)\.m3u8$/, auth: 'user', kind: 'videoHls', h: serveJellyfin },
  { m: 'GET', re: /^\/videos\/([a-z0-9-]{1,64})\/stream(?:\.[a-z0-9]+)?$/, auth: 'user', kind: 'video', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/similar$/, auth: 'user', kind: 'similar', h: serveJellyfin },
  { m: 'GET', re: /^\/users\/([a-z0-9-]{4,64})\/items\/([a-z0-9-]{1,64})\/similar$/, auth: 'user', kind: 'similar', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/intros$/, auth: 'user', kind: 'intros', h: serveJellyfin },
  { m: 'GET', re: /^\/playback\/bitratetest$/, auth: 'user', kind: 'bitrate', h: serveJellyfin },
  { m: 'GET', re: /^\/mediasegments\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'segments', h: serveJellyfin },
  { m: 'DELETE', re: /^\/videos\/activeencodings$/, auth: 'user', kind: 'stopEncodings', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})\/playbackinfo$/, auth: 'user', kind: 'playback', h: serveJellyfin },
  { m: 'POST', re: /^\/items\/([a-z0-9-]{1,64})\/playbackinfo$/, auth: 'user', kind: 'playback', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'item', h: serveJellyfin },
  { m: 'GET', re: /^\/items\/?$/, auth: 'user', kind: 'shelf', h: serveJellyfin },
  { m: 'GET', re: /^\/search\/hints$/, auth: 'user', kind: 'search', h: serveJellyfin },
  { m: 'GET', re: /^\/library\/mediafolders$/, auth: 'user', kind: 'views', h: serveJellyfin },
  { m: 'GET', re: /^\/shows\/upcoming$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/shows\/([a-z0-9-]{1,64})\/seasons$/, auth: 'user', kind: 'seasons', h: serveJellyfin },
  { m: 'GET', re: /^\/shows\/([a-z0-9-]{1,64})\/episodes$/, auth: 'user', kind: 'episodes', h: serveJellyfin },
  { m: 'GET', re: /^\/shows\/nextup$/, auth: 'user', kind: 'nextup', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/info$/, auth: 'user', kind: 'liveTvInfo', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/guideinfo$/, auth: 'user', kind: 'liveTvGuideInfo', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/channels$/, auth: 'user', kind: 'liveTvChannels', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/channels\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'liveTvChannel', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/programs\/recommended$/, auth: 'user', kind: 'liveTvRecommended', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/programs\/([a-z0-9-]{1,64})$/, auth: 'user', kind: 'liveTvProgram', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/programs$/, auth: 'user', kind: 'liveTvPrograms', h: serveJellyfin },
  { m: 'POST', re: /^\/livetv\/programs$/, auth: 'user', kind: 'liveTvPrograms', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/recordings(?:\/(?:folders|groups|series))?$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/timers\/defaults$/, auth: 'user', kind: 'liveTvTimerDefaults', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/timers$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'GET', re: /^\/livetv\/seriestimers$/, auth: 'user', kind: 'emptyPage', h: serveJellyfin },
  { m: 'POST', re: /^\/livetv\/livestreams\/open$/, auth: 'user', kind: 'liveTvStreamOpen', h: serveJellyfin },
  { m: 'POST', re: /^\/livetv\/livestreams\/close$/, auth: 'user', kind: 'ack', h: serveJellyfin },
  { m: 'GET', re: /^\/displaypreferences\/([a-z0-9][a-z0-9._-]{0,63})$/, auth: 'user', kind: 'displayPrefs', h: serveJellyfin },
  { m: 'POST', re: /^\/displaypreferences\/([a-z0-9][a-z0-9._-]{0,63})$/, auth: 'user', kind: 'saveDisplayPrefs', h: serveJellyfin },
  { m: 'GET', re: /^\/sessions$/, auth: 'user', kind: 'sessions', h: serveJellyfin },
  { m: 'POST', re: /^\/sessions\/playing\/progress$/, auth: 'user', kind: 'progress', h: serveJellyfin },
  { m: 'POST', re: /^\/sessions\/playing\/stopped$/, auth: 'user', kind: 'stopped', h: serveJellyfin },
  { m: 'POST', re: /^\/sessions\/playing$/, auth: 'user', kind: 'progress', h: serveJellyfin },
  { m: 'POST', re: /^\/sessions\/capabilities\/full$/, auth: 'user', kind: 'capabilities', h: serveJellyfin },
  { m: 'POST', re: /^\/sessions\/capabilities$/, auth: 'user', kind: 'capabilities', h: serveJellyfin },
  { m: 'POST', re: /^\/sessions\/logout$/, auth: 'user', kind: 'logout', h: serveJellyfin },
  { m: 'GET', re: /^\/plugins$/, auth: 'user', kind: 'plugins', h: serveJellyfin },
  { m: 'GET', re: /^\/socket$/, auth: 'user', kind: 'socket', h: serveJellyfin },
];

const LOADING_GLYPHS = {
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  o: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  a: ['00000', '00000', '01110', '00001', '01111', '10001', '01111'],
  d: ['00001', '00001', '01111', '10001', '10001', '10001', '01110'],
  i: ['00100', '00000', '01100', '00100', '00100', '00100', '01110'],
  n: ['00000', '00000', '11001', '10101', '10011', '10001', '10001'],
  g: ['00000', '00000', '01111', '10001', '10001', '01111', '00001', '01110'],
};

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(zlib.crc32(body) >>> 0, 8 + data.length);
  return out;
}

function paintLoadingCard(raw, w, h) {
  const put = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = y * (w * 3 + 1) + 1 + x * 3;
    raw[i] = r;
    raw[i + 1] = g;
    raw[i + 2] = b;
  };
  const cx = 640;
  const cy = 300;
  for (let y = cy - 54; y <= cy + 54; y++) {
    for (let x = cx - 54; x <= cx + 54; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d < 36 || d > 48) continue;
      const ang = Math.atan2(y - cy, x - cx);
      if (ang > -0.2 && ang < 1.1) continue;
      put(x, y, 255, 122, 144);
    }
  }
  const text = 'Loading';
  const scale = 8;
  const gap = 10;
  const textW = text.length * (5 * scale + gap) - gap;
  let pen = Math.round((w - textW) / 2);
  const top = 390;
  for (const ch of text) {
    const rows = LOADING_GLYPHS[ch];
    if (!rows) { pen += 5 * scale + gap; continue; }
    rows.forEach((bits, gy) => {
      for (let gx = 0; gx < bits.length; gx++) {
        if (bits[gx] !== '1') continue;
        for (let py = 0; py < scale; py++) {
          for (let px = 0; px < scale; px++) put(pen + gx * scale + px, top + gy * scale + py, 255, 255, 255);
        }
      }
    });
    pen += 5 * scale + gap;
  }
}

// A still card the player can show while the movie picture is not ready.
// A black frame looks like the show froze.
function loadingCardPng() {
  const w = 1280;
  const h = 720;
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const i = row + 1 + x * 3;
      raw[i] = 20;
      raw[i + 1] = 8;
      raw[i + 2] = 24;
    }
  }
  paintLoadingCard(raw, w, h);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// The first list was the Loading card. The movie has to follow those same
// pieces. Replacing the card with seg00000 makes the desktop player say
// "loading failed", because piece 0 changed under it.
function pictureAfterLoadingCard(count, raw) {
  const n = Math.max(0, Number(count) || 0);
  const text = String(raw || '');
  if (!(n >= 1) || !/seg\d+\.m4s/.test(text)) return text;
  const inf = text.search(/^#EXTINF:/m);
  if (inf < 0) return text;
  const head = text.slice(0, inf);
  const map = (head.match(/#EXT-X-MAP:[^\n]*\n/) || [''])[0];
  const card = loadingHoldPlaylist(n).replace(/\s*$/, '\n');
  return `${card}#EXT-X-DISCONTINUITY\n${map}${text.slice(inf)}`;
}

// A short event list of that card. Each reload is longer, so the phone keeps
// the card on screen instead of treating the wait as a stuck movie.
function loadingHoldPlaylist(count) {
  const n = Math.max(2, Math.min(40, Number(count) || 2));
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-START:TIME-OFFSET=0,PRECISE=YES',
    '#EXT-X-MAP:URI="padinit.mp4"',
  ];
  for (let i = 0; i < n; i++) lines.push('#EXTINF:2.000,', 'pad.m4s');
  return `${lines.join('\n')}\n`;
}

function purgeJellyfinUser(uid) {
  if (!uid) return;
  const sid = String(uid);
  const prefix = `${sid}:`;
  for (const [k, v] of qcExchange) if (v && String(v.uid || '') === sid) qcExchange.delete(k);
  for (const [k, v] of directGrants) if (v && String(v.uid || '') === sid) directGrants.delete(k);
  for (const [k, v] of playSessionMounts) if (v && String(v.uid || '') === sid) playSessionMounts.delete(k);
  for (const [k] of deviceMounts) if (k.startsWith(prefix)) deviceMounts.delete(k);
  for (const [k] of displayPrefsStore) if (k.startsWith(prefix)) displayPrefsStore.delete(k);
  for (const [k] of lastMount) if (k.startsWith(prefix)) lastMount.delete(k);
  for (const [k] of resumeOrigin) if (k.startsWith(prefix)) resumeOrigin.delete(k);
}

module.exports = {
  JELLYFIN_ROUTES, JELLYFIN_MAX_RANK, bindJellyfin, jellyfinEnabled, isJellyfinPath, normalizeJellyfinPath, jellyfinToken, jellyfinCors, clientAddress,
  setEmbyDoorCheck, setEmbySocketCheck,
  attachJellyfinSocket, closeJellyfinSockets,
  mediaStreamsFromProbe, streamsWithSubtitles, tmdbSort, genreIdsFromNames,
  resumeClockPlaylist, fullTimelinePlaylist, playlistClockShift, rememberResumeOrigin, progressSeconds, resumeFracFor, traktResumeSeconds,
  loadingCardPng, loadingHoldPlaylist, pictureAfterLoadingCard,
  directGrantUser, purgeJellyfinUser,
};
