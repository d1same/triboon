sub init()
    m.cardRoot = m.top.findNode("cardRoot")
    m.focusGlow = m.top.findNode("focusGlow")
    m.cardBg = m.top.findNode("cardBg")
    m.poster = m.top.findNode("poster")
    m.titleLabel = m.top.findNode("titleLabel")
    m.watchedBadge = m.top.findNode("watchedBadge")
    m.progressTrack = m.top.findNode("progressTrack")
    m.progressFill = m.top.findNode("progressFill")
    m.boundItem = invalid
    m.usedFallback = false
    m.poster.observeField("loadStatus", "onPosterLoadStatus")
end sub

sub onPosterLoadStatus()
    if m.poster.loadStatus = "failed" and not m.usedFallback
        item = m.top.itemContent
        if item <> invalid and item.HasField("fallbackThumbUrl") and item.fallbackThumbUrl <> invalid and item.fallbackThumbUrl.ToStr() <> ""
            if m.poster.uri <> item.fallbackThumbUrl.ToStr()
                m.usedFallback = true
                m.poster.uri = item.fallbackThumbUrl.ToStr()
                return
            end if
        end if
    end if
end sub

sub onItemContentChanged()
    if m.boundItem <> invalid
        m.boundItem.unobserveField("isWatched")
        m.boundItem = invalid
    end if
    item = m.top.itemContent
    if item = invalid
        ' A recycled tile should not keep the old title or its artwork alive.
        m.poster.uri = ""
        m.titleLabel.text = ""
        m.watchedBadge.visible = false
        m.progressTrack.visible = false
        m.progressFill.visible = false
        return
    end if
    m.boundItem = item
    if item.HasField("isWatched")
        item.observeField("isWatched", "onWatchedChanged")
    end if
    m.usedFallback = false
    onWatchedChanged()

    m.titleLabel.text = item.title

    ' Live TV channel logos and account action cards fit cleanly centered without cropping
    kind = ""
    if item.HasField("itemKind") and item.itemKind <> invalid then kind = item.itemKind.ToStr()
    if kind = "livetv" or kind = "account_action"
        m.cardBg.color = "0x161020FF"
        m.poster.loadDisplayMode = "scaleToFit"
        m.poster.width = 154
        m.poster.height = 154
        m.poster.translation = [28, 80]
    else
        m.cardBg.color = "0x161020FF"
        m.poster.loadDisplayMode = "scaleToZoom"
        m.poster.width = 210
        m.poster.height = 315
        m.poster.translation = [0, 0]
    end if

    if item.HDPosterUrl <> invalid and item.HDPosterUrl <> ""
        m.poster.uri = item.HDPosterUrl
    else
        m.poster.loadDisplayMode = "scaleToFit"
        m.poster.width = 96
        m.poster.height = 96
        m.poster.translation = [57, 108]
        m.poster.uri = "pkg:/images/ui/triboon-mark.png"
    end if

    prog = 0.0
    if item.HasField("progress") then prog = item.progress
    if prog > 0.01 and prog < 0.99
        m.progressTrack.visible = true
        m.progressFill.visible = true
        fillW = Int(186 * prog)
        if fillW < 8 then fillW = 8
        m.progressFill.width = fillW
    else
        m.progressTrack.visible = false
        m.progressFill.visible = false
    end if
end sub

sub onWatchedChanged()
    item = m.top.itemContent
    if m.watchedBadge <> invalid
        m.watchedBadge.visible = (item <> invalid and item.HasField("isWatched") and item.isWatched = true)
    end if
end sub

sub onFocusChanged()
    fp = 0.0
    if m.top.rowFocusPercent >= 0.0
        if m.top.rowListHasFocus
            fp = m.top.focusPercent * m.top.rowFocusPercent
        end if
    else if m.top.gridHasFocus
        fp = m.top.focusPercent
    end if
    if fp < 0 then fp = 0
    if fp > 1 then fp = 1
    m.focusGlow.opacity = fp
    m.cardRoot.scale = [1.0, 1.0]
    if fp > 0.35
        m.titleLabel.color = "0xEDEFF3FF"
    else
        m.titleLabel.color = "0x9B8FADFF"
    end if
end sub
