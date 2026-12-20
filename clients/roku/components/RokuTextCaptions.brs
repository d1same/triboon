' Some Roku native caption fonts render Persian and Arabic as boxes.
' Use the channel font only for the selected Triboon text track.
function needsRtlCaptions(track as Object) as Boolean
    if track.Language = invalid then return false
    lang = LCase(track.Language.ToStr()).Replace("_", "-").Split("-")[0]
    return lang = "fas" or lang = "fa" or lang = "per" or lang = "ara" or lang = "ar" or lang = "urd" or lang = "ur"
end function

sub clearRtlCaptions()
    if m.rtlTrack = invalid then return
    if m.rtlTrack.task <> invalid
        m.rtlTrack.task.unobserveField("result")
        m.rtlTrack.task.cancelled = true
        m.rtlTrack.task.control = "stop"
    end if
    m.rtlTrack = invalid
    m.rtlCaption.visible = false
    m.rtlText.text = ""
    m.videoPlayer.suppressCaptions = false
    m.videoPlayer.notificationInterval = 0.5
end sub

sub startRtlCaptions(track as Object)
    task = CreateObject("roSGNode", "TriboonCaptionTask")
    task.serverOrigin = m.serverUrl
    ' Use the original file. The player position is rebased once below.
    task.url = track.TrackBaseUrl
    m.rtlTrack = {task: task, seq: m.activePlaySeq, cues: [], current: -1, device: CreateObject("roDeviceInfo")}
    task.observeField("result", "onRtlCaptionResult")
    m.videoPlayer.suppressCaptions = true
    m.playerStatus.text = "Loading subtitles..."
    task.control = "run"
    showPlayerHud()
end sub

sub onRtlCaptionResult(event as Object)
    state = m.rtlTrack
    if state = invalid or state.task = invalid or state.seq <> m.activePlaySeq then return
    if not state.task.isSameNode(event.getRoSGNode()) then return
    result = event.getData()
    state.task.unobserveField("result")
    state.task = invalid
    if result = invalid or result.ok <> true or result.cues = invalid or result.cues.Count() = 0
        clearRtlCaptions()
        m.playContext.selectedSubBase = ""
        m.playerStatus.text = "Subtitles unavailable. Choose another track."
        showPlayerHud()
        return
    end if
    state.cues = result.cues
    m.videoPlayer.notificationInterval = 0.125
    m.playerStatus.text = ""
    updateRtlCaption()
end sub

' Native captions follow Roku's mode automatically. The app-font overlay
' needs the same replay boundary, in local player time even after an HLS seek.
sub armRtlReplay()
    if m.rtlTrack = invalid or m.videoPlayer = invalid then return
    if m.rtlTrack.device.GetCaptionsMode() <> "Instant replay" then return
    m.rtlTrack.replayUntil = m.videoPlayer.position
    m.rtlTrack.awaitingRewind = true
end sub

function rtlCaptionsVisible(state as Object, position as Float) as Boolean
    mode = state.device.GetCaptionsMode()
    ' On a Roku TV GetCaptionsMode resolves When mute to On or Off.
    if mode <> "Instant replay"
        state.replayUntil = invalid
        return mode = "On"
    end if
    if state.replayUntil = invalid then return false
    ' Ignore a queued pre-seek notification. Only the latest replay counts.
    if position < state.replayUntil
        state.awaitingRewind = false
        return true
    end if
    if state.awaitingRewind <> true or position > state.replayUntil + 1.0 then state.replayUntil = invalid
    return false
end function

sub updateRtlCaption()
    state = m.rtlTrack
    if state = invalid or state.seq <> m.activePlaySeq or state.task <> invalid then return
    if m.playContext = invalid or not m.videoHasPlayed or m.videoSwitching then return
    if not rtlCaptionsVisible(state, m.videoPlayer.position)
        state.current = -1
        m.rtlCaption.visible = false
        return
    end if
    clock = m.videoPlayer.position
    if m.playContext.hlsClockZeroBased = true then clock = clock + m.playContext.hlsOffsetSec
    ' Search by start time so a seek in either direction costs the same.
    lo = 0
    hi = state.cues.Count() - 1
    while lo <= hi
        pivot = Int((lo + hi) / 2)
        if state.cues[pivot].s <= clock
            lo = pivot + 1
        else
            hi = pivot - 1
        end if
    end while
    if hi >= 0 and state.cues[hi].e <= clock then hi = -1
    if hi = state.current then return
    state.current = hi
    if hi < 0
        m.rtlCaption.visible = false
        return
    end if
    shaped = TriboonFormatParagraph(state.cues[hi].t, 52, 3)
    count = shaped.Split(Chr(10)).Count()
    if count > 3 then count = 3
    h = 20 + count * 58
    m.rtlText.height = h
    m.rtlText.text = shaped
    m.rtlPlate.height = h
    positionRtlCaption()
    m.rtlCaption.visible = true
end sub

sub positionRtlCaption()
    if m.rtlTrack = invalid then return
    bottom = 962
    if m.hudVisible then bottom = 848
    if m.playerSkipPill <> invalid and m.playerSkipPill.visible
        bottom = 924
        if m.hudVisible then bottom = 770
    end if
    m.rtlCaption.translation = [240, bottom - m.rtlText.height]
end sub
