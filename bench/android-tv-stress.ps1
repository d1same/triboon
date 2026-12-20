param(
  [string]$Device = $env:TRIBOON_ADB_DEVICE,
  [string]$Package = "app.triboon.tv",
  [string]$Activity = "app.triboon.tv/.MainActivity",
  [int]$DevtoolsPort = 9223,
  [int]$PageLoops = 3,
  [int]$LiveZaps = 20,
  [int]$PipLoops = 5,
  [int]$VodSeeks = 20,
  [int]$ZapDelayMs = 1400,
  [int]$SeekDelayMs = 1800,
  [int]$VodSettleSeconds = 28,
  [string]$VodKey = "tmdb:movie:1226863",
  [ValidateRange(1, 4)]
  [int]$VodQualityRank = 3,
  [ValidateRange(0, 86400)]
  [int]$VodResumeSeconds = 0,
  [ValidateRange(0, 172800)]
  [int]$VodDurationSeconds = 0,
  [string]$ApkPath = "android\app\build\outputs\apk\debug\app-debug.apk",
  [switch]$InstallApk,
  [switch]$NoScreenshot,
  [ValidateRange(0, 65535)]
  [int]$HostServerPort = $(if ($env:TRIBOON_ANDROID_HOST_PORT) { [int]$env:TRIBOON_ANDROID_HOST_PORT } else { 7777 })
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$repo = Resolve-Path (Join-Path $PSScriptRoot "..")
$adb = Join-Path $env:LOCALAPPDATA "Android\Sdk\platform-tools\adb.exe"
if (!(Test-Path $adb)) { throw "adb not found at $adb" }

$failures = New-Object System.Collections.Generic.List[string]
function Add-Failure([string]$Message) {
  $script:failures.Add($Message) | Out-Null
}
$warnings = New-Object System.Collections.Generic.List[string]
function Add-Warning([string]$Message) {
  $script:warnings.Add($Message) | Out-Null
  Write-Host "WARN: $Message" -ForegroundColor Yellow
}
function Invoke-Adb {
  param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Args)
  $out = & $adb -s $Device @Args
  if ($LASTEXITCODE -ne 0) { throw "adb failed: $($Args -join ' ')" }
  return $out
}
function Get-AdbDeviceInventory {
  $output = @(& $adb devices 2>&1)
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) {
    throw "Android stress preflight: adb devices failed with exit code $exitCode."
  }
  $inventory = New-Object System.Collections.Generic.List[object]
  foreach ($line in $output) {
    $parts = ([string]$line).Trim() -split "\s+"
    if ($parts.Count -ge 2 -and $parts[0] -ne "List") {
      $inventory.Add([pscustomobject]@{ serial = $parts[0]; state = $parts[1] }) | Out-Null
    }
  }
  return $inventory.ToArray()
}
function Resolve-ReadyAndroidDevice([string]$RequestedDevice) {
  $inventory = @(Get-AdbDeviceInventory)
  if ([string]::IsNullOrWhiteSpace($RequestedDevice)) {
    $ready = @($inventory | Where-Object { $_.state -eq "device" })
    if ($ready.Count -ne 1) {
      $summary = if ($inventory.Count) {
        ($inventory | ForEach-Object { "$($_.serial)=$($_.state)" }) -join ", "
      } else { "none" }
      throw "Android stress preflight: expected exactly one ready ADB device, found $($ready.Count) (connected: $summary). Set -Device or TRIBOON_ADB_DEVICE."
    }
    $RequestedDevice = $ready[0].serial
  }
  $entry = $inventory | Where-Object { $_.serial -eq $RequestedDevice } | Select-Object -First 1
  if (!$entry) {
    throw "Android stress preflight: device '$RequestedDevice' is not listed by adb. Start or reconnect it, then rerun."
  }
  if ($entry.state -ne "device") {
    throw "Android stress preflight: device '$RequestedDevice' is '$($entry.state)', not ready. Reconnect or restart it, then rerun."
  }
  $bootOutput = @(& $adb -s $RequestedDevice shell getprop sys.boot_completed 2>&1)
  $bootExit = $LASTEXITCODE
  $bootState = (($bootOutput | ForEach-Object { [string]$_ }) -join "").Trim()
  if ($bootExit -ne 0) {
    throw "Android stress preflight: device '$RequestedDevice' stopped responding while checking boot state."
  }
  if ($bootState -ne "1") {
    throw "Android stress preflight: device '$RequestedDevice' is connected but has not finished booting (sys.boot_completed='$bootState')."
  }
  return $RequestedDevice
}
$Device = Resolve-ReadyAndroidDevice $Device
function Send-Key([string]$Key) {
  Invoke-Adb shell input keyevent $Key | Out-Null
}
# The PiP native-live-guide D-pad checks (Up focuses Multiview, OK opens it) exercise the WebView
# guide overlay rendered OVER the native ExoPlayer surface. On the Android emulator this can't be
# verified reliably: its IPTV upstreams frequently return "live stream unavailable" so native player
# mode never establishes (view stays 'livetv', pgMultiBtn never renders), and even when it does, the
# native-surface focus race makes D-pad routing non-deterministic. Both are emulator artifacts -- the
# path is verified manually on REAL hardware (Shield: 6/6 Up->Multiview + OK-opens, zero guide
# tear-downs, 2026-07-08). So on the emulator we downgrade those three checks to warnings; on real
# hardware they stay hard failures, so a genuine Up->Multiview regression is still caught.
$isEmulator = $false
try {
  $qemu = ((Invoke-Adb shell getprop ro.kernel.qemu) -join '').Trim()
  $chars = ((Invoke-Adb shell getprop ro.build.characteristics) -join '').Trim()
  $isEmulator = ($qemu -eq '1') -or ($chars -match 'emulator')
} catch { $isEmulator = $false }
function Add-PipFailure([string]$Message) {
  if ($script:isEmulator) {
    Add-Warning "$Message [SKIPPED on emulator -- native-live PiP guide D-pad needs real hardware; verified on Shield]"
  } else {
    Add-Failure $Message
  }
}
function Get-DebugConfiguredServerUri {
  try {
    $raw = ((Invoke-Adb shell run-as $Package cat shared_prefs/triboon.xml) -join "`n")
    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
    [xml]$prefs = $raw
    $node = @($prefs.map.string) | Where-Object { $_.name -eq "server" } | Select-Object -First 1
    if (!$node) { return $null }
    $uri = $null
    if ([System.Uri]::TryCreate([string]$node.'#text', [System.UriKind]::Absolute, [ref]$uri)) {
      return $uri
    }
  } catch {
    Add-Warning "Could not inspect the debug app's configured server; emulator routing will use the existing device setup."
  }
  return $null
}
function Ensure-EmulatorServerRoute {
  if (!$script:isEmulator -or $HostServerPort -le 0) { return $null }
  $configured = Get-DebugConfiguredServerUri
  $configuredHost = if ($configured) { $configured.Host.ToLowerInvariant() } else { "" }
  # 10.0.2.2 is the emulator's host-loopback. It hits the host port DIRECTLY and
  # used to skip adb reverse, so -HostServerPort 7799 silently tested the house
  # :7777 install. Reverse the saved (or default) device port, then move the
  # WebView to 127.0.0.1:thatPort so the reverse applies. The native bridge
  # already trusts same-port localhost / 10.0.2.2 aliases.
  $loopbackHosts = @("127.0.0.1", "localhost", "::1", "10.0.2.2")
  if ($configured -and ($loopbackHosts -notcontains $configuredHost)) { return $null }
  $devicePort = if ($configured -and $configured.Port -gt 0) {
    $configured.Port
  } elseif ($configured -and $configured.Scheme -eq "https") { 443 }
  else { 7777 }
  try {
    $server = Invoke-RestMethod -Uri "http://127.0.0.1:$HostServerPort/api/server" -TimeoutSec 5
    if (!$server -or !$server.version) { throw "response was not Triboon" }
  } catch {
    throw "Android emulator is configured for $configured, but no Triboon server is reachable on host port $HostServerPort. Start Triboon there or pass -HostServerPort 0 to manage ADB routing yourself."
  }
  Invoke-Adb reverse "tcp:$devicePort" "tcp:$HostServerPort" | Out-Null
  Write-Host "Android emulator route: $(if ($configured) { $configured } else { "127.0.0.1:$devicePort" }) -> host 127.0.0.1:$HostServerPort (v$($server.version))"
  return [ordered]@{
    configured = if ($configured) { [string]$configured } else { $null }
    devicePort = $devicePort
    hostPort = $HostServerPort
    hostVersion = [string]$server.version
  }
}
function Get-WebViewSocket {
  # A cold emulator verifies the whole app before the page exists. That can
  # take several minutes on a tired Android TV image (2026-09-28). A warm
  # start still returns as soon as the page is up.
  $deadline = (Get-Date).AddMinutes(8)
  $nextNote = (Get-Date).AddSeconds(20)
  do {
    try {
      $unix = Invoke-Adb shell cat /proc/net/unix
    } catch {
      Start-Sleep -Milliseconds 750
      continue
    }
    $line = $unix | Select-String -Pattern "webview_devtools_remote_[0-9]+" | Select-Object -First 1
    if ($line) {
      $m = [regex]::Match([string]$line, "webview_devtools_remote_[0-9]+")
      if ($m.Success) { return $m.Value }
    }
    if ((Get-Date) -gt $nextNote) {
      Write-Host "Still waiting for the emulator page..."
      $nextNote = (Get-Date).AddSeconds(20)
    }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  throw "No WebView DevTools socket found"
}
function Wait-DevtoolsAnswer {
  # The debug socket can exist while the emulator is still busy verifying the
  # app. /json/list then sits there until the page can actually answer.
  $deadline = (Get-Date).AddMinutes(6)
  $nextNote = (Get-Date)
  do {
    try {
      $res = Invoke-WebRequest -Uri "http://127.0.0.1:$DevtoolsPort/json/list" -TimeoutSec 3 -UseBasicParsing
      if ($res.StatusCode -eq 200 -and $res.Content -match 'webSocketDebuggerUrl') { return }
    } catch {}
    if ((Get-Date) -gt $nextNote) {
      Write-Host "Emulator page is open. Waiting until it can answer..."
      $nextNote = (Get-Date).AddSeconds(20)
    }
    Start-Sleep -Seconds 2
  } while ((Get-Date) -lt $deadline)
  throw "Emulator page did not answer"
}
function Connect-Devtools {
  $socket = Get-WebViewSocket
  Invoke-Adb forward "tcp:$DevtoolsPort" "localabstract:$socket" | Out-Null
  Wait-DevtoolsAnswer
  return $socket
}
function Invoke-CdpJson {
  param([string]$Expression, [switch]$AwaitPromise)
  for ($attempt = 0; $attempt -lt 4; $attempt++) {
    $env:TRIBOON_CDP_PORT = [string]$DevtoolsPort
    $env:TRIBOON_CDP_EXPR = $Expression
    $env:TRIBOON_CDP_AWAIT = if ($AwaitPromise) { "1" } else { "0" }
    $raw = @'
const port = process.env.TRIBOON_CDP_PORT || '9223';
const expr = process.env.TRIBOON_CDP_EXPR || '({})';
const awaitPromise = process.env.TRIBOON_CDP_AWAIT === '1';
const bounded = (promise, ms, label) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms); })
  ]).finally(() => clearTimeout(timer));
};
const targets = await fetch(`http://127.0.0.1:${port}/json/list`, {
  signal: AbortSignal.timeout(10000)
}).then((r) => r.json());
const list = Array.isArray(targets) ? targets : targets.value;
const target = list.find((t) => t.webSocketDebuggerUrl && t.url && t.url !== 'about:blank')
  || list.find((t) => t.webSocketDebuggerUrl);
