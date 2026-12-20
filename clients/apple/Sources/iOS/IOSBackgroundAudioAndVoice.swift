import AVFoundation
import Foundation
import MediaPlayer
import Speech
import TriboonCore
import UIKit

/// Native iOS background audio & Lock Screen / Control Center session for Triboon Music & Audiobooks.
/// Keeps WKWebView `<audio>` alive when the screen locks or app backgrounds and routes remote transport
/// actions (play, pause, next/prev track or chapter, ±30s skip, scrubber seek) back to `web/index.html`.
@MainActor
final class IOSMediaSessionController {
    private var commandsInstalled = false
    private var isActive = false
    private var lastArtworkURLString: String?
    private var cachedArtwork: MPMediaItemArtwork?
    private var artworkTask: Task<Void, Never>?
    private var transportHandler: ((String) -> Void)?
    private var seekHandler: ((Double) -> Void)?

    func configure(onTransport: @escaping (String) -> Void, onSeek: @escaping (Double) -> Void) {
        self.transportHandler = onTransport
        self.seekHandler = onSeek
    }

    func update(_ payload: BridgeMusicSessionPayload, baseOrigin: String) {
        activateAudioSessionIfNeeded()
        installRemoteCommandsIfNeeded()

        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPMediaItemPropertyTitle] = payload.title?.isEmpty == false ? payload.title! : "Triboon"
        info[MPMediaItemPropertyArtist] = payload.artist ?? ""
        if let album = payload.album, !album.isEmpty {
            info[MPMediaItemPropertyAlbumTitle] = album
        } else {
            info.removeValue(forKey: MPMediaItemPropertyAlbumTitle)
        }
        if let dur = payload.duration, dur > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = dur
        }
        if let pos = payload.position, pos >= 0 {
            info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = pos
        }
        let rate = payload.playing ? max(0.5, min(3.0, payload.speed ?? 1.0)) : 0.0
        info[MPNowPlayingInfoPropertyPlaybackRate] = rate
        info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = max(0.5, min(3.0, payload.speed ?? 1.0))
        if let cachedArtwork {
            info[MPMediaItemPropertyArtwork] = cachedArtwork
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = payload.playing ? .playing : .paused

        let rawArt = (payload.artwork ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if rawArt.isEmpty {
            lastArtworkURLString = nil
            cachedArtwork = nil
            artworkTask?.cancel()
            artworkTask = nil
        } else if rawArt != lastArtworkURLString,
                  let artURL = TriboonServerURL.sanitizeMediaURL(rawArt, baseOrigin: baseOrigin, requireSameOrigin: false) {
            lastArtworkURLString = rawArt
            loadArtwork(from: artURL, expectedKey: rawArt)
        }
    }

    func stop() {
        artworkTask?.cancel()
        artworkTask = nil
        lastArtworkURLString = nil
        cachedArtwork = nil
        removeRemoteCommands()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
        if isActive {
            isActive = false
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    func invalidateAudioSession() {
        isActive = false
    }

    private func activateAudioSessionIfNeeded() {
        let session = AVAudioSession.sharedInstance()
        guard !isActive || session.category != .playback else { return }
        do {
            try session.setCategory(.playback, mode: .default, options: [.allowAirPlay, .allowBluetoothA2DP])
            try session.setActive(true)
            isActive = true
        } catch {
            // Non-fatal on Simulator.
        }
    }

    private func loadArtwork(from url: URL, expectedKey: String) {
        artworkTask?.cancel()
        artworkTask = Task.detached(priority: .utility) { [weak self] in
            var req = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 10)
            req.setValue("image/*", forHTTPHeaderField: "Accept")
            guard let (data, resp) = try? await URLSession.shared.data(for: req),
                  !Task.isCancelled,
                  let http = resp as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode),
                  data.count <= 4 * 1024 * 1024,
                  let image = UIImage(data: data)
            else { return }
            let artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
            await MainActor.run { [weak self] in
                guard let self, !Task.isCancelled, self.lastArtworkURLString == expectedKey else { return }
                self.cachedArtwork = artwork
                var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
                info[MPMediaItemPropertyArtwork] = artwork
                MPNowPlayingInfoCenter.default().nowPlayingInfo = info
            }
        }
    }

    private func installRemoteCommandsIfNeeded() {
        guard !commandsInstalled else { return }
        commandsInstalled = true
        let cc = MPRemoteCommandCenter.shared()
        cc.playCommand.isEnabled = true
        cc.playCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.transportHandler?("play") }
            return .success
        }
        cc.pauseCommand.isEnabled = true
        cc.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.transportHandler?("pause") }
            return .success
        }
        cc.togglePlayPauseCommand.isEnabled = true
        cc.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.transportHandler?("toggle") }
            return .success
        }
        cc.nextTrackCommand.isEnabled = true
        cc.nextTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.transportHandler?("next") }
            return .success
        }
        cc.previousTrackCommand.isEnabled = true
        cc.previousTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.transportHandler?("prev") }
            return .success
        }
        cc.skipForwardCommand.isEnabled = true
        cc.skipForwardCommand.preferredIntervals = [30]
        cc.skipForwardCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.transportHandler?("fast_forward") }
            return .success
        }
        cc.skipBackwardCommand.isEnabled = true
        cc.skipBackwardCommand.preferredIntervals = [30]
        cc.skipBackwardCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.transportHandler?("rewind") }
            return .success
        }
        cc.changePlaybackPositionCommand.isEnabled = true
        cc.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let posEvent = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            let targetSec = max(0, posEvent.positionTime)
            Task { @MainActor in self?.seekHandler?(targetSec) }
            return .success
        }
    }

    private func removeRemoteCommands() {
        guard commandsInstalled else { return }
        commandsInstalled = false
        let cc = MPRemoteCommandCenter.shared()
        cc.playCommand.removeTarget(nil)
        cc.pauseCommand.removeTarget(nil)
        cc.togglePlayPauseCommand.removeTarget(nil)
        cc.nextTrackCommand.removeTarget(nil)
        cc.previousTrackCommand.removeTarget(nil)
        cc.skipForwardCommand.removeTarget(nil)
        cc.skipBackwardCommand.removeTarget(nil)
        cc.changePlaybackPositionCommand.removeTarget(nil)
    }

    deinit {
        artworkTask?.cancel()
    }
}

