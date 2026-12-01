sub init()
    m.rowWash = m.top.findNode("rowWash")
    m.chBg = m.top.findNode("chBg")
    m.logoInit = m.top.findNode("logoInit")
    m.chLogo = m.top.findNode("chLogo")
    m.chName = m.top.findNode("chName")
    m.favStar = m.top.findNode("favStar")
    m.chGroup = m.top.findNode("chGroup")
    m.nowBg = m.top.findNode("nowBg")
    m.nowAccent = m.top.findNode("nowAccent")
    m.nowTitle = m.top.findNode("nowTitle")
    m.nowTime = m.top.findNode("nowTime")
    m.nowProgTrack = m.top.findNode("nowProgTrack")
    m.nowProgFill = m.top.findNode("nowProgFill")
    m.nextBg = m.top.findNode("nextBg")
    m.nextTitle = m.top.findNode("nextTitle")
    m.nextTime = m.top.findNode("nextTime")
    m.boundItem = invalid
    m.chLogo.observeField("loadStatus", "onLogoLoad")
end sub

sub onLogoLoad()
    if m.chLogo.loadStatus = "ready"
        m.logoInit.visible = false
    else
        m.logoInit.visible = true
    end if
end sub

sub onItemContentChanged()
    if m.boundItem <> invalid
        m.boundItem.unobserveField("epgRev")
        m.boundItem = invalid
    end if
    it = m.top.itemContent
    if it = invalid then return
    m.boundItem = it
    if it.HasField("epgRev")
        it.observeField("epgRev", "onEpgUpdated")
    end if

    m.chName.text = it.title
    initCh = "?"
    if it.HasField("rawName") and it.rawName <> invalid and it.rawName.ToStr().Trim() <> ""
        initCh = UCase(Left(it.rawName.ToStr().Trim(), 1))
    else if it.title <> ""
        initCh = UCase(Left(it.title, 1))
    end if
    m.logoInit.text = initCh
    if it.HDPosterUrl <> invalid and it.HDPosterUrl <> ""
        m.chLogo.uri = it.HDPosterUrl
        m.logoInit.visible = (m.chLogo.loadStatus <> "ready")
    else
        m.chLogo.uri = ""
        m.logoInit.visible = true
    end if

    if it.HasField("groupName") and it.groupName <> invalid
        m.chGroup.text = it.groupName.ToStr()
    else
        m.chGroup.text = ""
    end if

    renderEpg(it)
    onFocusChanged()
end sub

sub onEpgUpdated()
    it = m.top.itemContent
    if it <> invalid then renderEpg(it)
end sub

sub renderEpg(it as Object)
    if m.favStar <> invalid
        isFav = (it.HasField("isFav") and it.isFav = true)
        m.favStar.visible = isFav
        if m.chName <> invalid
            if isFav then m.chName.width = 218 else m.chName.width = 248
        end if
    end if
    hasNow = (it.HasField("nowTitle") and it.nowTitle <> invalid and it.nowTitle.ToStr() <> "")
    if hasNow
        m.nowBg.color = "0x2C2D33FF"
        m.nowAccent.visible = true
        m.nowTitle.text = it.nowTitle.ToStr()
        m.nowTitle.color = "0xEDEFF3FF"
        if it.HasField("nowTime") and it.nowTime <> invalid
            m.nowTime.text = it.nowTime.ToStr()
        else
            m.nowTime.text = "Live"
        end if
        pct = 0.0
        if it.HasField("nowPct") and it.nowPct <> invalid then pct = it.nowPct
        if pct > 0.01 and pct < 0.99
            m.nowProgTrack.visible = true
            m.nowProgFill.visible = true
            fw = Int(524 * pct)
            if fw < 8 then fw = 8
            m.nowProgFill.width = fw
        else
            m.nowProgTrack.visible = false
            m.nowProgFill.visible = false
        end if
    else
        m.nowBg.color = "0x141419FF"
        m.nowAccent.visible = false
        m.nowTitle.text = "No guide info"
        m.nowTitle.color = "0x666873FF"
        m.nowTime.text = ""
        m.nowProgTrack.visible = false
        m.nowProgFill.visible = false
    end if

    hasNext = (it.HasField("nextTitle") and it.nextTitle <> invalid and it.nextTitle.ToStr() <> "")
    if hasNext
        m.nextBg.color = "0x1C1C22FF"
        m.nextTitle.text = it.nextTitle.ToStr()
        if it.HasField("nextTime") and it.nextTime <> invalid
            m.nextTime.text = it.nextTime.ToStr()
        else
            m.nextTime.text = ""
        end if
    else
        m.nextBg.color = "0x141419FF"
        m.nextTitle.text = ""
        m.nextTime.text = ""
    end if
end sub

sub onFocusChanged()
    foc = (m.top.listHasFocus = true and (m.top.itemHasFocus = true or m.top.focusPercent > 0.5))
    if foc
        m.rowWash.color = "0xEDEFF30D"
        m.chBg.color = "0xEDEFF3FF"
        m.chName.color = "0x14161AFF"
        m.chGroup.color = "0x4A4E58FF"
    else
        m.rowWash.color = "0x00000000"
        m.chBg.color = "0x16161CFF"
        m.chName.color = "0xEDEFF3FF"
        m.chGroup.color = "0x8E8B9AFF"
    end if
end sub