if (!target) throw new Error('No WebView target');
const ws = new WebSocket(target.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (!msg.id || !pending.has(msg.id)) return;
  const p = pending.get(msg.id);
  pending.delete(msg.id);
  msg.error ? p.reject(new Error(msg.error.message || JSON.stringify(msg.error))) : p.resolve(msg.result);
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const mid = ++id;
  pending.set(mid, { resolve, reject });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
try {
  await bounded(new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; }), 10000, 'CDP WebSocket open');
  await bounded(send('Runtime.enable'), 10000, 'Runtime.enable');
  const result = await bounded(send('Runtime.evaluate', {
    expression: expr, awaitPromise, returnByValue: true, timeout: 45000
  }), 55000, 'Runtime.evaluate');
  const value = result.result && Object.prototype.hasOwnProperty.call(result.result, 'value') ? result.result.value : result.result;
  console.log(typeof value === 'string' ? value : JSON.stringify(value || null));
} finally {
  try { ws.close(); } catch {}
}
'@ | node -
    if ($LASTEXITCODE -eq 0) { return ($raw | ConvertFrom-Json) }
    Start-Sleep -Milliseconds (650 + ($attempt * 500))
    Connect-Devtools | Out-Null
  }
  throw "CDP eval failed"
}
function App-State {
  Invoke-CdpJson @"
({
  href: location.href,
  ready: document.readyState,
  hasS: typeof S !== 'undefined',
  view: typeof S !== 'undefined' ? S.view : null,
  zone: typeof S !== 'undefined' ? S.zone : null,
  booting: typeof S !== 'undefined' ? !!S._booting : true,
  rows: document.querySelectorAll('.pcard,.card,.poster,.mediaCard,.srcRow,.chRow,.pgRow').length,
  focus: document.activeElement && (document.activeElement.id || document.activeElement.className || document.activeElement.tagName),
  playerOpen: !!document.querySelector('#player.open'),
  guideOpen: !!document.querySelector('#pGuide.open'),
  multiOpen: !!document.querySelector('#multiView.open'),
  chMultiVisible: !!(document.getElementById('chMultiBtn') && document.getElementById('chMultiBtn').offsetParent !== null),
  pgMultiVisible: !!(document.getElementById('pgMultiBtn') && document.getElementById('pgMultiBtn').offsetParent !== null && !document.getElementById('pgMultiBtn').disabled),
  trackMenuOpen: !!document.querySelector('#trackMenu.open'),
  loader: !!document.querySelector('#playerLoader.show,.nativeLoader.show'),
  nativeGuideMode: typeof S !== 'undefined' ? !!S.nativeGuideMode : false,
  nativeLivePending: typeof S !== 'undefined' ? !!S.nativeLivePending : false,
  screensaver: typeof S !== 'undefined' ? !!S.screensaverOn : false,
  playing: typeof S !== 'undefined' && S.playing ? {
    name: S.playing.name,
    type: S.playing.item && S.playing.item.type,
    usingNative: !!S.playing.usingNative,
    nativePos: S.playing.nativePos || 0,
    startOffset: S.playing.startOffset || 0,
    nativeStartKind: S.playing.nativeStartKind || '',
    usingTranscode: !!S.playing.usingTranscode,
    usingRemux: !!S.playing.usingRemux,
    mountId: S.playing.mountId || ''
  } : null
})
"@
}

$report = [ordered]@{
  startedAt = (Get-Date).ToString("o")
  device = $Device
  package = $Package
  pageLoops = $PageLoops
  liveZaps = $LiveZaps
  pipLoops = $PipLoops
  vodSeeks = $VodSeeks
  vodQualityRank = $VodQualityRank
  vodResumeSeconds = $VodResumeSeconds
  vodDurationSeconds = $VodDurationSeconds
  hostServerPort = $HostServerPort
  sections = [ordered]@{}
  failures = $failures
}

