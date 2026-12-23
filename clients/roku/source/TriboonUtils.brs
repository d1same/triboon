' Pure utility helpers for Triboon Roku channel (server URL validation, playback selection, Persian/RTL shaping, registry)

function TriboonMakeFont(size as Integer, bold = false as Boolean) as Object
    f = CreateObject("roSGNode", "Font")
    if bold
        f.uri = "pkg:/fonts/Vazirmatn-Bold.ttf"
    else
        f.uri = "pkg:/fonts/Vazirmatn-Regular.ttf"
    end if
    f.size = size
    return f
end function

function TriboonHasRtl(s as String) as Boolean
    n = Len(s)
    for i = 1 to n
        cp = Asc(Mid(s, i, 1))
        if (cp >= &h0600 and cp <= &h06FF) or (cp >= &hFB50 and cp <= &hFEFF)
            return true
        end if
    end for
    return false
end function

function TriboonArabicForms(cp as Integer) as Dynamic
    ' Returns [isolated, final, initial, medial] (0 means form does not join on the left)
    if cp = &h0621 then return [&hFE80, 0, 0, 0]
    if cp = &h0622 then return [&hFE81, &hFE82, 0, 0]
    if cp = &h0623 then return [&hFE83, &hFE84, 0, 0]
    if cp = &h0624 then return [&hFE85, &hFE86, 0, 0]
    if cp = &h0625 then return [&hFE87, &hFE88, 0, 0]
    if cp = &h0626 then return [&hFE89, &hFE8A, &hFE8B, &hFE8C]
    if cp = &h0627 then return [&hFE8D, &hFE8E, 0, 0]
    if cp = &h0628 then return [&hFE8F, &hFE90, &hFE91, &hFE92]
    if cp = &h0629 then return [&hFE93, &hFE94, 0, 0]
    if cp = &h062A then return [&hFE95, &hFE96, &hFE97, &hFE98]
    if cp = &h062B then return [&hFE99, &hFE9A, &hFE9B, &hFE9C]
    if cp = &h062C then return [&hFE9D, &hFE9E, &hFE9F, &hFEA0]
    if cp = &h062D then return [&hFEA1, &hFEA2, &hFEA3, &hFEA4]
    if cp = &h062E then return [&hFEA5, &hFEA6, &hFEA7, &hFEA8]
    if cp = &h062F then return [&hFEA9, &hFEAA, 0, 0]
    if cp = &h0630 then return [&hFEAB, &hFEAC, 0, 0]
    if cp = &h0631 then return [&hFEAD, &hFEAE, 0, 0]
    if cp = &h0632 then return [&hFEAF, &hFEB0, 0, 0]
    if cp = &h0633 then return [&hFEB1, &hFEB2, &hFEB3, &hFEB4]
    if cp = &h0634 then return [&hFEB5, &hFEB6, &hFEB7, &hFEB8]
    if cp = &h0635 then return [&hFEB9, &hFEBA, &hFEBB, &hFEBC]
    if cp = &h0636 then return [&hFEBD, &hFEBE, &hFEBF, &hFEC0]
    if cp = &h0637 then return [&hFEC1, &hFEC2, &hFEC3, &hFEC4]
    if cp = &h0638 then return [&hFEC5, &hFEC6, &hFEC7, &hFEC8]
    if cp = &h0639 then return [&hFEC9, &hFECA, &hFECB, &hFECC]
    if cp = &h063A then return [&hFECD, &hFECE, &hFECF, &hFED0]
    if cp = &h0640 then return [&h0640, &h0640, &h0640, &h0640]
    if cp = &h0641 then return [&hFED1, &hFED2, &hFED3, &hFED4]
    if cp = &h0642 then return [&hFED5, &hFED6, &hFED7, &hFED8]
    if cp = &h0643 then return [&hFED9, &hFEDA, &hFEDB, &hFEDC]
    if cp = &h0644 then return [&hFEDD, &hFEDE, &hFEDF, &hFEE0]
    if cp = &h0645 then return [&hFEE1, &hFEE2, &hFEE3, &hFEE4]
    if cp = &h0646 then return [&hFEE5, &hFEE6, &hFEE7, &hFEE8]
    if cp = &h0647 then return [&hFEE9, &hFEEA, &hFEEB, &hFEEC]
    if cp = &h0648 then return [&hFEED, &hFEEE, 0, 0]
    if cp = &h0649 then return [&hFEEF, &hFEF0, 0, 0]
    if cp = &h064A then return [&hFEF1, &hFEF2, &hFEF3, &hFEF4]
    ' Persian letters
    if cp = &h067E then return [&hFB56, &hFB57, &hFB58, &hFB59]
    if cp = &h0686 then return [&hFB7A, &hFB7B, &hFB7C, &hFB7D]
    if cp = &h0698 then return [&hFB8A, &hFB8B, 0, 0]
    if cp = &h06A9 then return [&hFB8E, &hFB8F, &hFB90, &hFB91]
    if cp = &h06AF then return [&hFB92, &hFB93, &hFB94, &hFB95]
    if cp = &h06C0 then return [&h06C0, &hFBA5, 0, 0]
    if cp = &h06CC then return [&hFBFC, &hFBFD, &hFBFE, &hFBFF]
    return invalid
end function

function TriboonIsArabicDiacritic(cp as Integer) as Boolean
    return (cp >= &h064B and cp <= &h065F) or cp = &h0670
end function

function TriboonDigit(cp as Integer) as Boolean
    return (cp >= 48 and cp <= 57) or (cp >= &h0660 and cp <= &h0669) or (cp >= &h06F0 and cp <= &h06F9)
end function

