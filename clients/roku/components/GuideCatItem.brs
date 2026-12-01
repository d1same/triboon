sub init()
    m.catBg = m.top.findNode("catBg")
    m.catName = m.top.findNode("catName")
    m.catCount = m.top.findNode("catCount")
    m.boundItem = invalid
end sub

sub onItemContentChanged()
    if m.boundItem <> invalid
        m.boundItem.unobserveField("isSelected")
        m.boundItem.unobserveField("chCount")
        m.boundItem = invalid
    end if
    it = m.top.itemContent
    if it = invalid then return
    m.boundItem = it
    if it.HasField("isSelected")
        it.observeField("isSelected", "onFocusChanged")
    end if
    if it.HasField("chCount")
        it.observeField("chCount", "onCountChanged")
    end if
    m.catName.text = it.title
    onCountChanged()
    onFocusChanged()
end sub

sub onCountChanged()
    it = m.top.itemContent
    if it <> invalid and it.HasField("chCount") and it.chCount <> invalid
        m.catCount.text = it.chCount.ToStr()
    else
        m.catCount.text = ""
    end if
end sub

sub onFocusChanged()
    it = m.top.itemContent
    isSel = (it <> invalid and it.HasField("isSelected") and it.isSelected = true)
    foc = (m.top.listHasFocus = true and (m.top.itemHasFocus = true or m.top.focusPercent > 0.5))
    if foc
        m.catBg.color = "0xEDEFF3FF"
        m.catName.color = "0x14161AFF"
        m.catCount.color = "0x4A4E58FF"
    else if isSel
        m.catBg.color = "0xEDEFF31F"
        m.catName.color = "0xEDEFF3FF"
        m.catCount.color = "0xB4B8C4FF"
    else
        m.catBg.color = "0x00000000"
        m.catName.color = "0xC6BDCEFF"
        m.catCount.color = "0x7F798EFF"
    end if
end sub