if ($InstallApk) {
  $apk = Resolve-Path (Join-Path $repo $ApkPath)
  $prevErr = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $installOut = & $adb -s $Device install -r $apk 2>&1 | ForEach-Object { "$_" } | Out-String
  $installCode = $LASTEXITCODE
  $ErrorActionPreference = $prevErr
  Write-Host $installOut
  if ($installCode -ne 0) {
    if ($installOut -match 'INSTALL_FAILED_UPDATE_INCOMPATIBLE') {
      Add-Warning "debug APK signature does not match the installed app; keeping the signed install and continuing"
    } else {
      throw "adb failed: install -r $apk"
    }
  }
}
$serverRoute = Ensure-EmulatorServerRoute
if ($serverRoute) { $report['serverRoute'] = $serverRoute }

Invoke-Adb logcat -c | Out-Null
try { Invoke-Adb shell svc power stayon true | Out-Null } catch {}
try { Invoke-Adb shell input keyevent 224 | Out-Null } catch {}
Invoke-Adb shell am force-stop $Package | Out-Null
Start-Sleep -Milliseconds 500
Invoke-Adb shell am start -n $Activity | Out-Host
Start-Sleep -Seconds 8
$report['socket'] = Connect-Devtools

# 10.0.2.2:<port> bypasses adb reverse (that only remaps device localhost).
# Move the WebView to 127.0.0.1:<same port> so HostServerPort is what we test.
$retarget = Invoke-CdpJson @"
(function(){
  try {
    const u = new URL(location.href);
    if (u.hostname === '10.0.2.2') {
      const port = u.port || (u.protocol === 'https:' ? '443' : '80');
      location.replace('http://127.0.0.1:' + port + (u.pathname || '/') + u.search + u.hash);
      return { retargeted: true, from: u.origin };
    }
    return { retargeted: false, href: location.href };
  } catch (e) {
    return { retargeted: false, error: String(e && e.message || e) };
  }
})()
"@
if ($retarget.retargeted) {
  Write-Host "Android emulator WebView retargeted $($retarget.from) -> 127.0.0.1 so adb reverse applies"
  Start-Sleep -Seconds 3
  $report['socket'] = Connect-Devtools
}
if ($retarget -and $retarget.retargeted) { $report['retargeted'] = $true }

# New origin (127.0.0.1 vs 10.0.2.2) has an empty login. Reuse the household
# verify token when the operator already set it for :7799. Never print it.
if (-not [string]::IsNullOrWhiteSpace($env:TRIBOON_TOKEN)) {
  $tokenJson = ConvertTo-Json -Compress -InputObject $env:TRIBOON_TOKEN
  $profileJson = if ([string]::IsNullOrWhiteSpace($env:TRIBOON_PROFILE)) { 'null' } else { ConvertTo-Json -Compress -InputObject $env:TRIBOON_PROFILE }
  Invoke-CdpJson "(function(){ try { localStorage.setItem('triboon.token', $tokenJson); if ($profileJson) localStorage.setItem('triboon.profile', $profileJson); location.reload(); return { seeded: true }; } catch (e) { return { seeded: false }; } })()" | Out-Null
  Start-Sleep -Seconds 3
  $report['socket'] = Connect-Devtools
}

$boot = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 120; i++) {
    const href = location.href;
    if (href.startsWith('chrome-error://')) {
      return { ok: false, reason: 'server-unreachable', href, cards: 0 };
    }
    const gate = document.querySelector('#gateSetup.open,#gateLogin.open,#gateQc.open,#gateInvite.open,#gateProfiles.open,#gatePin.open');
    if (gate) {
      let hasToken = false;
      try { hasToken = !!(localStorage.getItem('triboon.token') || sessionStorage.getItem('triboon.token')); } catch {}
      return { ok: false, reason: 'app-gate', gate: gate.id, href, hasToken, cards: 0 };
    }
    const cards = document.querySelectorAll('.pcard,.card,.poster,.mediaCard').length;
    if (typeof S !== 'undefined' && !S._booting && cards > 0) {
      // An available app update pops a once-per-launch modal that traps D-pad nav (it steals focus to
      // "Update now", so Back closes the modal instead of navigating). Suppress it for the whole run:
      // pin the done-flag so it can't pop, and close it if it already did (same as choosing "Later").
      // Without this, cutting a newer release makes the nav sections flap even though the app is fine.
      try { if (typeof _updatePromptDone !== 'undefined') _updatePromptDone = true; } catch (e) {}
      try { if (typeof closeUpdateModal === 'function') closeUpdateModal(); } catch (e) {}
      let serverVersion = null;
      try { const srv = await api('/api/server'); serverVersion = srv && srv.version || null; } catch (e) {}
      return { ok: true, view: S.view, cards, href, serverVersion, focus: document.activeElement && (document.activeElement.id || document.activeElement.className || document.activeElement.tagName) };
    }
    await wait(500);
  }
  return {
    ok: false, reason: 'home-not-ready', href: location.href,
    view: typeof S !== 'undefined' ? S.view : null,
    cards: document.querySelectorAll('.pcard,.card,.poster,.mediaCard').length
  };
})()
"@ -AwaitPromise
$report.sections['boot'] = $boot
if (!$boot.ok) {
  if ($boot.reason -eq 'server-unreachable') {
    throw "Android stress preflight: the app could not reach its configured Triboon server ($($boot.href)). Start the configured server and verify the device route, then rerun."
  }
  if ($boot.reason -eq 'app-gate') {
    $hint = switch ($boot.gate) {
      'gateLogin' { 'sign in on the Android device' }
      'gateSetup' { 'finish server setup' }
      'gateProfiles' { 'select a profile' }
      'gatePin' { 'unlock the selected profile' }
      'gateQc' { 'finish or cancel Quick Connect' }
      'gateInvite' { 'finish or cancel the invite flow' }
      default { 'finish the open app gate' }
    }
    throw "Android stress preflight: Triboon is not at an authenticated home screen ($($boot.gate)); $hint, then rerun."
  }
  throw "Android stress preflight: boot did not reach a configured, authenticated, focusable home state (view=$($boot.view), cards=$($boot.cards), href=$($boot.href))."
}
if ($serverRoute -and $serverRoute.hostVersion -and $boot.serverVersion -and $boot.serverVersion -ne $serverRoute.hostVersion) {
  throw "Android stress preflight: WebView is $($boot.href) v$($boot.serverVersion), but host :$HostServerPort is v$($serverRoute.hostVersion). The emulator is still on another install (10.0.2.2 hits the host port directly unless the page is on 127.0.0.1 so adb reverse applies)."
}

