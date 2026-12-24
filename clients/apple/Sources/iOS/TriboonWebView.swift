import SwiftUI
import TriboonCore
import WebKit

/// Breaks the strong retain cycle between WKUserContentController and WKScriptMessageHandler.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

struct TriboonWebView: UIViewRepresentable {
    let session: IOSSessionController
    let serverOrigin: String

    private static let cachedBridgeSource: String? = {
        guard let bridgeURL = Bundle.main.url(forResource: "bridge", withExtension: "js") else { return nil }
        return try? String(contentsOf: bridgeURL, encoding: .utf8)
    }()

    func makeCoordinator() -> Coordinator {
        Coordinator(session: session, serverOrigin: serverOrigin)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.allowsAirPlayForMediaPlayback = true
        config.allowsPictureInPictureMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.applicationNameForUserAgent = "TriboonIOS/\(session.appVersionString)"

        let controller = WKUserContentController()
        controller.add(WeakScriptMessageHandler(context.coordinator), name: "triboonBridge")
        if let initScript = makeBridgeInitScript(
            savedOrigin: serverOrigin,
            versionName: session.appVersionString,
            versionCode: session.buildNumberInt
        ) {
            let userScript = WKUserScript(source: initScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            controller.addUserScript(userScript)
        }
        config.userContentController = controller

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 11 / 255, green: 8 / 255, blue: 18 / 255, alpha: 1)
        webView.scrollView.backgroundColor = webView.backgroundColor
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator

        session.evaluateJS = { [weak webView] script in
            DispatchQueue.main.async {
                webView?.evaluateJavaScript(script, completionHandler: nil)
            }
        }

        if let url = URL(string: serverOrigin) {
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        uiView.stopLoading()
        uiView.pauseAllMediaPlayback(completionHandler: nil)
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "triboonBridge")
        uiView.configuration.userContentController.removeAllUserScripts()
        uiView.navigationDelegate = nil
        uiView.uiDelegate = nil
        coordinator.detachSession()
    }

    private func makeBridgeInitScript(savedOrigin: String, versionName: String, versionCode: Int) -> String? {
        guard let bridgeSource = Self.cachedBridgeSource else { return nil }
        let isTablet = UIDevice.current.userInterfaceIdiom == .pad
        let supportsHDR = UIScreen.main.potentialEDRHeadroom > 1.0
        let bootstrap: [String: Any] = [
            "chromeVersion": 4,
            "playbackCaps": [
                "native": true,
                "deviceClass": isTablet ? "ipad" : "iphone",
                "model": isTablet ? "iPad" : "iPhone",
                "player": "avplayer",
                "source": "avplayer",
                "mkv": false,
                "mp4": true,
                "h264": true,
                "hevc": true,
                "vp9": false,
                "mpeg2": false,
                "av1": false,
                "dovi": supportsHDR,
                "aac": true,
                "ac3": true,
                "eac3": true,
                "dts": false,
                "truehd": false,
                "hls": true,
                "airplay": true,
                "fileSubtitlesSide": true,
            ],
            "appVersion": [
                "versionName": versionName,
                "versionCode": versionCode,
                "tv": false,
                "tablet": isTablet,
                "platform": "ios",
            ],
        ]
        guard let originJSON = jsonLiteral(savedOrigin),
              let bootstrapData = try? JSONSerialization.data(withJSONObject: bootstrap),
              let bootstrapJSON = String(data: bootstrapData, encoding: .utf8)
        else {
            return nil
        }
        return """
        (function(){
          if (location.origin !== \(originJSON)) return;
          Object.defineProperty(window, '__TRIBOON_APPLE_BOOTSTRAP__', {
            value: Object.freeze(\(bootstrapJSON)),
            configurable: false,
            writable: false
          });
          \(bridgeSource)
        })();
        """
    }

