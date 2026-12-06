sub init()
    m.sugBg = m.top.findNode("sugBg")
    m.sugAccent = m.top.findNode("sugAccent")
    m.sugSep = m.top.findNode("sugSep")
    m.sugTitle = m.top.findNode("sugTitle")
    m.sugMeta = m.top.findNode("sugMeta")
end sub

sub onItemContentChanged()
    it = m.top.itemContent
    if it = invalid then return
    m.sugTitle.text = it.title
    if it.HasField("subLabel") and it.subLabel <> invalid
        m.sugMeta.text = it.subLabel.ToStr()
    else
        m.sugMeta.text = ""
    end if
    onFocusChanged()
end sub

sub onFocusChanged()
    foc = (m.top.listHasFocus = true and m.top.itemHasFocus = true)
    if foc
        m.sugBg.color = "0xEDEFF3FF"
        m.sugAccent.visible = true
        m.sugSep.visible = false
        m.sugTitle.color = "0x14161AFF"
        m.sugMeta.color = "0x4A4E58FF"
    else
        m.sugBg.color = "0x00000000"
        m.sugAccent.visible = false
        m.sugSep.visible = true
        m.sugTitle.color = "0xEDEFF3FF"
        m.sugMeta.color = "0x9B8FADFF"
    end if
end sub