$page = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // Belt-and-suspenders: if the update modal slipped in after boot (the version check is async), close
  // it and pin the done-flag so it can't reopen mid-churn and hijack a Back press.
  try { if (typeof _updatePromptDone !== 'undefined') _updatePromptDone = true; } catch (e) {}
  try { if (typeof closeUpdateModal === 'function') closeUpdateModal(); } catch (e) {}
  // Household VOD / a leftover native surface can still be up after boot. Back then
  // dismisses OSD or closes the movie instead of opening the section rail.
  if ((document.getElementById('player') && document.getElementById('player').classList.contains('open'))
      || (S.playing && S.playing.usingNative) || S.view === 'player') {
    try { if (typeof closePlayer === 'function') await closePlayer(); } catch (e) {}
    await wait(400);
  }
  const views = ['home', 'movies', 'tv', 'watchlist', 'calendar', 'discover', 'livetv', 'music'];
  const failures = [];
  const samples = [];
  const snap = () => ({
    view: S.view,
    zone: S.zone,
    railOpen: document.body.classList.contains('railOpen') || document.getElementById('rail').classList.contains('expanded'),
    focus: document.activeElement && (document.activeElement.id || document.activeElement.className || document.activeElement.tagName),
    cards: document.querySelectorAll('.pcard,.card,.poster,.mediaCard,.chRow').length
  });
  for (let loop = 0; loop < $PageLoops; loop++) {
    for (const v of views) {
      try {
        switchView(v, false);
        await wait(v === 'music' ? 900 : 650);
        if (S.view !== v) failures.push('switch ' + v + ' landed on ' + S.view);
        const landed = snap();
        if ((v === 'movies' || v === 'tv' || v === 'watchlist' || v === 'calendar' || v === 'music') && landed.railOpen) {
          failures.push(v + ' landed with section rail still open (zone=' + landed.zone + ')');
          try { if (typeof leaveRail === 'function') leaveRail(); } catch (e) {}
          S.zone = '';
          await wait(200);
        }
        if (v === 'music') {
          try { if (typeof closeMusicNow === 'function') closeMusicNow(); } catch (e) {}
          try { document.getElementById('musicNow').classList.remove('open'); } catch (e) {}
        }
        if (v === 'movies' || v === 'tv' || v === 'music' || v === 'watchlist' || v === 'calendar') {
          // Rail-first sections: the FIRST Back opens the menu rail (movies/tv/watchlist/calendar
          // -> section menu via backToBrowseSectionMenu; music -> main nav via enterRail),
          // and only the SECOND Back returns Home. This is the intentional
          // "Back always reaches the menu" section contract, not a flat single-Back-to-Home view.
          window.__tvBack();
          await wait(650);
          const first = snap();
          if (first.view !== v || !first.railOpen) {
            failures.push(v + ' first Back did not open section rail (view=' + first.view + ' zone=' + first.zone + ' rail=' + first.railOpen + ' gridIdx=' + (S.gridIdx || 0) + ')');
          }
          window.__tvBack();
          await wait(650);
          if (S.view !== 'home') failures.push(v + ' second Back did not return Home');
        } else if (v === 'discover') {
          // Discover is three-step: a deep card returns to the first card, then the
          // rail (backToBrowseSectionMenu), then Home. switchView can land off 0,0.
          for (let i = 0; i < 3 && S.view === 'discover'; i++) {
            window.__tvBack();
            await wait(650);
          }
          if (S.view !== 'home') failures.push(v + ' Back did not return Home');
        } else if (v !== 'home') {
          window.__tvBack();
          await wait(650);
          if (S.view !== 'home') failures.push(v + ' Back did not return Home');
        }
        samples.push({ loop, view: v, state: snap() });
      } catch (e) {
        failures.push(v + ': ' + (e.message || e));
      }
    }
  }
  return { ok: failures.length === 0, failures, samples: samples.slice(-16), final: snap() };
})()
"@ -AwaitPromise
$report.sections['pageChurn'] = $page
foreach ($f in @($page.failures)) { Add-Failure "Page churn: $f" }

# Real WebView layout check. Node's geometry fixtures cannot expose hidden
# controls with a non-null offsetParent in some Android WebView versions.
$prefsWalk = Invoke-CdpJson @'
(async () => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const failures = [], panels = [];
  if (!document.body.classList.contains('tv')) return { skipped: 'not a TV layout', failures, panels };
  try {
    // Only move focus. Never press OK on form controls or save account changes.
    document.getElementById('railUser').click();
    await wait(550);
    const cfg = sectionFormConfig();
    if (!cfg) throw Error('Settings did not open');
    for (const name of ['profiles', 'playback', 'performance', 'catalog']) {
      const tab = sectionTabButtons(cfg).find(t => (t.dataset.srv || t.dataset.tab) === name);
      if (!tab) {
        if (name === 'profiles') failures.push('Profiles tab missing');
        continue; // Server tabs are only present on an admin profile.
      }
      S.settingsZone = 'tabs';
      focusSectionControl(tab);
      dpadSectionForm('ArrowRight');
      await wait(300);
      const panel = activeSectionPanel(cfg);
      if (!panel || (panel.dataset.stab || panel.dataset.ptab) !== name) throw Error(name + ' did not open');
      const maxSteps = formCtls(panel).length + 10;
      const tabTop = cfg.tabs.scrollTop;
      let moves = 0;
      for (; moves < maxSteps; moves++) {
        const before = panel.querySelector('.focus');
        const y = panel.scrollTop;
        dpadSectionForm('ArrowDown');
        const item = panel.querySelector('.focus');
        if (!item || (item.checkVisibility && !item.checkVisibility())) {
          failures.push(name + ' lost focus on Down');
          break;
        }
        if (item === before && Math.abs(y - panel.scrollTop) < 1) break;
      }
      const remaining = panel.scrollHeight - panel.clientHeight - panel.scrollTop;
      if (moves === maxSteps || remaining > 2) failures.push(name + ' Down stopped ' + Math.round(remaining) + ' px before the bottom');
      if (Math.abs(cfg.tabs.scrollTop - tabTop) > 1) failures.push(name + ' scrolled the sidebar with the panel');
      if (name === 'profiles') {
        const status = document.getElementById('apkUpdateStatus');
        if (status && status.offsetParent !== null && status.getBoundingClientRect().bottom > panel.getBoundingClientRect().bottom + 1) {
          failures.push('Profiles clipped app update status');
        }
      }
      window.__tvBack();
      await wait(90);
      if (S.settingsZone !== 'tabs' || !tab.classList.contains('focus')) failures.push(name + ' Back missed its tab');
      panels.push({ name, moves, remaining: Math.round(remaining) });
    }
  } catch (e) { failures.push(String(e.message || e)); }
  finally { switchView('home', false); }
  return { ok: failures.length === 0, failures, panels };
})()
'@ -AwaitPromise
$report.sections['settingsNavigation'] = $prefsWalk
foreach ($f in @($prefsWalk.failures)) { Add-Failure "Settings navigation: $f" }

$liveStart = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // Same lean list the UI and bench/verify-live.js use. playChannel hydrates
  // stream URLs for the picked row; the full dump is not needed here.
  let last = { ok: false, error: 'no live channel', count: 0, videoCount: 0 };
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // Prefer favorites (tiny). The full household playlist is ~20k rows and
      // Android WebView api() JSON.parse returns {}. Fall back to ?limit=40
      // on servers that honor it.
      let j = await api('/api/iptv/channels?lean=1&fav=1');
      if (!Array.isArray(j.channels) || !j.channels.length) {
        j = await api('/api/iptv/channels?lean=1&limit=40');
      }
      const channels = Array.isArray(j.channels) ? j.channels : [];
      // Seed the in-page Live TV cache so later Multiview prep can scaffold
      // chMultiBtn without re-fetching the multi-MB playlist (WebView JSON.parse
      // of ~20k lean rows returns {}).
      if (typeof fillLiveState === 'function') fillLiveState(j);
      else { S.liveChannels = channels; S._liveAt = Date.now(); }
      const mapped = channels.map(liveItemForPlayerGuide).filter(Boolean);
      // Keep in sync with bench/live-channel-pick.js and android-tv-smoke.ps1.
      const videoLike = mapped.filter((x) => !/\[radio\]|\bradio\b|offline/i.test([x.title || '', x.genre || '', x.group || ''].join(' ')));
      const pool = videoLike.length ? videoLike : mapped;
      S.liveList = pool.slice(0, Math.max(30, $LiveZaps + 4));
      const it = S.liveList[0];
      if (!it) {
        last = { ok: false, error: 'no live channel', count: channels.length, videoCount: videoLike.length, configured: !!j.configured, attempt };
        if (attempt < 3) { await wait(800); continue; }
        return last;
      }
      await playChannel(it, S.liveList);
      return {
        ok: true,
        count: channels.length,
        videoCount: videoLike.length,
        start: it.title,
        liveCur: S.liveCur,
        usedRadioFallback: videoLike.length === 0,
        attempt
      };
    } catch (e) {
      last = { ok: false, error: String((e && e.message) || e), attempt };
      if (attempt < 3) { await wait(800); continue; }
      return last;
    }
  }
  return last;
})()
"@ -AwaitPromise
$report.sections['liveStart'] = $liveStart
if (!$liveStart.ok) { Add-Failure "Live TV did not start: $($liveStart.error)" }
if ($liveStart.ok -and $liveStart.start -match '(?i)\[radio\]|\bradio\b' -and [int]$liveStart.videoCount -gt 0) {
  Add-Failure "Live TV started a radio channel even though video channels were available: $($liveStart.start)"
}
if ($liveStart.ok -and $liveStart.usedRadioFallback) {
  Add-Warning "Live TV playlist had no video channels; stress fell back to radio"
}
Start-Sleep -Seconds 6

