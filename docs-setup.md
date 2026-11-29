# Triboon Setup Guide

Paste keys in **Settings**. They stay on your server.

After installing (Unraid, Docker, or the Windows server installer), open
`http://<your-server>:7777`, create the owner account, then add the services
below. Credentials are encrypted in the data folder. They are not in the GitHub
repo and not in the public Docker image. Secret values are not returned to
playback clients.

Complete that first-owner step only from a trusted LAN. Until an owner exists,
the first successful setup request creates the owner account, so do not expose
port `7777` through a public reverse proxy or router port-forward until setup is
complete.

**You only need three things to press Play:** a TMDB key (free), a usenet
provider (paid), and one indexer. Everything else — subtitles, Trakt, Live TV,
music — is optional and can be added anytime.

| Service | Cost | Needed for |
|---|---|---|
| TMDB | **Free** | Posters, metadata, seasons/episodes (required) |
| Usenet provider | **Paid** | The actual streaming source (required) |
| Indexer | Free tier / paid | Finding NZBs by title (required) |
| Wyzie subtitles | Free tier / paid | Online subtitles (API key required) |
| OpenSubtitles | Free tier | Better subtitle matching (optional) |
| Trakt | **Free** | Watch-history sync + scrobbling (optional) |
| IPTV / Live TV | Your own | Live channels (optional) |
| YouTube Music | **Free** (optional Google OAuth or cookies) | Music search, radio, playlists & likes (optional) |
| Audiobooks | **Free** classics built-in (+ Usenet for Audible catalog) | Audible charts + LibriVox / Internet Archive (optional) |

---

## 1. TMDB — metadata & artwork (required, free)

1. Create a free account: <https://www.themoviedb.org/signup>
2. Open **Settings → API**: <https://www.themoviedb.org/settings/api>
3. Request an API key — choose **Developer**, accept the terms (personal /
   non-commercial use is fine). Approval is instant.
4. Copy the **API Key (v3 auth)**.
5. In Triboon: **Settings → TMDB** → paste the key → Save. Triboon validates the
   key when you save it, so a wrong key is rejected immediately.

## 2. Usenet provider — the streaming source (required, paid)

Triboon streams directly from your usenet provider over NNTP. This is the one
part that isn't free — usenet access is a subscription (often a few dollars a
month; many providers sell cheap one-time **block accounts** or offer trials).

Well-known providers: **Newshosting**, **Eweka**, **Frugal Usenet**,
**Easynews**, **UsenetExpress** (and its resellers). Pick one with good
retention and enough connections for your plan.

You'll need: **host** (e.g. `news.provider.com`), **port** (`563` for SSL, `119`
plain — use SSL), **username**, **password**, and your plan's **max
connections**.

In Triboon: **Settings → Usenet** → add the provider → Save. You can add more
than one provider; Triboon combines their capacity. Tick **Backup only** on a
block or spare account so it is used only when every primary account fails.

## 3. Indexer — finds NZBs by title (required)

Triboon searches **Newznab-compatible** indexers. Two approaches:

- **Direct indexers** (each has its own account + API key): e.g.
  **NZBGeek** (<https://nzbgeek.info>), **NZBFinder**, **DrunkenSlug**, **abNZB**.
  Some have a free tier with a daily API-hit limit; paid lifts it. Copy the
  **API URL** and **API key** from the indexer's profile/account page.
- **Aggregators** (manage many indexers behind one URL): self-host
  **Prowlarr** (<https://prowlarr.com>) or
  **NZBHydra2** (<https://github.com/theotherp/nzbhydra2>), then point Triboon at
  its single Newznab endpoint.

In Triboon: **Settings → Indexers** → add (name, Newznab API URL, API key) →
Test. Add several for better coverage.

## 4. Subtitles (optional, free tiers available)

- **Wyzie** is Triboon's default online subtitle provider and requires a
  server-side API key. Read the
  [official API-key guide](https://docs.wyzie.io/subs/usage/api-keys), then
  [redeem a free key](https://store.wyzie.io/redeem). The free tier currently
  includes **1,000 requests per UTC day**; paid tiers cover heavier use. In
  Triboon, open **Settings → Subtitles**, paste the Wyzie key, and save it. A
  key saved through the dashboard is encrypted at rest, used only by the
  server, and never returned to playback clients.
- **OpenSubtitles** (optional) adds hash-based exact-sync matching:
  1. Create an account: <https://www.opensubtitles.com>
  2. Get a free API key (register a consumer/app):
     <https://www.opensubtitles.com/en/consumers>
  3. In Triboon: **Settings → Subtitles** → enter **API key + username +
     password**.
  - **Important:** the *username* is your opensubtitles.com **display name**
    (the short name on your profile), **not your email**. Entering the email is
    the #1 cause of "login failed".
  - The API key alone only *searches*; **downloads require the username +
    password login**. You can also choose the source priority (Wyzie-first is
    the default).

## 5. Trakt — watch-history sync (optional, free)

1. Sign in: <https://trakt.tv>
2. Follow Trakt's current **Create an App** guide:
   <https://docs.trakt.tv/docs/create-an-app>
   - For the **Redirect URI**, use the value Triboon shows on its Trakt settings
     page (or `urn:ietf:wg:oauth:2.0:oob`).
3. Copy the **Client ID** and **Client Secret**.
4. In Triboon: **Settings → Trakt** → paste them → **Link account** (a quick
   OAuth approval). Your history then syncs both ways.

## 6. Live TV / IPTV (optional — bring your own)

Triboon plays IPTV playlists you already have; it does **not** provide channels.

- Add an **M3U** playlist URL, or an **Xtream** host + username + password.
- Optional **XMLTV** guide URL for the program guide (EPG).
- Legal, free sources: the **iptv-org** public/FAST channel lists
  (<https://github.com/iptv-org/iptv>), or an **HDHomeRun** network tuner for
  over-the-air (OTA) local channels.

In Triboon: **Settings → Live TV** → add a source.

## 7. Music (optional — YouTube Music)

YouTube Music audio playback runs directly inside Triboon's player via `yt-dlp`;
public search, charts, and radio work immediately without linking an account.
To unlock your **Liked Music**, personal **playlists**, and Like/Unlike sync,
Triboon supports **two clean sign-in methods** — you can use either one (or both):

### Option A — Sign in with Google (Recommended for TVs & families; auto-refreshes)

1. Open [Google Cloud Console](https://console.cloud.google.com/), create a free
   project, and enable **YouTube Data API v3**.
2. Open **APIs & Services → OAuth consent screen**, pick **External**, fill in
   an app name and email, and add your family Gmail addresses under **Test
   users** (up to 100 users — no Google review required).
3. Open **Credentials → + Create Credentials → OAuth client ID** and choose
   **TVs and Limited Input devices** as the application type.
4. Copy the **Client ID** and **Client Secret** into Triboon under
   **Settings → Integrations → YouTube Music · Google Sign-In**.
5. Any user can now open **Preferences → Connections → YouTube Music**, click
   **Sign in with Google**, and approve the short code at `google.com/device`
   from their phone. Tokens auto-refresh in the background and never expire like
   browser cookies.

### Option B — Long-Lived Browser Session (No Google Cloud needed + unlocks "For You" mixes)

Exporting cookies from your normal everyday Chrome/Edge window expires in 1–2
days because Google rotates active browser sessions. Use an **Incognito /
Private window** instead so the session lasts **6–12 months**:

1. Open a fresh **Incognito / Private window** and sign in at
   `https://music.youtube.com`.
2. Export a YouTube-only `cookies.txt` file **or** copy any `music.youtube.com`
   request from DevTools (**Request Headers**, **Copy as cURL**, or
   `ytmusicapi` `browser.json`).
3. **Close the Incognito window without clicking Sign Out.**
4. In Triboon (**Preferences → Connections → YouTube Music**), upload the file
   or paste the headers/cURL/JSON — Triboon auto-converts and encrypts it per
   user. Use **Test connection** anytime to verify health.

Treat exported sessions and OAuth secrets like passwords and never share them.

## 8. Audiobooks (optional — built-in Free Classics + Audible catalog)

- **Free Classics (LibriVox & Internet Archive):** Works out of the box with no
  API keys — browse and stream public-domain audiobooks directly from the
  **Audiobooks** page.
- **Full Audible charts & search:** Uses your existing Usenet provider and
  Newznab indexers (category `3030`) with chapter resume, playback speed memory,
  sleep timer, and automatic fallback to Free Classics when a classic title is
  not on Usenet.
- **Access control:** Admins can toggle Audiobooks on/off or restrict it to
  selected household accounts under **Settings → Rules → Audiobooks**.

---

## Fastest path

1. Paste your **TMDB** key.
2. Add your **usenet provider**.
3. Add one **indexer** and test it.
4. Search a title and press **Play**.

Add subtitles, Trakt, Live TV, and music whenever you like — none of them block
playback. Credentials saved through Triboon are encrypted at rest in the data
folder and secret values are not returned to clients. Keep API keys, provider
passwords, playlist URLs, and exported YouTube sessions private.