function TriboonShapeArabicLine(lineStr as String) as String
    n = Len(lineStr)
    if n = 0 then return ""
    codes = []
    for i = 1 to n
        codes.Push(Asc(Mid(lineStr, i, 1)))
    end for

    shaped = []
    idx = 0
    total = codes.Count()
    while idx < total
        cp = codes[idx]
        if cp = &h200C or cp = &h200D or cp = &h200E or cp = &h200F
            idx = idx + 1
            continue while
        end if
        if TriboonIsArabicDiacritic(cp)
            idx = idx + 1
            continue while
        end if

        forms = TriboonArabicForms(cp)
        if forms = invalid
            shaped.Push(cp)
            idx = idx + 1
            continue while
        end if

        ' Look back past diacritics to see if previous char joins left
        prevJoins = false
        pIdx = idx - 1
        while pIdx >= 0 and TriboonIsArabicDiacritic(codes[pIdx])
            pIdx = pIdx - 1
        end while
        if pIdx >= 0
            pForms = TriboonArabicForms(codes[pIdx])
            if pForms <> invalid and pForms[2] <> 0 then prevJoins = true
        end if

        ' Look forward past diacritics for Lam-Alef ligature or next joining letter
        nIdx = idx + 1
        while nIdx < total and TriboonIsArabicDiacritic(codes[nIdx])
            nIdx = nIdx + 1
        end while

        if cp = &h0644 and nIdx < total
            nextCp = codes[nIdx]
            ligIso = 0
            ligFin = 0
            if nextCp = &h0622
                ligIso = &hFEF5
                ligFin = &hFEF6
            else if nextCp = &h0623
                ligIso = &hFEF7
                ligFin = &hFEF8
            else if nextCp = &h0625
                ligIso = &hFEF9
                ligFin = &hFEFA
            else if nextCp = &h0627
                ligIso = &hFEFB
                ligFin = &hFEFC
            end if
            if ligIso <> 0
                if prevJoins
                    shaped.Push(ligFin)
                else
                    shaped.Push(ligIso)
                end if
                idx = nIdx + 1
                continue while
            end if
        end if

        nextJoins = false
        if forms[2] <> 0 and nIdx < total
            nForms = TriboonArabicForms(codes[nIdx])
            if nForms <> invalid and nForms[1] <> 0 then nextJoins = true
        end if

        if prevJoins and nextJoins and forms[3] <> 0
            shaped.Push(forms[3])
        else if prevJoins and forms[1] <> 0
            shaped.Push(forms[1])
        else if nextJoins and forms[2] <> 0
            shaped.Push(forms[2])
        else
            shaped.Push(forms[0])
        end if
        idx = idx + 1
    end while

    ' Classify each shaped codepoint into RTL ("R"), LTR ("L"), or Neutral ("N")
    ' Note: Arabic/Persian digits 0660..0669 and 06F0..06F9 read LTR like 0..9
    runs = []
    rtlCount = 0
    ltrCount = 0
    firstStrong = ""
    for sIdx = 0 to shaped.Count() - 1
        sc = shaped[sIdx]
        kind = "N"
        ' Keep decimals, prices and timestamps together when reversing RTL runs.
        separator = sc = 46 or sc = 44 or sc = 58 or sc = &h066B or sc = &h066C
        if separator and sIdx > 0 and sIdx + 1 < shaped.Count() and TriboonDigit(shaped[sIdx - 1]) and TriboonDigit(shaped[sIdx + 1])
            kind = "L"
        else if (sc >= &h0600 and sc <= &h065F) or (sc >= &h066A and sc <= &h06EF) or (sc >= &h06FA and sc <= &h06FF) or (sc >= &hFB50 and sc <= &hFEFF)
            kind = "R"
            rtlCount = rtlCount + 1
            if firstStrong = "" then firstStrong = "R"
        else if TriboonDigit(sc) or (sc >= 65 and sc <= 90) or (sc >= 97 and sc <= 122)
            kind = "L"
            ltrCount = ltrCount + 1
            if firstStrong = "" then firstStrong = "L"
        end if

        if runs.Count() > 0 and runs[runs.Count() - 1].kind = kind
            runs[runs.Count() - 1].chars.Push(sc)
        else
            runs.Push({ kind: kind, chars: [sc] })
        end if
    end for

    if rtlCount = 0 then return lineStr

    ' Merge neutral runs bounded by two RTL runs into a single RTL run
    merged = []
    rCount = runs.Count()
    for i = 0 to rCount - 1
        cur = runs[i]
        if cur.kind = "N" and merged.Count() > 0 and merged[merged.Count() - 1].kind = "R" and (i + 1) < rCount and runs[i + 1].kind = "R"
            for each ch in cur.chars
                merged[merged.Count() - 1].chars.Push(ch)
            end for
        else if cur.kind = "R" and merged.Count() > 0 and merged[merged.Count() - 1].kind = "R"
            for each ch in cur.chars
                merged[merged.Count() - 1].chars.Push(ch)
            end for
        else
            merged.Push(cur)
        end if
    end for

    isRtlLine = (firstStrong = "R") or (rtlCount > ltrCount)

    outParts = []
    if isRtlLine
        for i = merged.Count() - 1 to 0 step -1
            segRun = merged[i]
            if segRun.kind = "R" or segRun.kind = "N"
                outParts.Push(TriboonReverseCodes(segRun.chars, true))
            else
                outParts.Push(TriboonJoinCodes(segRun.chars))
            end if
        end for
    else
        for each segRun in merged
            if segRun.kind = "R"
                outParts.Push(TriboonReverseCodes(segRun.chars, true))
            else
                outParts.Push(TriboonJoinCodes(segRun.chars))
            end if
        end for
    end if

    res = ""
    for each part in outParts
        res = res + part
    end for
    return res
end function

function TriboonMirrorCode(cp as Integer) as Integer
    if cp = 40 then return 41 ' ( -> )
    if cp = 41 then return 40 ' ) -> (
    if cp = 91 then return 93 ' [ -> ]
    if cp = 93 then return 91 ' ] -> [
    if cp = 123 then return 125
    if cp = 125 then return 123
    if cp = &h00AB then return &h00BB
    if cp = &h00BB then return &h00AB
    return cp
end function