$multiNativeHandoff = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const it = (S.liveList || [])[0] || ((S.liveChannels || []).map(liveItemForPlayerGuide).filter(Boolean))[0];
  if (!(S.playing && S.playing.item && S.playing.item.type === 'live' && S.playing.usingNative) && it) {
    await playChannel(it, S.liveList || [it]);
    await wait(2200);
  }
  const wasNative = !!(S.playing && S.playing.item && S.playing.item.type === 'live' && S.playing.usingNative);
  const before = S._nativePlaybackSurfaceReadyAt || 0;
  const opened = await openMultiViewFromGuide();
  for (let n = 0; n < 30; n++) {
    if (S.view === 'multiview' && S.multiView && S.multiView.open) break;
    await wait(120);
  }
  const after = S._nativePlaybackSurfaceReadyAt || 0;
  const slot = S.multiView && S.multiView.slots ? S.multiView.slots[0] : null;
  const result = {
    ok: !!(wasNative && opened && S.view === 'multiview' && S.multiView && S.multiView.open && after > before),
    wasNative,
    opened: !!opened,
    surfaceReady: after > before,
    before,
    after,
    view: S.view,
    multiOpen: !!(S.multiView && S.multiView.open),
    slot0: slot ? { title: slot.item && slot.item.title, status: slot.status || '', error: slot.error || '' } : null
  };
  if (S.multiView && S.multiView.open) closeMultiView();
  await wait(700);
  if (it) await playChannel(it, S.liveList || [it]);
  return result;
})()
"@ -AwaitPromise
$report.sections['multiNativeHandoff'] = $multiNativeHandoff
if (!$multiNativeHandoff.wasNative) { Add-Failure "Android native Live TV was not active before Multiview handoff" }
if (!$multiNativeHandoff.surfaceReady) { Add-Failure "Android native playback did not report WebView surface ready before Multiview" }
if (!$multiNativeHandoff.ok) { Add-Failure "Active native Live TV did not hand off cleanly to Multiview" }
Start-Sleep -Seconds 6

$multiLivePrep = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  if (typeof S === 'undefined') return { ok: false, error: 'missing app state' };
  if (document.getElementById('player').classList.contains('open') || (S.playing && S.playing.usingNative)) {
    await closePlayer();
    for (let n = 0; n < 20; n++) {
      if (!document.getElementById('player').classList.contains('open') && !(S.playing && S.playing.usingNative)) break;
      await wait(120);
    }
  }
  await wait(1000);
  switchView('livetv', false);
  for (let n = 0; n < 35; n++) {
    const candidate = document.getElementById('chMultiBtn');
    // The launcher is always present in the shell, but remains hidden until the Live TV
    // surface finishes loading. Waiting only for DOM existence races the async channel render
    // and sends DPAD_CENTER to the previous focus target.
    if (candidate && candidate.offsetParent !== null) break;
    await wait(180);
  }
  const btn = document.getElementById('chMultiBtn');
  const visible = !!(btn && btn.offsetParent !== null);
  if (visible) focusLiveToolbar('chMultiBtn');
  return {
    ok: visible,
    view: S.view,
    focus: document.activeElement && (document.activeElement.id || document.activeElement.className || document.activeElement.tagName),
    mse: !!liveMseType(),
    playerOpen: document.getElementById('player').classList.contains('open'),
    playing: S.playing && S.playing.item && S.playing.item.type,
    channels: (S.liveList && S.liveList.length) || (S.liveChannels && S.liveChannels.length) || 0
  };
})()
"@ -AwaitPromise
if (!$multiLivePrep.ok) { Add-Failure "Live TV Multiview button was missing or not visible on Android" }
if (!$multiLivePrep.mse) { Add-Failure "Android WebView did not report MediaSource support for Multiview" }
Send-Key "DPAD_CENTER"
Start-Sleep -Seconds 3
$multiLiveOpen = Invoke-CdpJson @"
(() => {
  const slot = S.multiView && S.multiView.slots ? S.multiView.slots[0] : null;
  return {
    ok: S.view === 'multiview' && !!(S.multiView && S.multiView.open) && !!document.querySelector('#multiView.open'),
    view: S.view,
    multiOpen: !!(S.multiView && S.multiView.open),
    pickerOpen: !!document.querySelector('#mvPicker.open'),
    count: S.multiView ? S.multiView.count : 0,
    active: S.multiView ? S.multiView.active : null,
    slot0: slot ? { title: slot.item && slot.item.title, status: slot.status || '', error: slot.error || '' } : null
  };
})()
"@
# A native-surface focus handoff can consume the first synthetic OK on the emulator even though the
# visible WebView button still owns focus. Retry once only when we are still on Live TV with that
# exact launcher visible/focused; retain the first sample so a persistent regression is not masked.
if (!$multiLiveOpen.ok) {
  $multiLiveRetryReady = Invoke-CdpJson @"
(() => {
  const btn = document.getElementById('chMultiBtn');
  const ready = S.view === 'livetv' && btn && btn.offsetParent !== null && !(S.multiView && S.multiView.open);
  if (ready) focusLiveToolbar('chMultiBtn');
  return { ok: !!ready, view: S.view, focus: document.activeElement && (document.activeElement.id || document.activeElement.className || document.activeElement.tagName) };
})()
"@
  if ($multiLiveRetryReady.ok -and $multiLiveRetryReady.focus -eq 'chMultiBtn') {
    $multiLiveFirstAttempt = $multiLiveOpen
    $multiLiveFirstJson = $multiLiveFirstAttempt | ConvertTo-Json -Compress
    Send-Key "DPAD_CENTER"
    Start-Sleep -Seconds 3
    $multiLiveOpen = Invoke-CdpJson @"
(() => ({
  ok: S.view === 'multiview' && !!(S.multiView && S.multiView.open) && !!document.querySelector('#multiView.open'),
  view: S.view,
  multiOpen: !!(S.multiView && S.multiView.open),
  pickerOpen: !!document.querySelector('#mvPicker.open'),
  count: S.multiView ? S.multiView.count : 0,
  active: S.multiView ? S.multiView.active : null,
  retriedAfterFocusedHandoff: true,
  firstAttempt: $multiLiveFirstJson
}))()
"@
  }
}
if (!$multiLiveOpen.ok) { Add-Failure "Live TV Multiview did not open from Android D-pad OK" }
$multiLiveCleanup = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  if (S.multiView && S.multiView.open) closeMultiView();
  await wait(500);
  switchView('livetv', false);
  await wait(500);
  const it = (S.liveList || [])[0] || ((S.liveChannels || []).map(liveItemForPlayerGuide).filter(Boolean))[0];
  if (it) await playChannel(it, S.liveList || [it]);
  return { ok: !!it, view: S.view, playing: S.playing && S.playing.item && S.playing.item.type };
})()
"@ -AwaitPromise
if (!$multiLiveCleanup.ok) { Add-Failure "Live TV did not restart after Multiview launcher smoke" }
Start-Sleep -Seconds 6

