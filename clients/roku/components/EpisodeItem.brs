sub init()
    m.cardRoot = m.top.findNode("cardRoot")
    m.focusGlow = m.top.findNode("focusGlow")
    m.still = m.top.findNode("still")
    m.titleLabel = m.top.findNode("titleLabel")
    m.watchedBadge = m.top.findNode("watchedBadge")
    m.progressTrack = m.top.findNode("progressTrack")
    m.progressFill = m.top.findNode("progressFill")
    m.boundItem = invalid
    m.usedFallback = false
    m.still.observeField("loadStatus", "onStillLoadStatus")
end sub

sub onStillLoadStatus()
    if m.still.loadStatus = "failed" and not m.usedFallback
        item = m.top.itemContent
        if item <> invalid and item.HasField("fallbackPosterUrl") and item.fallbackPosterUrl <> invalid and item.fallbackPosterUrl.ToStr() <> ""
            if m.still.uri <> item.fallbackPosterUrl.ToStr()
                m.usedFallback = true
                m.still.uri = item.fallbackPosterUrl.ToStr()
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
    if item = invalid then return
    m.boundItem = item
    if item.HasField("isWatched")
        item.observeField("isWatched", "onWatchedChanged")
    end if
    m.usedFallback = false
    onWatchedChanged()

    m.titleLabel.text = item.title
    if item.HDPosterUrl <> invalid and item.HDPosterUrl <> ""
        m.still.loadDisplayMode = "scaleToZoom"
        m.still.width = 352
        m.still.height = 198
        m.still.translation = [0, 0]
        m.still.uri = item.HDPosterUrl
    else
        m.still.loadDisplayMode = "scaleToFit"
        m.still.width = 88
        m.still.height = 88
        m.still.translation = [132, 55]
        m.still.uri = "pkg:/images/ui/triboon-mark.png"
    end if

    prog = 0.0
    if item.HasField("progress") then prog = item.progress
    if prog > 0.01 and prog < 0.99
        m.progressTrack.visible = true
        m.progressFill.visible = true
        fillW = Int(328 * prog)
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
    if m.top.rowListHasFocus
        fp = m.top.focusPercent * m.top.rowFocusPercent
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