function TriboonReverseCodes(codes as Object, mirrorBrackets as Boolean) as String
    s = ""
    for i = codes.Count() - 1 to 0 step -1
        cp = codes[i]
        if mirrorBrackets then cp = TriboonMirrorCode(cp)
        s = s + Chr(cp)
    end for
    return s
end function

function TriboonJoinCodes(codes as Object) as String
    s = ""
    for each cp in codes
        s = s + Chr(cp)
    end for
    return s
end function

function TriboonIsPrimaryRtl(raw as Dynamic) as Boolean
    if raw = invalid then return false
    s = raw.ToStr()
    if s = "" then return false
    rtlCount = 0
    ltrCount = 0
    n = Len(s)
    if n > 240 then n = 240
    for i = 1 to n
        cp = Asc(Mid(s, i, 1))
        if (cp >= &h0600 and cp <= &h065F) or (cp >= &h066A and cp <= &h06EF) or (cp >= &h06FA and cp <= &h06FF) or (cp >= &hFB50 and cp <= &hFEFF)
            rtlCount = rtlCount + 1
        else if (cp >= 65 and cp <= 90) or (cp >= 97 and cp <= 122)
            ltrCount = ltrCount + 1
        end if
    end for
    return rtlCount > 0 and rtlCount >= ltrCount
end function

function TriboonWrapLogicalLines(para as String, maxChars as Integer) as Object
    outLines = []
    trimmed = para.Trim()
    if trimmed = "" then return outLines
    if Len(trimmed) <= maxChars
        outLines.Push(trimmed)
        return outLines
    end if
    words = trimmed.Split(" ")
    cur = ""
    for each w in words
        if w = "" then continue for
        if cur = ""
            cur = w
        else if Len(cur) + 1 + Len(w) <= maxChars
            cur = cur + " " + w
        else
            outLines.Push(cur)
            cur = w
        end if
    end for
    if cur <> "" then outLines.Push(cur)
    return outLines
end function

function TriboonFormatParagraph(raw as Dynamic, maxChars = 60 as Integer, maxLines = 3 as Integer) as String
    if raw = invalid then return ""
    s = raw.ToStr().Trim()
    if s = "" then return ""
    if not TriboonHasRtl(s) then return s

    ' Word-wrap in logical order FIRST, then shape/reverse each visual line individually
    ' so multi-line Persian/Arabic descriptions read top-to-bottom instead of backwards.
    rawParas = s.Split(Chr(10))
    logicalLines = []
    for each p in rawParas
        wrapped = TriboonWrapLogicalLines(p, maxChars)
        for each wl in wrapped
            logicalLines.Push(wl)
        end for
    end for
    if logicalLines.Count() = 0 then return ""

    if maxLines > 0 and logicalLines.Count() > maxLines
        while logicalLines.Count() > maxLines
            logicalLines.Pop()
        end while
        lastIdx = logicalLines.Count() - 1
        if lastIdx >= 0
            lastLn = logicalLines[lastIdx]
            if Len(lastLn) > maxChars - 3 then lastLn = Left(lastLn, maxChars - 3).Trim()
            logicalLines[lastIdx] = lastLn + "..."
        end if
    end if

    out = ""
    for i = 0 to logicalLines.Count() - 1
        if i > 0 then out = out + Chr(10)
        ln = logicalLines[i]
        if TriboonHasRtl(ln)
            out = out + TriboonShapeArabicLine(ln)
        else
            out = out + ln
        end if
    end for
    return out
end function

function TriboonFormatText(raw as Dynamic) as String
    if raw = invalid then return ""
    s = raw.ToStr()
    if s = "" then return ""
    if not TriboonHasRtl(s) then return s

    lines = s.Split(Chr(10))
    out = ""
    for i = 0 to lines.Count() - 1
        if i > 0 then out = out + Chr(10)
        ln = lines[i]
        if TriboonHasRtl(ln)
            out = out + TriboonShapeArabicLine(ln)
        else
            out = out + ln
        end if
    end for
    return out
end function

function TriboonCleanLocalEpisodeTitle(epTitle as Dynamic, showTitle as Dynamic, epNum as Dynamic) as String
    if epTitle = invalid then return ""
    t = epTitle.ToStr().Trim()
    if t = "" then return ""

    st = ""
    if showTitle <> invalid then st = showTitle.ToStr().Trim()
    if st <> ""
        tLow = LCase(t)
        stLow = LCase(st)
        if tLow = stLow then return ""
        if Len(t) > Len(st) and Left(tLow, Len(stLow)) = stLow
            t = Mid(t, Len(st) + 1).Trim()
        end if
    end if

    ' Trim leading separators left after removing the show name
    while Len(t) > 0
        ch = Left(t, 1)
        if ch = "-" or ch = ":" or ch = "." or ch = "_" or ch = "|" or ch = "/" or ch = " " or ch = Chr(&h00B7) or ch = Chr(&h2013) or ch = Chr(&h2014) or ch = Chr(&h2022)
            t = Mid(t, 2).Trim()
        else
            exit while
        end if
    end while
    if t = "" then return ""

    ' Strip redundant SxxExx / Exx / Episode N markers when they carry no extra episode name
    remText = t
    reSe = CreateObject("roRegex", "^(?i)(?:s\d{1,3}\s*e\d{1,3}|\d{1,2}x\d{1,3}|(?:episode|ep|e)\s*\.?\s*\d{1,3})(?:\s*[-:._|/]?\s*)", "")
    if reSe <> invalid and reSe.IsMatch(remText)
        remText = reSe.Replace(remText, "").Trim()
    end if
    if remText = "" then return ""

    ' Bare number matching the episode number (e.g. "01" or "1")
    if epNum <> invalid
        epN = Int(Val(epNum.ToStr()))
        reNum = CreateObject("roRegex", "^\d{1,4}$", "")
        if reNum <> invalid and reNum.IsMatch(remText) and Int(Val(remText)) = epN
            return ""
        end if
    end if

    ' If the remaining string is just Persian "قسمت N" with no unique title, normalize cleanly
    reFa = CreateObject("roRegex", "^قسمت\s*\d{1,4}$", "")
    if reFa <> invalid and reFa.IsMatch(remText) then return ""

    return remText
