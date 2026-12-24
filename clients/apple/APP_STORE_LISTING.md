# Apple App Store & TestFlight Listing Guide — Triboon (iPhone, iPad & Apple TV)

Triboon ships native Swift / SwiftUI clients for **iPhone & iPad** (`app.triboon.ios`) and **Apple TV** (`app.triboon.appletv`, with embedded Top Shelf extension `app.triboon.appletv.topshelf`).

## App Store Connect Listing Copy (Ready to Paste)

- **App Name**: `Triboon`
- **Subtitle** (max 30 chars): `Personal Media Server Player`
- **Category**: `Entertainment` (Secondary: `Utilities`)
- **Privacy Policy URL**: `https://triboon.tv/privacy`
- **Support URL**: `https://triboon.tv/support`
- **Marketing URL**: `https://triboon.tv`
- **Description**:
  ```text
  Triboon is the official player for connecting to your own self-hosted Triboon personal media server on iPhone, iPad, and Apple TV.

  IMPORTANT: Triboon is a player/client for your own self-hosted Triboon server. It does not host, provide, or include any media, movies, shows, or live channels. You must run your own Triboon server and connect using your server address.

  Key Features:
  • Native AVPlayer hardware Direct Play, AirPlay, and Picture-in-Picture across iPhone, iPad, and Apple TV
  • Fast 6-digit Quick Connect sign-in for Apple TV plus multi-profile support with PIN locks and Kids mode
  • Synced Continue Watching, Resume, Up Next episode playback, and Watchlist across all your devices
  • Embedded and sidecar Subtitles / CC with Small, Medium, and Large sizing plus multi-track audio switching
  • Personal Music and Audiobooks with chapter navigation and lock-screen media controls
  • Apple TV Home Screen Top Shelf and Siri Voice Search
  • Zero ads, zero tracking, and zero third-party analytics — connects directly to your own server
  ```

## Store-Safe "What's New" Release Notes Template
Use only UI, Direct Play, performance, subtitles/CC, remote navigation, Resume/Continue Watching, AirPlay/PiP, and stability notes:
```text
• Improved hardware Direct Play startup and smooth seeking across iPhone, iPad, and Apple TV
• Enhanced Subtitles / CC sizing and audio track selection inside the player
• Improved Apple TV Siri Remote navigation, focus restoration, and Top Shelf integration
• Faster Resume, Continue Watching, and Next Episode playback transitions
• General performance and stability improvements
```

## Screenshot & App Review Hygiene
- **Screenshots:** Capture ONLY copyright-free / Public Domain titles (*Big Buck Bunny*, *Elephants Dream*, *Sintel*, *Tears of Steel*, *Sherlock Holmes 1954*) — never commercial movie posters, studio TV artwork, or cable channel logos.
- **Reviewer Account:** Provide the non-admin `reviewer@triboon.tv` account (`role: 'user'`) on the copyright-free store demo server (`TRIBOON_STORE_DEMO=1`). Never provide an admin account.
- **Plain http (`NSAllowsArbitraryLoads`):** If App Review asks, answer: "Triboon connects only to a media server that the user runs at home. Many of these servers have no domain name or certificate. The app tries https first and asks the user before it connects to an http server outside the home network." The key must stay alone in `NSAppTransportSecurity`: any other `NSAllows…` key there makes iOS and tvOS ignore it.
- **Export Compliance:** `ITSAppUsesNonExemptEncryption = false` is set in both `Info.plist` files.