/// Native iOS Voice Search using Apple's Speech framework (`SFSpeechRecognizer` + `AVAudioEngine`).
/// Strictly bounded (10s max, 1.6s silence auto-commit) with full audio-tap & task cleanup on every exit path.
@MainActor
final class IOSVoiceSearchController {
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var silenceTask: Task<Void, Never>?
    private var maxCapTask: Task<Void, Never>?
    private var latestTranscript: String = ""
    private var completion: ((String) -> Void)?
    private var isListening = false
    private var sessionGen: Int = 0

    func start(onComplete: @escaping (String) -> Void) {
        stop(deliverResult: false)
        sessionGen += 1
        let gen = sessionGen
        completion = onComplete
        latestTranscript = ""

        SFSpeechRecognizer.requestAuthorization { [weak self] authStatus in
            Task { @MainActor [weak self] in
                guard let self, self.sessionGen == gen else { return }
                guard authStatus == .authorized else {
                    self.finish(with: "")
                    return
                }
                AVAudioApplication.requestRecordPermission { [weak self] granted in
                    Task { @MainActor [weak self] in
                        guard let self, self.sessionGen == gen else { return }
                        guard granted else {
                            self.finish(with: "")
                            return
                        }
                        self.beginCapture()
                    }
                }
            }
        }
    }

    func stop(deliverResult: Bool = true) {
        sessionGen += 1
        if deliverResult && isListening {
            finish(with: latestTranscript)
            return
        }
        cleanup()
        completion = nil
    }

    private func beginCapture() {
        guard let recognizer = SFSpeechRecognizer(locale: Locale.current), recognizer.isAvailable else {
            finish(with: "")
            return
        }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .measurement, options: [.duckOthers])
            try session.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            finish(with: "")
            return
        }

        let engine = AVAudioEngine()
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0 && format.channelCount > 0 else {
            finish(with: "")
            return
        }
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            finish(with: "")
            return
        }

        self.audioEngine = engine
        self.recognitionRequest = request
        self.isListening = true

        // Hard 10-second cap so the microphone can never stay hot indefinitely.
        maxCapTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard let self, !Task.isCancelled, self.isListening else { return }
            self.finish(with: self.latestTranscript)
        }

        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor [weak self] in
                guard let self, self.isListening else { return }
                if let result {
                    self.latestTranscript = result.bestTranscription.formattedString
                    if result.isFinal {
                        self.finish(with: self.latestTranscript)
                        return
                    }
                    self.silenceTask?.cancel()
                    self.silenceTask = Task { @MainActor [weak self] in
                        try? await Task.sleep(nanoseconds: 1_600_000_000)
                        guard let self, !Task.isCancelled, self.isListening else { return }
                        self.finish(with: self.latestTranscript)
                    }
                }
                if error != nil {
                    self.finish(with: self.latestTranscript)
                }
            }
        }
    }

    private func finish(with text: String) {
        let cb = completion
        completion = nil
        cleanup()
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        cb?(cleaned)
    }

    private func cleanup() {
        isListening = false
        silenceTask?.cancel()
        silenceTask = nil
        maxCapTask?.cancel()
        maxCapTask = nil
        if let engine = audioEngine {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
            audioEngine = nil
        }
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [.allowAirPlay, .allowBluetoothA2DP])
    }

    deinit {
        silenceTask?.cancel()
        maxCapTask?.cancel()
        recognitionTask?.cancel()
    }
}