end function

function TriboonNormalizeServerUrl(raw as String) as String
    s = raw.Trim()
    if s = "" then return ""
    if Instr(1, s, " ") > 0 then return ""

    lower = LCase(s)
    if Left(lower, 11) = "javascript:" or Left(lower, 5) = "data:" or Left(lower, 5) = "file:"
        return ""
    end if
    if Left(lower, 7) <> "http://" and Left(lower, 8) <> "https://"
        if Instr(1, s, "://") > 0 then return ""
        s = "http://" + s
    end if

    ' Strip trailing slashes
    while Right(s, 1) = "/"
        s = Left(s, Len(s) - 1)
    end while
    return s
end function

function TriboonIsValidServerInfo(info as Object) as Boolean
    if info = invalid or type(info) <> "roAssociativeArray" then return false
    if info.app <> invalid and LCase(info.app) = "triboon" then return true
    if info.name <> invalid and LCase(info.name) = "triboon" then return true
    if info.version <> invalid and Len(info.version) >= 5 then return true
    return false
end function

function TriboonResolveUrl(baseOrigin as String, rawPath as Dynamic) as String
    if rawPath = invalid then return ""
    p = rawPath.ToStr().Trim()
    if p = "" then return ""
    lower = LCase(p)
    if Left(lower, 7) = "http://" or Left(lower, 8) = "https://"
        return p
    end if
    if Left(p, 1) = "/"
        return baseOrigin + p
    end if
    return baseOrigin + "/" + p
end function

function TriboonDeviceSupports4k() as Boolean
    di = CreateObject("roDeviceInfo")
    if di = invalid then return false
    vm = LCase(di.GetVideoMode())
    if Instr(1, vm, "2160") > 0 or Instr(1, vm, "4k") > 0 or Instr(1, vm, "uhd") > 0 then return true
    disp = di.GetDisplaySize()
    if disp <> invalid and disp.h <> invalid and disp.h >= 2160
        hevcInfo = di.CanDecodeVideo({ Codec: "hevc", Profile: "main10", Level: "5.1" })
        if hevcInfo <> invalid and hevcInfo.result = true then return true
    end if
    return false
end function

function TriboonRokuCaps() as Object
    ' Report ac3/eac3/dts false so Triboon always remuxes Dolby/DTS tracks to Roku-universal stereo AAC
    ' instead of sending silent AC-3/E-AC-3 direct MP4s to stereo TVs without an AVR/soundbar.
    di = CreateObject("roDeviceInfo")
    canHevc = false
    if di <> invalid
        hi = di.CanDecodeVideo({ Codec: "hevc" })
        if hi <> invalid and hi.result = true then canHevc = true
    end if
    is4k = TriboonDeviceSupports4k()
    maxH = 1080
    if is4k then maxH = 2160
    return {
        mkv: false,
        mp4: true,
        h264: true,
        hevc: canHevc,
        uhd: is4k,
        maxHeight: maxH,
        aac: true,
        ac3: false,
        eac3: false,
        dts: false,
        hls: true
    }
end function

function TriboonPickBestTrailer(videosObj as Dynamic) as Dynamic
    if videosObj = invalid or type(videosObj) <> "roAssociativeArray" then return invalid
    results = videosObj.results
    if results = invalid or type(results) <> "roArray" or results.Count() = 0 then return invalid
    best = invalid
    bestScore = -1
    for each v in results
        if v = invalid or v.key = invalid or v.key.ToStr().Trim() = "" then continue for
        site = ""
        if v.site <> invalid then site = LCase(v.site.ToStr().Trim())
        if site <> "youtube" and site <> "vimeo" then continue for
        vType = ""
        if v.type <> invalid then vType = LCase(v.type.ToStr().Trim())
        if vType <> "trailer" and vType <> "teaser" then continue for
        score = 0
        if vType = "trailer" then score = score + 60 else score = score + 10
        if v.official = true then score = score + 50
        if site = "youtube" then score = score + 20
        vName = ""
        if v.name <> invalid then vName = LCase(v.name.ToStr())
        if Instr(1, vName, "official trailer") > 0 then score = score + 30
        if score > bestScore
            bestScore = score
            best = { key: v.key.ToStr().Trim(), site: site, name: vName }
        end if
    end for
    return best
end function