    private func jsonLiteral(_ string: String) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: [string]),
              let raw = String(data: data, encoding: .utf8),
              raw.count >= 2
        else { return nil }
        return String(raw.dropFirst().dropLast())
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        private weak var session: IOSSessionController?
        private let serverOrigin: String
        private static let decoder = JSONDecoder()

        init(session: IOSSessionController, serverOrigin: String) {
            self.session = session
            self.serverOrigin = serverOrigin
        }

        func detachSession() {
            MainActor.assumeIsolated {
                session?.evaluateJS = nil
            }
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "triboonBridge", message.frameInfo.isMainFrame else { return }
            let sec = message.frameInfo.securityOrigin
            let callerOrigin = TriboonServerURL.canonicalOrigin(
                scheme: sec.protocol.lowercased(),
                host: sec.host.lowercased(),
                port: sec.port == 0 ? nil : sec.port
            )
            guard callerOrigin == serverOrigin else { return }
            guard let body = message.body as? [String: Any],
                  let command = body["command"] as? String
            else { return }
            let payloadDict = body["payload"] as? [String: Any] ?? [:]

            MainActor.assumeIsolated {
                guard let session else { return }
                switch command {
                case "change_server":
                    session.changeServer()
                case "play_vod":
                    if let data = try? JSONSerialization.data(withJSONObject: payloadDict),
                       let vod = try? Self.decoder.decode(BridgeVodPayload.self, from: data) {
                        session.startVodPlayback(vod)
                    }
                case "play_live":
                    if let data = try? JSONSerialization.data(withJSONObject: payloadDict),
                       let live = try? Self.decoder.decode(BridgeLivePayload.self, from: data) {
                        session.startLivePlayback(live)
                    }
                case "control":
                    let action = payloadDict["action"] as? String ?? ""
                    let args = payloadDict["payload"] as? [String: Any] ?? [:]
                    session.handleControl(action: action, payload: args)
                case "player_toast":
                    if let token = payloadDict["playbackToken"] as? Int,
                       token > 0, session.activePlayback?.playbackToken != token { return }
                    let msg = payloadDict["message"] as? String ?? ""
                    session.showPlayerToast(msg)
                case "live_fav":
                    session.liveFavorite = (payloadDict["on"] as? Bool) ?? false
                case "live_epg":
                    if let raw = payloadDict["programmes"],
                       let data = try? JSONSerialization.data(withJSONObject: raw),
                       let progs = try? Self.decoder.decode([IPTVProgramme].self, from: data) {
                        session.liveEpgProgrammes = progs
                    }
                case "subtitle_choices":
                    if let raw = payloadDict["choices"],
                       let data = try? JSONSerialization.data(withJSONObject: raw),
                       let list = try? Self.decoder.decode([BridgeSubtitleChoice].self, from: data) {
                        session.subtitleChoices = list
                    }
                case "active_subtitle":
                    let rel = payloadDict["subtitleRel"] as? String ?? ""
                    let urlStr = payloadDict["subtitleUrl"] as? String ?? ""
                    let shift = (payloadDict["subtitleShift"] as? NSNumber)?.doubleValue
                    session.applyActiveSubtitle(rel: rel, urlString: urlStr, shift: shift)
                case "audio_choices":
                    if let raw = payloadDict["choices"],
                       let data = try? JSONSerialization.data(withJSONObject: raw),
                       let list = try? Self.decoder.decode([BridgeAudioChoice].self, from: data) {
                        session.audioChoices = list
                    }
                    if let rawV = payloadDict["otherVersions"],
                       let dataV = try? JSONSerialization.data(withJSONObject: rawV),
                       let vers = try? Self.decoder.decode([BridgeVersionChoice].self, from: dataV),
                       !vers.isEmpty {
                        session.otherVersions = vers
                    }
                case "other_versions":
                    if let raw = payloadDict["choices"],
                       let data = try? JSONSerialization.data(withJSONObject: raw),
                       let list = try? Self.decoder.decode([BridgeVersionChoice].self, from: data) {
                        session.otherVersions = list
                    }
                case "episode_choices":
                    if let raw = payloadDict["episodes"],
                       let data = try? JSONSerialization.data(withJSONObject: raw),
                       let list = try? Self.decoder.decode([BridgeEpisodeChoice].self, from: data) {
                        session.episodeChoices = list.filter { $0.index >= 0 }
                        if let hasNext = payloadDict["hasNext"] as? Bool {
                            session.hasNextEpisode = hasNext
                        }
                    }
                case "video_duration":
                    if let dur = payloadDict["duration"] as? Double, dur > 1 {
                        session.playback.overrideExpectedDuration(dur)
                    }
                case "up_next":
                    if let data = try? JSONSerialization.data(withJSONObject: payloadDict),
                       let state = try? Self.decoder.decode(BridgeUpNextState.self, from: data) {
                        session.setUpNext(state)
                    }
                case "up_next_hide":
                    session.setUpNext(nil)
                case "skip_segments":
                    if let raw = payloadDict["segments"],
                       let data = try? JSONSerialization.data(withJSONObject: raw),
                       let list = try? Self.decoder.decode([SkipSegment].self, from: data) {
                        session.setSkipSegments(list)
                    } else {
                        session.setSkipSegments([])
                    }
                case "music_session":
                    if let data = try? JSONSerialization.data(withJSONObject: payloadDict),
                       let ms = try? Self.decoder.decode(BridgeMusicSessionPayload.self, from: data) {
                        session.updateMusicSession(ms)
                    }
                case "music_stop":
                    session.stopMusicSession()
                case "start_voice":
                    session.startVoiceSearch()
                case "stop_voice":
                    session.stopVoiceSearch()
                default:
                    break
                }
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            if navigationAction.targetFrame?.isMainFrame == false {
                if url.absoluteString == "about:blank" {
                    decisionHandler(.allow)
                    return
                }
                if let frameOrigin = try? TriboonServerURL.origin(fromPageURL: url.absoluteString),
                   frameOrigin == serverOrigin {
                    decisionHandler(.allow)
                    return
                }
                decisionHandler(.cancel)
                return
            }
            if let pageOrigin = try? TriboonServerURL.origin(fromPageURL: url.absoluteString),
               pageOrigin == serverOrigin {
                decisionHandler(.allow)
                return
            }
            if navigationAction.navigationType == .linkActivated,
               (url.scheme == "http" || url.scheme == "https") {
                UIApplication.shared.open(url)
            }
            decisionHandler(.cancel)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationResponse: WKNavigationResponse,
            decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
        ) {
            // A proxy's 502 or 404 page is not Triboon.
            if navigationResponse.isForMainFrame,
               let status = (navigationResponse.response as? HTTPURLResponse)?.statusCode,
               TriboonConnection.serverIsAway(status) {
                decisionHandler(.cancel)
                MainActor.assumeIsolated {
                    session?.pageFailed(status: status)
                }
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            MainActor.assumeIsolated {
                session?.pageBegan()
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            MainActor.assumeIsolated {
                session?.pageOpened()
                session?.flushPendingDeepLink()
            }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            let ns = error as NSError
            if ns.code == NSURLErrorCancelled { return }
            // 102: this app refused the page itself, in the response check above.
            if ns.domain == "WebKitErrorDomain" && ns.code == 102 { return }
            MainActor.assumeIsolated {
                session?.pageFailed(status: 0)
            }
        }

        /// The server went away in the middle of sending the page.
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            if (error as NSError).code == NSURLErrorCancelled { return }
            MainActor.assumeIsolated {
                session?.pageFailed(status: 0)
            }
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url,
               url.scheme == "http" || url.scheme == "https" {
                UIApplication.shared.open(url)
            }
            return nil
        }
    }
}