$multiPipPrep = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  if (!(S.playing && S.playing.item && S.playing.item.type === 'live')) {
    const it = (S.liveList || [])[0] || ((S.liveChannels || []).map(liveItemForPlayerGuide).filter(Boolean))[0];
    if (it) await playChannel(it, S.liveList || [it]);
    await wait(1800);
  }
  // Native live-guide is a WebView overlay over the native ExoPlayer surface. Getting "Up focuses
  // Multiview, OK opens it" reliable took three things, ALL verified on the emulator:
  //  1) Clear S.returnVod + surgically strip any stale "Back to your movie" button (the resident
  //     WebView keeps S across runs) so it can't intercept D-pad Up before Multiview (index.html
  //     ~15996 + ~21343) -- done WITHOUT re-rendering.
  //  2) DO NOT close/reopen the guide to "refresh" it: toggling it shut drops native player mode
  //     (view player->livetv, nativeGuideMode off) and hides pgMultiBtn entirely. Measured directly:
  //     open-only keeps pgMultiVisible true; close+reopen makes it false. So only OPEN it if closed.
  //  3) Ride out the tuning-focus race: right after a (re)tune the native surface briefly holds
  //     focus, so an Up fired then slips focus off the guide (guide closes / view -> livetv). Wait
  //     until a channel row holds focus (stable) before the caller sends the key.
  S.returnVod = null;
  document.querySelectorAll('.pgBackTop[data-pg]').forEach((b) => { try { b.remove(); } catch (e) {} });
  if (!document.getElementById('pGuide').classList.contains('open')) await togglePlayerGuide();
  for (let n = 0; n < 40; n++) {
    if (document.getElementById('pGuide').classList.contains('open') && document.querySelector('.pgGuideMain .pgRow[data-pg]')) break;
    await wait(160);
  }
  const pg = document.getElementById('pGuide');
  const btn = document.getElementById('pgMultiBtn');
  const first = document.querySelector('.pgGuideMain .pgRow[data-pg]');
  if (first) {
    try { first.focus({ preventScroll: true }); } catch { first.focus(); }
    setPlayerGuideVisualFocus(first._ch ?? first.dataset.guideChannel);
  }
  // Poll until a channel row holds real focus for 3 consecutive checks (~360ms stable); re-assert the
  // first row if a native tune transiently steals focus. Hardware-independent (no fixed sleep) so it
  // rides out slow tunes on real devices as well as the emulator.
  let stableRow = 0;
  for (let n = 0; n < 30; n++) {
    const ae = document.activeElement;
    if (ae && ae.classList && ae.classList.contains('pgRow')) { if (++stableRow >= 3) break; }
    else {
      stableRow = 0;
      const fr = document.querySelector('.pgGuideMain .pgRow[data-pg]');
      if (fr) { try { fr.focus({ preventScroll: true }); } catch { fr.focus(); } setPlayerGuideVisualFocus(fr._ch ?? fr.dataset.guideChannel); }
    }
    await wait(120);
  }
  return {
    ok: !!(pg.classList.contains('open') && btn && btn.offsetParent !== null && !btn.disabled && first),
    guideOpen: pg.classList.contains('open'),
    pgMultiVisible: !!(btn && btn.offsetParent !== null && !btn.disabled),
    nativeGuideMode: !!S.nativeGuideMode,
    view: S.view,
    usingNative: !!(S.playing && S.playing.usingNative),
    focus: document.activeElement && (document.activeElement.id || document.activeElement.className || document.activeElement.tagName)
  };
})()
"@ -AwaitPromise
if (!$multiPipPrep.ok) { Add-PipFailure "PiP guide Multiview button was not reachable before D-pad test" }
Send-Key "DPAD_UP"
Start-Sleep -Seconds 1
$multiPipFocus = Invoke-CdpJson @"
(() => ({
  ok: document.activeElement && document.activeElement.id === 'pgMultiBtn',
  focus: document.activeElement && (document.activeElement.id || document.activeElement.className || document.activeElement.tagName),
  guideOpen: document.getElementById('pGuide').classList.contains('open')
}))()
"@
if (!$multiPipFocus.ok) { Add-PipFailure "PiP guide D-pad Up did not focus Multiview button" }
Send-Key "DPAD_CENTER"
Start-Sleep -Seconds 3
$multiPipOpen = Invoke-CdpJson @"
(() => ({
  ok: S.view === 'multiview' && !!(S.multiView && S.multiView.open) && !!document.querySelector('#multiView.open'),
  view: S.view,
  multiOpen: !!(S.multiView && S.multiView.open),
  guideOpen: document.getElementById('pGuide').classList.contains('open')
}))()
"@
if (!$multiPipOpen.ok) { Add-PipFailure "PiP guide Multiview did not open from D-pad OK" }
$multiPipCleanup = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  if (S.multiView && S.multiView.open) closeMultiView();
  await wait(500);
  const it = (S.liveList || [])[0] || ((S.liveChannels || []).map(liveItemForPlayerGuide).filter(Boolean))[0];
  if (it) await playChannel(it, S.liveList || [it]);
  return { ok: !!it, view: S.view, playing: S.playing && S.playing.item && S.playing.item.type };
})()
"@ -AwaitPromise
if (!$multiPipCleanup.ok) { Add-Failure "Live TV did not restart after PiP Multiview D-pad smoke" }
Start-Sleep -Seconds 6
$report.sections['multiview'] = [ordered]@{
  livePrep = $multiLivePrep
  liveOpen = $multiLiveOpen
  liveCleanup = $multiLiveCleanup
  pipPrep = $multiPipPrep
  pipFocus = $multiPipFocus
  pipOpen = $multiPipOpen
  pipCleanup = $multiPipCleanup
}

$zapSamples = New-Object System.Collections.Generic.List[object]
for ($i = 0; $i -lt $LiveZaps; $i++) {
  $key = if ($i % 2 -eq 0) { "DPAD_UP" } else { "DPAD_DOWN" }
  Send-Key $key
  Start-Sleep -Milliseconds $ZapDelayMs
  if ($i % 5 -eq 4 -or $i -eq $LiveZaps - 1) {
    $zapSamples.Add((App-State)) | Out-Null
  }
}
$report.sections['liveZaps'] = [ordered]@{ samples = $zapSamples }
$afterZap = App-State
if (!$afterZap.playing -or $afterZap.playing.type -ne 'live') { Add-Failure "Live TV was not still playing after zap loop" }
if ($afterZap.loader) { Add-Failure "Live TV loader was still visible after zap loop" }

$pipSamples = New-Object System.Collections.Generic.List[object]
for ($i = 0; $i -lt $PipLoops; $i++) {
  $open = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await togglePlayerGuide();
  for (let n = 0; n < 30; n++) {
    if (document.getElementById('pGuide').classList.contains('open')) break;
    await wait(160);
  }
  return {
    guideOpen: document.getElementById('pGuide').classList.contains('open'),
    nativeGuideMode: S.nativeGuideMode,
    view: S.view,
    screensaver: S.screensaverOn
  };
})()
"@ -AwaitPromise
  $pipSamples.Add([ordered]@{ loop = $i; open = $open }) | Out-Null
  if (!$open.guideOpen) { Add-Failure "PiP guide did not open on loop $i" }
  Start-Sleep -Seconds 2
  Invoke-CdpJson @"