function TriboonBuildSubtitleTracks(baseOrigin as String, playRes as Object, meta as Dynamic) as Object
    tracks = []
    if playRes = invalid then return tracks
    st = ""
    if playRes.streamToken <> invalid then st = playRes.streamToken.ToStr()
    mountId = ""
    if playRes.mountId <> invalid and playRes.mountId.ToStr() <> ""
        mountId = playRes.mountId.ToStr()
    else if playRes.id <> invalid and playRes.id.ToStr() <> ""
        mountId = playRes.id.ToStr()
    else if playRes.tracksUrl <> invalid
        tu = playRes.tracksUrl.ToStr()
        if Left(tu, 12) = "/api/tracks/" then mountId = Mid(tu, 13)
    end if
    if mountId = "" or st = "" then return tracks

    tokEnc = st.EncodeUriComponent()
    ' 1. Same-release sidecar subtitles (exact release match, zero sync drift)
    if playRes.releaseSubs <> invalid and type(playRes.releaseSubs) = "roArray"
        for each rs in playRes.releaseSubs
            if rs <> invalid and rs.id <> invalid
                langCode = "eng"
                lbl = "Release Subtitle"
                if rs.lang <> invalid and rs.lang.ToStr() <> ""
                    langCode = LCase(Left(rs.lang.ToStr(), 3))
                    lbl = UCase(rs.lang.ToStr()) + " (Release)"
                end if
                if rs.label <> invalid and rs.label.ToStr() <> "" then lbl = rs.label.ToStr()
                u = TriboonResolveUrl(baseOrigin, "/api/releasesub/" + mountId + "/" + rs.id.ToStr() + "?t=" + tokEnc + "&format=srt")
                tracks.Push({ Language: langCode, Description: lbl, TrackName: u })
            end if
        end for
    end if

    ' 2. Online subtitles (Wyzie / OpenSubtitles SRT via Triboon server — lazy-fetched by Roku only when selected)
    extraQ = ""
    if meta <> invalid and type(meta) = "roAssociativeArray"
        if meta.tmdbId <> invalid and Int(Val(meta.tmdbId.ToStr())) > 0
            extraQ = extraQ + "&tmdb=" + Int(Val(meta.tmdbId.ToStr())).ToStr()
        end if
        if meta.season <> invalid and meta.episode <> invalid
            extraQ = extraQ + "&season=" + Int(Val(meta.season.ToStr())).ToStr() + "&episode=" + Int(Val(meta.episode.ToStr())).ToStr()
        end if
    end if
    enUrl = TriboonResolveUrl(baseOrigin, "/api/ossubs/" + mountId + "?t=" + tokEnc + "&lang=en&format=srt" + extraQ)
    faUrl = TriboonResolveUrl(baseOrigin, "/api/ossubs/" + mountId + "?t=" + tokEnc + "&lang=fa&format=srt" + extraQ)
    esUrl = TriboonResolveUrl(baseOrigin, "/api/ossubs/" + mountId + "?t=" + tokEnc + "&lang=es&format=srt" + extraQ)
    tracks.Push({ Language: "eng", Description: "English (Online)", TrackName: enUrl })
    ' StandardMessageDialog uses a fixed system font without Persian glyphs.
    tracks.Push({ Language: "fas", Description: "Persian (Online)", TrackName: faUrl })
    tracks.Push({ Language: "spa", Description: "Spanish (Online)", TrackName: esUrl })
    return tracks
end function

function TriboonServerSupportsHlsTs(serverInfo as Dynamic) as Boolean
    if serverInfo = invalid or type(serverInfo) <> "roAssociativeArray" then return true
    if serverInfo.hlsTs = true then return true
    if serverInfo.version = invalid then return true
    ver = serverInfo.version.ToStr().Trim()
    if ver = "" then return true
    if Left(LCase(ver), 1) = "v" then ver = Mid(ver, 2)
    parts = ver.Split(".")
    if parts.Count() < 2 then return true
    maj = Int(Val(parts[0]))
    min = Int(Val(parts[1]))
    pat = 0
    if parts.Count() >= 3 then pat = Int(Val(parts[2]))
    ' Server MPEG-TS HLS (fmt=ts) landed in v3.6.11. Earlier servers ignore fmt=ts and serve
    ' fMP4 HLS segments, which Roku's native HLS player plays with audio="none" (silent video).
    if maj > 3 then return true
    if maj < 3 then return false
    if min > 6 then return true
    if min < 6 then return false
    return pat >= 11
end function

function TriboonPreferredVodStream(baseOrigin as String, playRes as Object, startSec as Integer, allowHlsTs = true as Boolean) as Object
    list = TriboonOrderedVodStreams(baseOrigin, playRes, startSec, allowHlsTs)
    if list.Count() > 0 then return list[0]
    return { url: "", streamFormat: "hls" }
end function

' HLS session and keyframe requests both append raw values to an existing query.
function TriboonUrlEncode(value as String) as String
    return value.EncodeUriComponent()
end function

' BrightScript normalizes unquoted identifiers and dot assignments to
' lowercase. Keep the HTTP contract case-sensitive without changing the
' profile, metadata or player objects used by the rest of the channel.
function TriboonApiJson(body as Object) as String
    names = {}
    for each fieldName in ["sessionId", "tmdbId", "mediaType", "profileId", "pickKey", "maxResolutionRank", "preferResolutionRank", "maxHeight", "writerId", "deviceName", "episodeTitle", "libId", "showIdx", "episodeIdx", "liveRecent", "catalogLanguage", "hideComingSoon"]
        names[LCase(fieldName)] = fieldName
    end for
    return FormatJson(TriboonApiFields(body, names))
end function

function TriboonApiFields(value as Dynamic, names as Object) as Dynamic
    if type(value) = "roArray"
        entries = []
        for each item in value
            entries.Push(TriboonApiFields(item, names))
        end for
        return entries
    end if
    if type(value) <> "roAssociativeArray" then return value
    fields = {}
    for each k in value
        fieldName = names[LCase(k)]
        if fieldName = invalid then fieldName = k
        fields[fieldName] = TriboonApiFields(value[k], names)
    end for
    return fields
end function

function TriboonVodNeedsVideoEncode(playRes as Object, caps as Object) as Boolean
    ' Catalog plays include release attributes. Local files only have the mounted name.
    names = ""
    if playRes.name <> invalid then names = playRes.name.ToStr()
    if type(playRes.candidate) = "roAssociativeArray"
        if playRes.candidate.name <> invalid then names = names + " " + playRes.candidate.name.ToStr()
        attrs = playRes.candidate.attributes
        if type(attrs) = "roAssociativeArray"
            if not caps.hevc and attrs.codec = "hevc" then return true
            if not caps.uhd and attrs.resolutionRank = 4 then return true
        end if
    end if
    if not caps.hevc and CreateObject("roRegex", "\b(hevc|[xh]\.?265)\b", "i").IsMatch(names) then return true
    if not caps.uhd and CreateObject("roRegex", "\b(2160p|4k|uhd)\b", "i").IsMatch(names) then return true
    return false
end function

