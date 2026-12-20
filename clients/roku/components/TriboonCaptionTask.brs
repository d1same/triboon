sub init()
    m.top.functionName = "fetchCaptions"
end sub

sub fetchCaptions()
    origin = m.top.serverOrigin
    sourceUrl = m.top.url
    cues = []
    if captionUrlAllowed(origin, sourceUrl) and not m.top.cancelled
        cues = receiveCaptions(sourceUrl)
    end if
    if m.top.cancelled or m.top.state = "stop" or m.top.url <> sourceUrl or m.top.serverOrigin <> origin then return
    m.top.result = { ok: cues.Count() > 0, cues: cues }
end sub

' Only accept the configured server's tokened text routes. TrackBaseUrl carries
' the absolute title clock, so an HLS restart never needs another download.
function captionUrlAllowed(origin as String, sourceUrl as String) as Boolean
    if origin = "" or Len(sourceUrl) > 8192 then return false
    while Right(origin, 1) = "/"
        origin = Left(origin, Len(origin) - 1)
    end while
    if not CreateObject("roRegex", "^https?://([a-z0-9.-]+|\[[0-9a-f:]+\])(:[0-9]+)?(/[a-z0-9_-]+)*$", "i").IsMatch(origin) then return false
    if Left(sourceUrl, Len(origin)) <> origin then return false
    route = Mid(sourceUrl, Len(origin) + 1)
    if not CreateObject("roRegex", "^/api/(ossubs/\w+|releasesub/\w+/[a-z0-9_-]+|subtitle/\w+/\d+)\?[^#\\\s]+$", "").IsMatch(route) then return false
    return CreateObject("roRegex", "[?&]format=srt(&|$)", "").IsMatch(route)
end function

function receiveCaptions(sourceUrl as String) as Object
    port = CreateObject("roMessagePort")
    xfer = CreateObject("roUrlTransfer")
    xfer.SetMessagePort(port)
    xfer.SetUrl(sourceUrl)
    xfer.SetCertificatesFile("common:/certs/ca-bundle.crt")
    xfer.EnablePeerVerification(true)
    xfer.EnableHostVerification(true)
    xfer.EnableEncodings(true)
    xfer.AddHeader("Accept", "application/x-subrip, text/plain")
    xfer.AddHeader("User-Agent", "TriboonRoku/3.6")
    if not xfer.AsyncGetToString() then return []
    ' Poll for cancellation during a slow provider lookup or embedded extraction.
    for tick = 1 to 90
        msg = wait(500, port)
        if m.top.cancelled or m.top.state = "stop" then exit for
        if type(msg) = "roUrlEvent"
            if msg.GetResponseCode() <> 200 then return []
            return parseCaptionSrt(msg.GetString())
        end if
    end for
    xfer.AsyncCancel()
    return []
end function

function captionTime(parts as Object, first as Integer) as Float
    return Val(parts[first]) * 3600.0 + Val(parts[first + 1]) * 60.0 + Val(parts[first + 2]) + Val(parts[first + 3]) / 1000.0
end function

function parseCaptionSrt(raw as String) as Object
    cues = []
    if raw = "" or Len(raw) > 1048576 then return cues
    lf = Chr(10)
    timing = CreateObject("roRegex", "^(\d{2}):([0-5]\d):([0-5]\d)[,.](\d{3})\s+-->\s+(\d{2}):([0-5]\d):([0-5]\d)[,.](\d{3})$", "")
    tags = CreateObject("roRegex", "<[^>]+>|\{\\[^}]+\}", "")
    breaks = CreateObject("roRegex", "<br\s*/?>", "i")
    ' Triboon emits numbered SubRip blocks. Keep logical line order until the
    ' active cue is drawn, without shaping a whole movie's text on the UI thread.
    for each block in raw.Replace(Chr(13), "").Split(lf + lf)
        if Len(block) > 2048 then continue for
        lines = block.Trim().Split(lf)
        if lines.Count() < 2 then continue for
        idx = 0
        if Instr(1, lines[0], "-->") = 0 then idx = 1
        fields = timing.Match(lines[idx].Trim())
        if fields.Count() <> 9 then continue for
        startSec = captionTime(fields, 1)
        endSec = captionTime(fields, 5)
        if endSec <= startSec then continue for
        body = ""
        for i = idx + 1 to lines.Count() - 1
            if body <> "" then body = body + lf
            body = body + lines[i].Trim()
        end for
        if Instr(1, body, "<") > 0 then body = breaks.ReplaceAll(body, lf)
        body = tags.ReplaceAll(body, "").Trim()
        if Instr(1, body, "&") > 0
            body = body.Replace("&nbsp;", " ").Replace("&quot;", Chr(34)).Replace("&#39;", "'").Replace("&apos;", "'")
            body = body.Replace("&lt;", "<").Replace("&gt;", ">").Replace("&amp;", "&")
        end if
        if body = "" then continue for
        cues.Push({ s: startSec, e: endSec, t: Left(body, 512) })
        if cues.Count() >= 5000 then exit for
    end for
    return cues
end function