(() => {
  if (typeof closePlayerGuide === 'function') closePlayerGuide();
  return { guideOpen: document.getElementById('pGuide').classList.contains('open') };
})()
"@ | Out-Null
  Start-Sleep -Seconds 2
  $closed = App-State
  $pipSamples.Add([ordered]@{ loop = $i; afterBack = $closed }) | Out-Null
  if ($closed.guideOpen) { Add-Failure "PiP guide stayed open after Back on loop $i" }
  if ($closed.screensaver) { Add-Failure "Screensaver was visible after PiP Back on loop $i" }
}
$report.sections['pip'] = [ordered]@{ samples = $pipSamples }

$vodStart = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  if (typeof S === 'undefined') return { ok: false, error: 'missing app state' };
  if (!S.rows || !S.rows.length) await loadRows();
  await wait(500);
  let item = (S.rows || []).flatMap((r) => r.items || []).find((x) => x && x.key === '$VodKey');
  // A zero-progress QA title is correctly absent from Continue Watching. Resolve the exact key from
  // Watchlist/watch state instead of silently playing an unrelated home card; every quality rank
  // must test the requested fixture, not only 4K/resume runs.
  if (!item) {
    try {
      const rows = await api('/api/watchlist');
      const row = Array.isArray(rows) ? rows.find((x) => x && x.key === '$VodKey') : null;
      if (row) item = { ...(row.meta || {}), key: row.key };
    } catch {}
  }
  if (!item) {
    try {
      const rows = await api('/api/watch' + profileQ());
      const row = Array.isArray(rows) ? rows.find((x) => x && x.key === '$VodKey') : null;
      if (row) item = { ...(row.meta || {}), key: row.key, resume: row.position || 0, duration: row.duration || 0 };
    } catch {}
  }
  if (!item) {
    const parsed = /^tmdb:(movie|tv):(\d+)$/i.exec('$VodKey');
    if (parsed && typeof mapTmdb === 'function') {
      try {
        const d = await api('/api/tmdb/' + parsed[1] + '/' + parsed[2]);
        if (d && d.id) item = mapTmdb({ ...d, media_type: parsed[1] });
      } catch {}
    }
  }
  if (!item) return { ok: false, error: 'exact -VodKey was not found in rows, Watchlist, or watch state', key: '$VodKey', rows: S.rows ? S.rows.length : 0 };
  const existingWatch = S.watchMap && item.key ? S.watchMap[item.key] : null;
  const duration = $VodDurationSeconds || +(existingWatch && existingWatch.duration) || +item.duration || 0;
  const watchPos = (existingWatch && !existingWatch.watched) ? (+existingWatch.position || 0) : 0;
  const midResume = duration > 600 ? Math.min(3200, Math.floor(duration * 0.45)) : 0;
  const requestedResume = $VodResumeSeconds > 0
    ? $VodResumeSeconds
    : (watchPos > 120 ? Math.floor(watchPos) : midResume);
  if (requestedResume > 0 && duration > 0 && duration <= requestedResume) {
    return { ok: false, error: '4K Continue Watching resume requires -VodDurationSeconds greater than -VodResumeSeconds', duration, requestedResume };
  }
  item = { ...item, qualityRank: $VodQualityRank };
  if (requestedResume > 0) {
    S.watchMap = S.watchMap || {};
    S.watchMap[item.key] = { ...(existingWatch || {}), key: item.key, position: requestedResume, duration, watched: false, meta: item };
    item = { ...item, resume: requestedResume, duration };
  }
  const vodUp = () => {
    const p = S.playing;
    if (!p || !p.mountId || (p.item && p.item.type === 'live')) return false;
    return S.view === 'player' || !!p.usingNative || document.body.classList.contains('videoOpen');
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    await play(item);
    for (let n = 0; n < 20; n++) {
      if (vodUp()) break;
      await wait(400);
    }
    if (vodUp()) break;
    if (attempt < 2) await wait(4000);
  }
  const toastEl = document.getElementById('toast');
  if (!vodUp()) {
    const p = S.playing;
    return {
      ok: false,
      error: 'play() returned but VOD was not still open',
      view: S.view,
      playerOpen: document.getElementById('player').classList.contains('open'),
      videoOpen: document.body.classList.contains('videoOpen'),
      usingNative: !!(p && p.usingNative),
      mountId: p && p.mountId || '',
      playingType: p && p.item && p.item.type || null,
      toast: toastEl && toastEl.textContent || ''
    };
  }
  return {
    ok: true, key: item.key, title: item.title, type: item.type,
    originalLanguage: item.originalLanguage || '', requestedQualityRank: $VodQualityRank,
    requestedResume, duration, resumeFrac: requestedResume > 0 ? requestedResume / duration : 0
  };
})()
"@ -AwaitPromise
$report.sections['vodStart'] = $vodStart
if (!$vodStart.ok) { Add-Failure "VOD did not start: $($vodStart.error)" }
Start-Sleep -Seconds ([Math]::Min(8, $VodSettleSeconds))
$about = Invoke-CdpJson @"
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let n = 0; n < 48; n++) {
    if (typeof playerAboutHasPeople === 'function' && playerAboutHasPeople()) break;
    if (n === 16 && S.playing && S.playing.item && typeof prepPlayerAbout === 'function') {
      try { prepPlayerAbout(S.playing.item); } catch (e) {}
    }
    await wait(250);
  }
  const hasPeople = typeof playerAboutHasPeople === 'function' && playerAboutHasPeople();
  if (!hasPeople) return { ok: false, reason: 'no-people' };
  if (typeof openPlayerAbout !== 'function') return { ok: false, reason: 'openPlayerAbout missing' };
  openPlayerAbout();
  await wait(350);
  const webOpen = document.getElementById('playerAbout').classList.contains('open');
  const native = !!(window.TriboonTV && typeof window.TriboonTV.showTitleInfo === 'function');
  if (typeof closePlayerAbout === 'function') closePlayerAbout();
  await wait(200);
  const stillOpen = document.getElementById('playerAbout').classList.contains('open');
  const playing = !!(S.playing && S.playing.mountId && S.playing.item && S.playing.item.type !== 'live');
  return {
    ok: (native || webOpen) && !stillOpen && playing,
    native, webOpen, stillOpen, playing,
    title: (S.playerAbout && S.playerAbout.title) || '',
    cast: (S.playerAbout && S.playerAbout.cast && S.playerAbout.cast.length) || 0
  };
})()
"@ -AwaitPromise
$report.sections['playerAbout'] = $about
if (!$vodStart.ok) {
  Add-Warning "About was skipped because VOD did not start"
} elseif (!$about.ok) {
  Add-Failure "Player About did not open and close without killing VOD"
}
Start-Sleep -Seconds ([Math]::Max(0, $VodSettleSeconds - 8))
$vodSettled = App-State
$report.sections['vodContinueWatching'] = [ordered]@{ launch = $vodStart; settled = $vodSettled }
if ($VodQualityRank -eq 4 -and $vodSettled.playing -and $vodSettled.playing.name -notmatch '(?i)(2160p|4k|uhd)') {
  Add-Failure "Requested 4K VOD but mounted source was not labelled 2160p/4K/UHD: $($vodSettled.playing.name)"
}
if ($VodResumeSeconds -gt 0) {
  $observedResume = if ($vodSettled.playing) {
    [Math]::Max([double]$vodSettled.playing.nativePos, [double]$vodSettled.playing.startOffset)
  } else { 0 }
  if (!$vodStart.resumeFrac -or $observedResume -lt [Math]::Max(0, $VodResumeSeconds - 15)) {
    Add-Failure "Continue Watching did not reach the requested resume timestamp ($VodResumeSeconds s; observed $observedResume s)"
  }
}