function TriboonOrderedVodStreams(baseOrigin as String, playRes as Object, startSec as Integer, allowHlsTs = true as Boolean) as Object
    list = []
    if playRes = invalid then return list

    fileName = ""
    if playRes.name <> invalid then fileName = LCase(playRes.name.ToStr())
    directMp4 = (Right(fileName, 4) = ".mp4" or Right(fileName, 4) = ".m4v" or Right(fileName, 4) = ".mov")
    playMethod = ""
    if playRes.playback <> invalid and type(playRes.playback) = "roAssociativeArray"
        if playRes.playback.method <> invalid
            playMethod = LCase(playRes.playback.method.ToStr())
        else if playRes.playback.mode <> invalid
            playMethod = LCase(playRes.playback.mode.ToStr())
        end if
    end if

    caps = TriboonRokuCaps()
    needsEncode = false
    if allowHlsTs and playRes.hlsUrl <> invalid and playRes.hlsUrl <> "" and playRes.transcodeUrl <> invalid and playRes.transcodeUrl <> ""
        needsEncode = TriboonVodNeedsVideoEncode(playRes, caps)
    end if
    ' 1. The server's direct MP4 decision checks audio but can still include unsupported video.
    if directMp4 and playMethod = "direct" and not needsEncode and playRes.streamUrl <> invalid and playRes.streamUrl <> ""
        TriboonAppendLiveCandidate(list, baseOrigin, playRes.streamUrl, "mp4")
    end if

    ' 2. When connected to a server >= v3.6.11 (fmt=ts supported), prefer full-timeline MPEG-TS VOD HLS
    '    with forced stereo 48kHz AAC-LC (vod=1&noPad=1&audioSafe=1&fmt=ts).
    '    When connected to an older server (< v3.6.11) that lacks fmt=ts, /api/hls serves fMP4 segments
    '    which Roku drops audio on (audio="none") — so prefer stereo-AAC remux/transcode MP4 first.
    if allowHlsTs and playRes.hlsUrl <> invalid and playRes.hlsUrl <> ""
        hlsBase = TriboonResolveUrl(baseOrigin, playRes.hlsUrl)
        sep = "?"
        if Instr(1, hlsBase, "?") > 0 then sep = "&"
        psQ = ""
        if Instr(1, hlsBase, "&ps=") = 0 and Instr(1, hlsBase, "?ps=") = 0 and playRes.sessionId <> invalid and playRes.sessionId.ToStr() <> ""
            psQ = "&ps=" + TriboonUrlEncode(playRes.sessionId.ToStr())
        end if
        startQ = ""
        if startSec > 1 then startQ = "&start=" + startSec.ToStr()
        ' An unsupported HEVC copy would auto-promote to the same 1080p session.
        ' Request it explicitly so resume skips the copy-only keyframe lookup.
        if not needsEncode
            TriboonAppendLiveCandidate(list, baseOrigin, hlsBase + sep + "vod=1&noPad=1&audioSafe=1&fmt=ts" + psQ + startQ, "hls")
        end if
        TriboonAppendLiveCandidate(list, baseOrigin, hlsBase + sep + "vod=1&noPad=1&transcode=1&height=1080&audioSafe=1&fmt=ts" + psQ + startQ, "hls")
        ' Older TS servers scaled by height alone, so a wide 1080p encode could exceed 1920 pixels.
        if not caps.uhd or needsEncode
            TriboonAppendLiveCandidate(list, baseOrigin, hlsBase + sep + "vod=1&noPad=1&transcode=1&height=720&audioSafe=1&fmt=ts" + psQ + startQ, "hls")
        end if
        if not needsEncode
            TriboonAppendLiveCandidate(list, baseOrigin, hlsBase + sep + "audioSafe=1&fmt=ts" + psQ + startQ, "hls")
        end if
    end if

    ' 3. When connected to an older server (< v3.6.11, no fmt=ts MPEG-TS HLS), prefer direct streamUrl
    '    (MKV/MP4) BEFORE non-Rangeable chunked fMP4 remux/transcode and BEFORE legacy fMP4 HLS:
    '    Roku drops audio on fMP4 HLS (audio="none") and errors on non-Rangeable chunked fMP4 pipes,
    '    whereas direct MKV/MP4 plays immediately with Dolby AC-3/E-AC-3 audio on Streambars/AVRs and
    '    AAC/MP3 audio on stereo TVs.
    if not allowHlsTs and playRes.streamUrl <> invalid and playRes.streamUrl <> ""
        fmt = "mkv"
        if directMp4 then fmt = "mp4"
        TriboonAppendLiveCandidate(list, baseOrigin, playRes.streamUrl, fmt)
    end if

    ' 3b. Stereo-AAC Remux MP4 fallback
    if playRes.remuxUrl <> invalid and playRes.remuxUrl <> ""
        remuxBase = TriboonResolveUrl(baseOrigin, playRes.remuxUrl)
        rSep = "?"
        if Instr(1, remuxBase, "?") > 0 then rSep = "&"
        rStartQ = ""
        if startSec > 1 then rStartQ = "&start=" + startSec.ToStr()
        TriboonAppendLiveCandidate(list, baseOrigin, remuxBase + rSep + "audioSafe=1" + rStartQ, "mp4")
    end if

    ' 3c. Stereo-AAC Transcode MP4 fallback (older servers)
    if not allowHlsTs and playRes.transcodeUrl <> invalid and playRes.transcodeUrl <> ""
        tcBase = TriboonResolveUrl(baseOrigin, playRes.transcodeUrl)
        tSep = "?"
        if Instr(1, tcBase, "?") > 0 then tSep = "&"
        tStartQ = ""
        if startSec > 1 then tStartQ = "&start=" + startSec.ToStr()
        TriboonAppendLiveCandidate(list, baseOrigin, tcBase + tSep + "height=1080&audioSafe=1" + tStartQ, "mp4")
    end if

    ' 4. Direct streamUrl fallback (when allowHlsTs = true)
    if allowHlsTs and playRes.streamUrl <> invalid and playRes.streamUrl <> ""
        fmt = "mkv"
        if directMp4 then fmt = "mp4"
        TriboonAppendLiveCandidate(list, baseOrigin, playRes.streamUrl, fmt)
    end if

    ' 5. Legacy fMP4 HLS as absolute last resort when server < v3.6.11
    if not allowHlsTs and playRes.hlsUrl <> invalid and playRes.hlsUrl <> ""
        hlsBase = TriboonResolveUrl(baseOrigin, playRes.hlsUrl)
        sep = "?"
        if Instr(1, hlsBase, "?") > 0 then sep = "&"
        startQ = ""
        if startSec > 1 then startQ = "&start=" + startSec.ToStr()
        TriboonAppendLiveCandidate(list, baseOrigin, hlsBase + sep + "vod=1&noPad=1&audioSafe=1&fmt=ts" + startQ, "hls")
    end if

    return list
