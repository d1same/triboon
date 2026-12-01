sub init()
    m.tabBg = m.top.findNode("tabBg")
    m.tabAccent = m.top.findNode("tabAccent")
    m.tabLabel = m.top.findNode("tabLabel")
    m.boundItem = invalid
end sub

sub onItemContentChanged()
    if m.boundItem <> invalid
        m.boundItem.unobserveField("isSelected")
        m.boundItem = invalid
    end if
    it = m.top.itemContent
    if it = invalid then return
    m.boundItem = it
    if it.HasField("isSelected")
        it.observeField("isSelected", "onFocusChanged")
    end if
    m.tabLabel.text = it.title
    onFocusChanged()
end sub

sub onFocusChanged()
    it = m.top.itemContent
    isSel = (it <> invalid and it.HasField("isSelected") and it.isSelected = true)
    foc = (m.top.rowListHasFocus = true and (m.top.itemHasFocus = true or m.top.focusPercent > 0.5))
    if foc
        m.tabBg.color = "0xEDEFF3FF"
        m.tabLabel.color = "0x14161AFF"
        m.tabAccent.visible = isSel
    else if isSel
        m.tabBg.color = "0x2C2D33FF"
        m.tabLabel.color = "0xEDEFF3FF"
        m.tabAccent.visible = true
    else
        m.tabBg.color = "0x18191FFF"
        m.tabLabel.color = "0xA2A6B3FF"
        m.tabAccent.visible = false
    end if
end sub