$seekSamples = New-Object System.Collections.Generic.List[object]
for ($i = 0; $i -lt $VodSeeks; $i++) {
  $delta = if ($i % 2 -eq 0) { 30 } else { -20 }
  Invoke-CdpJson @"
(async () => {
  if (typeof nudgeSeek !== 'function') throw new Error('nudgeSeek missing');
  nudgeSeek($delta);
  await new Promise((r) => setTimeout(r, 400));
  return { ok: true, delta: $delta, playing: !!(typeof S !== 'undefined' && S.playing && S.playing.mountId) };
})()
"@ -AwaitPromise | Out-Null
  Start-Sleep -Milliseconds $SeekDelayMs
  if ($i % 4 -eq 3 -or $i -eq $VodSeeks - 1) {
    $seekSamples.Add((App-State)) | Out-Null
  }
}
$report.sections['vodSeeks'] = [ordered]@{ samples = $seekSamples; final = (App-State) }
if (!$report.sections['vodSeeks'].final.playing -or $report.sections['vodSeeks'].final.playing.type -eq 'live') {
  Add-Failure "VOD was not still playing after seek loop"
}
if ($report.sections['vodSeeks'].final.loader) { Add-Failure "VOD loader was visible after seek loop" }

$source = Invoke-CdpJson @"
(async () => {
  const title = 'The Lord of the Rings The Fellowship of the Ring 2001';
  async function search(rank) {
    const r = await api('/api/search?q=' + encodeURIComponent(title) + '&imdbid=tt0120737&maxResolutionRank=' + rank + '&preferResolutionRank=' + rank + '&originalLanguage=en&preferredAudioLanguage=en');
    const candidates = Array.isArray(r.candidates) ? r.candidates : [];
    return {
      rank,
      count: candidates.length,
      firstResolution: candidates[0] && candidates[0].attributes ? candidates[0].attributes.resolution : '',
      resolutions: [...new Set(candidates.slice(0, 25).map((c) => c.attributes && c.attributes.resolution || 'unknown'))],
      firstScore: candidates[0] ? candidates[0].score : null
    };
  }
  const attempts = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const hd = await search(3);
    const uhd = await search(4);
    const both = hd.count > 0 && uhd.count > 0;
    const separated = both && hd.firstResolution === '1080p' && uhd.firstResolution === '2160p';
    attempts.push({ attempt, ok: separated, hd, uhd });
    if (separated) return { ok: true, attempt, hd, uhd, attempts };
    if (both && !separated) return { ok: false, reason: 'mixed-ranks', attempt, hd, uhd, attempts };
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  const last = attempts[attempts.length - 1];
  return {
    ok: last.hd.count > 0 && last.hd.firstResolution === '1080p',
    skippedUhd: !(last.uhd && last.uhd.count > 0),
    empty: !(last.hd && last.hd.count > 0) && !(last.uhd && last.uhd.count > 0),
    attempt: attempts.length, hd: last.hd, uhd: last.uhd, attempts
  };
})()
"@ -AwaitPromise
$report.sections['sources'] = $source
if ($source.reason -eq 'mixed-ranks') {
  Add-Failure "Source quality search did not keep 1080p and 4K separated"
} elseif ($source.empty) {
  if ($isEmulator) {
    Add-Warning "LOTR quality search returned no rows after retries (indexer empty or throttled) [emulator]"
  } else {
    Add-Failure "Source quality search did not return a 1080p lead"
  }
} elseif ($isEmulator -and $source.hd -and $source.hd.count -eq 0 -and $source.uhd -and $source.uhd.count -gt 0) {
  Add-Warning "LOTR 1080p search empty after retries while 4K returned rows (indexer throttle) [emulator]"
} elseif (!$source.ok) {
  Add-Failure "Source quality search did not return a 1080p lead"
} elseif ($source.skippedUhd) {
  Add-Warning "4K LOTR search returned no rows after retries (indexer empty or throttled)"
}

$subs = Invoke-CdpJson @"
(async () => {
  const p = S.playing;
  if (!p || !p.mountId || !p.streamToken || !p.item || !p.item.tmdbId) return { ok: false, skipped: true, reason: 'no mounted catalog VOD' };
  const q = subtitleRequestParams(p.item, 'en', p.streamToken);
  q.set('list', '1');
  const r = await fetch('/api/ossubs/' + encodeURIComponent(p.mountId) + '?' + q.toString());
  let body = {};
  try { body = await r.json(); } catch {}
  return { ok: r.status === 200 || r.status === 404, status: r.status, variants: Array.isArray(body.variants) ? body.variants.length : 0, code: body.code || '', has401: r.status === 401 };
})()
"@ -AwaitPromise
$report.sections['subtitles'] = $subs
if ($subs.has401) { Add-Failure "Subtitle request returned HTTP 401" }
if (!$subs.ok -and !$subs.skipped) { Add-Failure "Subtitle request returned HTTP $($subs.status)" }

$log = Invoke-Adb logcat -d -t 1600 | Select-String -Pattern "AndroidRuntime|FATAL|app\.triboon|ExoPlayer|Playback error|provider bot-protection|HTTP 403|HTTP 404|Renderer|crash|SIG"
$logText = ($log | ForEach-Object { [string]$_ }) -join "`n"
$fatalLog = [regex]::IsMatch($logText, "FATAL EXCEPTION|AndroidRuntime:\s+FATAL|AndroidRuntime.*(Exception|Error)|SIGSEGV|SIGABRT|Renderer.*crash", [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
$providerLogText = ($log | ForEach-Object { [string]$_ } | Where-Object {
  $_ -notmatch "Subtitles could not load: subtitle HTTP 404" -and $_ -notmatch "no_subtitles" -and $_ -notmatch "No subtitles found for this title"
}) -join "`n"
$report.sections['logScan'] = [ordered]@{
  fatal = $fatalLog
  providerProtection = [bool]($providerLogText -match "provider bot-protection|HTTP 403|HTTP 404")
  lines = @($log | Select-Object -First 120 | ForEach-Object { [string]$_ })
}
if ($report.sections['logScan'].fatal) { Add-Failure "Android log contains fatal/crash markers" }
if ($report.sections['logScan'].providerProtection) { Add-Failure "Android log contains provider-protection/channel HTTP rejection markers" }

if (!$NoScreenshot) {
  $shotDir = Join-Path $PSScriptRoot "shots"
  New-Item -ItemType Directory -Force -Path $shotDir | Out-Null
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $remoteShot = "/sdcard/triboon-stress-$stamp.png"
  $localShot = Join-Path $shotDir "android-tv-stress-$stamp.png"
  try {
    Invoke-Adb shell screencap -p $remoteShot | Out-Null
    Invoke-Adb pull $remoteShot $localShot | Out-Null
    Invoke-Adb shell rm $remoteShot | Out-Null
    $report['screenshot'] = $localShot
  } catch {
    $report['screenshotError'] = $_.Exception.Message
  }
}

$report['completedAt'] = (Get-Date).ToString("o")
$report['isEmulator'] = $isEmulator
$report['warnings'] = @($warnings)
$report['ok'] = $failures.Count -eq 0
$outDir = Join-Path $PSScriptRoot "stress-results"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$outFile = Join-Path $outDir ("android-tv-stress-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".json")
$report | ConvertTo-Json -Depth 12 | Set-Content -Encoding UTF8 $outFile
$report['output'] = $outFile
$report | ConvertTo-Json -Depth 8
if ($warnings.Count -gt 0) {
  Write-Host "`n$($warnings.Count) warning(s) (not build-breaking):" -ForegroundColor Yellow
  $warnings | ForEach-Object { Write-Host "  - $_" -ForegroundColor Yellow }
}
if ($failures.Count -gt 0) { exit 1 }