end function

function TriboonOrderedLiveStreams(baseOrigin as String, playRes as Object) as Object
    list = []
    if playRes = invalid then return list

    TriboonAppendLiveCandidate(list, baseOrigin, playRes.hlsUrl, "hls")
    if playRes.nativeMime <> invalid
        mime = LCase(playRes.nativeMime.ToStr())
        if Instr(1, mime, "mpegurl") > 0 or Instr(1, mime, "m3u8") > 0
            TriboonAppendLiveCandidate(list, baseOrigin, playRes.nativeUrl, "hls")
        end if
    end if
    TriboonAppendLiveCandidate(list, baseOrigin, playRes.nativeFallbackUrl, "hls")
    TriboonAppendLiveCandidate(list, baseOrigin, playRes.nativeUrl, "hls")
    TriboonAppendLiveCandidate(list, baseOrigin, playRes.streamUrl, "mp4")
    return list
end function

sub TriboonAppendLiveCandidate(list as Object, baseOrigin as String, rawUrl as Dynamic, fmt as String)
    if rawUrl = invalid then return
    resolved = TriboonResolveUrl(baseOrigin, rawUrl)
    if resolved = "" then return
    for each existing in list
        if existing.url = resolved then return
    end for
    list.Push({ url: resolved, streamFormat: fmt })
end sub

function TriboonVodCandidateLabel(rawUrl as Dynamic, streamFormat as String) as String
    u = ""
    if rawUrl <> invalid then u = LCase(rawUrl.ToStr())
    if Instr(1, u, "/api/hls/") > 0
        if Instr(1, u, "transcode=1") > 0 and Instr(1, u, "height=720") > 0 then return "hls-tc-ts-720"
        if Instr(1, u, "transcode=1") > 0 then return "hls-tc-ts"
        if Instr(1, u, "vod=1") > 0 and Instr(1, u, "fmt=ts") > 0 then return "hls-vod-ts"
        if Instr(1, u, "fmt=ts") > 0 then return "hls-roll-ts"
        return "hls-fmp4"
    else if Instr(1, u, "/api/remux/") > 0
        return "remux-mp4"
    else if Instr(1, u, "/api/transcode/") > 0
        return "transcode-mp4"
    else if Instr(1, u, "/api/stream/") > 0
        return "direct-" + streamFormat
    end if
    return streamFormat
end function

function TriboonRegRead(key as String) as String
    sec = CreateObject("roRegistrySection", "TriboonAuth")
    if sec.Exists(key) then return sec.Read(key)
    return ""
end function

sub TriboonRegWrite(key as String, value as String)
    sec = CreateObject("roRegistrySection", "TriboonAuth")
    if value = ""
        if sec.Exists(key) then sec.Delete(key)
    else
        sec.Write(key, value)
    end if
    sec.Flush()
end sub

function TriboonTmdbImage(pathVal as Dynamic, sizeStr as String) as String
    if pathVal = invalid then return ""
    p = pathVal.ToStr().Trim()
    if p = "" then return ""
    if Left(LCase(p), 4) = "http" then return p
    return "https://image.tmdb.org/t/p/" + sizeStr + p
end function

function TriboonEpochMsToSec(msVal as Dynamic) as Integer
    if msVal = invalid then return 0
    t = type(msVal)
    if t = "roLongInteger" or t = "LongInteger"
        return Int(msVal / 1000&)
    else if t = "roDouble" or t = "Double"
        return Int(msVal / 1000.0#)
    else if t = "roInt" or t = "roInteger" or t = "Integer"
        return msVal
    else if t = "roString" or t = "String"
        s = msVal.Trim()
        dotPos = Instr(1, s, ".")
        if dotPos > 0 then s = Left(s, dotPos - 1)
        if Len(s) >= 12 then return Val(Left(s, Len(s) - 3), 10)
        return Val(s, 10)
    end if
    return Int(Cdbl(msVal) / 1000.0#)
end function

function TriboonFormatClockMs(msVal as Dynamic) as String
    sec = TriboonEpochMsToSec(msVal)
    if sec <= 0 then return ""
    dt = CreateObject("roDateTime")
    dt.FromSeconds(sec)
    dt.ToLocalTime()
    hr = dt.GetHours()
    mn = dt.GetMinutes()
    ampm = "AM"
    if hr >= 12 then ampm = "PM"
    hr12 = hr mod 12
    if hr12 = 0 then hr12 = 12
    mStr = mn.ToStr()
    if mn < 10 then mStr = "0" + mStr
    return hr12.ToStr() + ":" + mStr + " " + ampm
end function

function TriboonExtractGuideNowNext(progs as Dynamic) as Object
    out = { nowTitle: "", nowTime: "", nowDesc: "", nowPct: 0.0, nextTitle: "", nextTime: "" }
    if progs = invalid or type(progs) <> "roArray" or progs.Count() = 0 then return out
    nowDt = CreateObject("roDateTime")
    nowSec = nowDt.AsSeconds()
    nowIdx = -1
    for i = 0 to progs.Count() - 1
        p = progs[i]
        if p <> invalid and p.start <> invalid and p.stop <> invalid
            stSec = TriboonEpochMsToSec(p.start)
            enSec = TriboonEpochMsToSec(p.stop)
            if stSec > 0 and stSec <= nowSec and enSec > nowSec
                nowIdx = i
                exit for
            end if
        end if
    end for
    if nowIdx >= 0
        cur = progs[nowIdx]
        if cur.title <> invalid then out.nowTitle = cur.title.ToStr().Trim()
        if cur.desc <> invalid then out.nowDesc = cur.desc.ToStr().Trim()
        stSec = TriboonEpochMsToSec(cur.start)
        enSec = TriboonEpochMsToSec(cur.stop)
        out.nowTime = TriboonFormatClockMs(cur.start) + " – " + TriboonFormatClockMs(cur.stop)
        if enSec > stSec
            pct = (nowSec - stSec) / (enSec - stSec)
            if pct < 0.0 then pct = 0.0
            if pct > 1.0 then pct = 1.0
            out.nowPct = pct
        end if
        if nowIdx + 1 < progs.Count()
            nx = progs[nowIdx + 1]
            if nx <> invalid and nx.title <> invalid
                out.nextTitle = nx.title.ToStr().Trim()
                if nx.start <> invalid then out.nextTime = "Up next • " + TriboonFormatClockMs(nx.start)
            end if
        end if
    else
        for each p in progs
            if p <> invalid and p.start <> invalid and TriboonEpochMsToSec(p.start) > nowSec
                if p.title <> invalid then out.nextTitle = p.title.ToStr().Trim()
                out.nextTime = "Up next • " + TriboonFormatClockMs(p.start)
                exit for
            end if
        end for
    end if
    return out
end function

function TriboonMovieComingSoonInfo(detailObj as Dynamic) as Object
    out = { comingSoon: false, dateStr: "", label: "" }
    if detailObj = invalid or type(detailObj) <> "roAssociativeArray" then return out

    nowDt = CreateObject("roDateTime")
    nowSec = nowDt.AsSeconds()
    todayStr = Left(nowDt.ToISOString(), 10)

    st = ""
    if detailObj.status <> invalid then st = LCase(detailObj.status.ToStr().Trim())
    relStr = ""
    if detailObj.release_date <> invalid then relStr = Left(detailObj.release_date.ToStr().Trim(), 10)

    if st = "rumored" or st = "planned" or st = "in production" or st = "post production"
        out.comingSoon = true
        if Len(relStr) = 10 and relStr > todayStr then out.dateStr = relStr
    else if Len(relStr) = 10 and relStr > todayStr
        out.comingSoon = true
        out.dateStr = relStr
    else if detailObj.release_dates <> invalid and type(detailObj.release_dates) = "roAssociativeArray" and detailObj.release_dates.results <> invalid and type(detailObj.release_dates.results) = "roArray"
        hasPastHome = false
        earliestFutureHome = ""
        hasTheatrical = false
        for each country in detailObj.release_dates.results
            if country <> invalid and country.release_dates <> invalid and type(country.release_dates) = "roArray"
                for each rd in country.release_dates
                    if rd <> invalid and rd.type <> invalid and rd.release_date <> invalid
                        rType = Int(Val(rd.type.ToStr()))
                        d10 = Left(rd.release_date.ToStr().Trim(), 10)
                        if Len(d10) = 10
                            if rType = 4 or rType = 5 or rType = 6
                                if d10 <= todayStr
                                    hasPastHome = true
                                else if earliestFutureHome = "" or d10 < earliestFutureHome
                                    earliestFutureHome = d10
                                end if
                            else if rType = 2 or rType = 3
                                hasTheatrical = true
                            end if
                        end if
                    end if
                end for
            end if
        end for
        if not hasPastHome
            if earliestFutureHome <> ""
                out.comingSoon = true
                out.dateStr = earliestFutureHome
            else if hasTheatrical and Len(relStr) = 10
                relDt = CreateObject("roDateTime")
                relDt.FromISO8601String(relStr + "T00:00:00Z")
                ageDays = (nowSec - relDt.AsSeconds()) / 86400
                if ageDays >= -365 and ageDays <= 55
                    out.comingSoon = true
                end if
            end if
        end if
    end if

    if out.comingSoon
        if out.dateStr <> ""
            out.label = "Coming Soon • " + out.dateStr
        else
            out.label = "Coming Soon"
        end if
    end if
    return out
end function

function TriboonSearchMatchRank(titleRaw as Dynamic, queryRaw as String) as Integer
    if titleRaw = invalid then return 0
    t = LCase(titleRaw.ToStr().Trim())
    q = LCase(queryRaw.Trim())
    if t = "" or q = "" then return 0
    if t = q then return 100
    if Left(t, Len(q)) = q then return 88
    stripped = t
    if Left(stripped, 4) = "the "
        stripped = Mid(stripped, 5)
    else if Left(stripped, 2) = "a "
        stripped = Mid(stripped, 3)
    else if Left(stripped, 3) = "an "
        stripped = Mid(stripped, 4)
    end if
    if Left(stripped, Len(q)) = q then return 80
    if Instr(1, t, " " + q) > 0 or Instr(1, t, ": " + q) > 0 or Instr(1, t, "-" + q) > 0 then return 68
    if Instr(1, t, q) > 0 then return 48
    return 18
end function

function TriboonFormatSuggestMeta(yearVal as Dynamic, kindTag as String) as String
    metaParts = []
    yr = 0
    if yearVal <> invalid then yr = Int(Val(yearVal.ToStr()))
    if yr > 1900 and yr < 2100 then metaParts.Push(yr.ToStr())
    if kindTag <> "" then metaParts.Push(kindTag)
    return metaParts.Join(" · ")
end function

function TriboonFormatSuggestLabel(titleRaw as Dynamic, yearVal as Dynamic, kindTag as String) as String
    t = ""
    if titleRaw <> invalid then t = titleRaw.ToStr().Trim()
    if t = "" then return ""
    if Len(t) > 30 then t = Left(t, 28).Trim() + "..."
    meta = TriboonFormatSuggestMeta(yearVal, kindTag)
    suffix = ""
    if meta <> "" then suffix = "  (" + meta + ")"
    return TriboonFormatText(t) + suffix
end function
