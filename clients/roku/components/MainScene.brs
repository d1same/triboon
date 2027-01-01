sub init()
    m.serverUrl = TriboonRegRead("serverUrl")
    m.serverVersion = TriboonRegRead("serverVersion")
    m.serverSupportsHlsTs = true
    if m.serverVersion <> "" then m.serverSupportsHlsTs = TriboonServerSupportsHlsTs({ version: m.serverVersion })
    m.authToken = TriboonRegRead("authToken")
    m.profileId = TriboonRegRead("profileId")
    if m.profileId = "" then m.profileId = "default"
    m.skipProfilePicker = (TriboonRegRead("skipProfilePicker") = "1")
    m.pickedProfileThisSession = false
    m.currentUser = invalid
    m.activeView = "connect"
    m.activeTab = "home"
    m.navFocusIdx = 1
    m.navScrollOffset = 0
    m.tabEntries = []
    m.connectBtnIdx = 0
    m.loginBtnIdx = 0
    m.detailBtnIdx = 0
    m.detailBtnCount = 2
    m.profileFocusIdx = 0
    m.profileCount = 0
    m.lastBackdropUrl = ""
    m.qcCode = ""
    m.pendingLoginName = ""
    m.pending2faChallenge = ""
    m.pendingWatchResume = invalid
    m.detailContext = invalid
    m.playContext = invalid
    m.liveCandidates = []
    m.liveCandidateIdx = 0
    m.vodCandidates = []
    m.vodCandidateIdx = 0
    m.liveChannels = []
    m.liveChannelPos = -1
    diPref = CreateObject("roDeviceInfo")
    prefUuid = ""
    if diPref <> invalid then prefUuid = diPref.GetRandomUUID()
    if prefUuid = invalid or prefUuid = "" then prefUuid = CreateObject("roDateTime").AsSeconds().ToStr()
    m.prefWriterId = "roku_" + Left(prefUuid, 16)
    m.prefWriteSeq = 0
    m.watchWriterId = "roku_w_" + Left(prefUuid, 16)
    m.watchWriteSeq = 0
    m.pendingTasks = {}
    m.homeRowsCache = {}
    m.discoverTabCache = {}
    m.discoverTabSeq = 0
    m.calendarTabCache = {}
    m.calendarTabSeq = 0
    m.calendarUpcoming = []
    m.calendarShowQueried = {}
    m.calendarTvQueue = []
    m.calendarTvActive = 0
    m.searchCache = {}
    m.searchSuggestItems = []
    m.searchTrendingCache = invalid
    m.searchLastFocusZone = "keyboard"
    m.searchDraft = ""
    m.searchReqQuery = ""
    m.homeLibsMeta = []
    m.librariesMeta = []
    m.menuPrefs = invalid
    m.catalogLanguage = "all"
    ' "1" hides titles that are not out yet, "0" shows them, "" lets the server use the profile's saved choice.
    m.hideComingSoon = ""
    m.comingSoonSaveTag = ""
    m.comingSoonUnsaved = {}
    ' These choices belong to the TV, independent of the profile's shared menu.
    m.watchlistRowsMode = (TriboonRegRead("watchlistLayout") = "rows")
    m.catalogRowsMode = (TriboonRegRead("catalogLayout") = "rows")
    m.showBrowseBackdrop = (TriboonRegRead("browseBackdrop") <> "off")
    m.rowsMode = false
    m.browsePageSize = 21
    m.menuEditorOpen = false
    m.menuEditorReturnTo = "account"
    m.menuEditorEntries = []
    m.browseHasRows = false
    m.videoHasPlayed = false
    m.videoSwitching = false
    m.playSeq = 0
    m.activePlaySeq = 0
    m.issueSeq = 0
    m.playStopSeq = 0
    m.suppressNextOk = false
    m.suppressOkTimer = CreateObject("roTimespan")
    m.epgReqKey = ""
    m.liveEpgCache = {}
    m.liveGroups = []
    m.liveAllChannels = []
    m.liveFavIds = {}
    m.liveSearchQuery = ""
    m.lastLiveChannel = invalid
    m.liveRecentChannels = []
    m.liveDwellSpan = invalid
    m.liveDwellIntentional = false
    m.nextTuneFromZap = false
    m.nextTuneFromFailover = false
    m.liveFailoverTried = {}
    m.liveFailoverHops = 0
    m.liveRightDown = false
    m.liveRightHeld = false
    m.liveRightHoldTimer = CreateObject("roSGNode", "Timer")
    m.liveRightHoldTimer.duration = 0.42
    m.liveRightHoldTimer.repeat = false
    m.liveRightHoldTimer.observeField("fire", "onLiveRightHoldFired")
    m.recentPickerItems = []
    m.liveSelectedCatIdx = 0
    m.liveGuideBatchCache = {}
    m.liveGuideLoadedBatches = {}
    m.liveGuidePageStart = 0
    m.liveGuideRendering = false
    m.liveGuideBatchSeq = 0
    m.lastSearchQuery = ""
    m.actionMenuMode = ""
    m.actionMenuData = []
    m.sourcePickCandidates = []
    m.sourcePickCtx = invalid
    m.filterBtnIdx = 0
    resetWatchlistFilters()
    m.catalogFilters = {
        movies: { genreId: "", genreName: "All", sortKey: "default", sortLabel: "Default", watchFilter: "all", watchLabel: "All" },
        tv: { genreId: "", genreName: "All", sortKey: "default", sortLabel: "Default", watchFilter: "all", watchLabel: "All" }
    }
    m.tmdbGenres = { movie: [], tv: [] }
    m.discoverCache = {}
    m.discoverReqSeq = 0
    m.discoverBaseQuery = ""
    m.discoverMediaType = "movie"
    m.discoverStartPage = 1
    m.discoverNextPage = 1
    m.discoverMaxPages = 25
    m.discoverInflight = 0
    m.discoverDone = false
    m.discoverRenderedPages = {}
    m.discoverSeenIds = {}
    m.pendingBackdropUrl = ""
    m.libViewReqSeq = 0
    resetLibraryPages()
    m.watchedMap = {}
    m.watchedShowIds = {}
    m.watchedItems = []
    m.watchPlaces = {}
    m.lastPlaceKey = ""
    m.lastPlaceClock = CreateObject("roTimespan")
    m.startOver = false
    m.localArtByKey = {}

    bindNodes()
    setupControls()

    ' Roku certification beacon: must fire before any AppDialogInitiate beacon.
    m.top.signalBeacon("AppLaunchComplete")

    if m.serverUrl <> "" and m.authToken <> ""
        showView("browse")
        m.browseStatus.text = "Connecting to " + m.serverUrl + "..."
        apiRequest("server_info", "GET", "/api/server", invalid, false, 10)
        fetchMe()
    else if m.serverUrl <> ""
        showView("login")
        apiRequest("server_info", "GET", "/api/server", invalid, false, 10)
        startQuickConnect()
    else
        showView("connect")
    end if
end sub

sub bindNodes()
    m.connectView = m.top.findNode("connectView")
    m.connectServerDisplay = m.top.findNode("connectServerDisplay")
    m.connectButtons = m.top.findNode("connectButtons")
    m.connBtnFocus = [m.top.findNode("connBtnFocus0"), m.top.findNode("connBtnFocus1")]
    m.connBtnIdle = [m.top.findNode("connBtnIdle0"), m.top.findNode("connBtnIdle1")]
    m.connBtnLbl = [m.top.findNode("connBtnLbl0"), m.top.findNode("connBtnLbl1")]
    m.connectStatus = m.top.findNode("connectStatus")

    m.connectionView = m.top.findNode("connectionView")
    m.connectionTitle = m.top.findNode("connectionTitle")
    m.connectionText = m.top.findNode("connectionText")
    m.connectionWhen = m.top.findNode("connectionWhen")
    m.connectionWire = m.top.findNode("connectionWire")
    m.connectionDot = m.top.findNode("connectionDot")
    m.connectionServerIcon = m.top.findNode("connectionServerIcon")
    m.connectionButtons = m.top.findNode("connectionButtons")
    m.connectionBtnFocus = [m.top.findNode("connectionBtnFocus0"), m.top.findNode("connectionBtnFocus1")]
    m.connectionBtnLbl = [m.top.findNode("connectionBtnLbl0"), m.top.findNode("connectionBtnLbl1")]
    m.connectionTimer = m.top.findNode("connectionTimer")
    m.connectionBtnIdx = 0
    m.connectionLeft = 0
    m.connectionAsking = false
    m.connectionStatus = 0
    m.connectFromConnection = false
    m.netNote = m.top.findNode("netNote")
    m.netNoteTimer = m.top.findNode("netNoteTimer")

    m.loginView = m.top.findNode("loginView")
    m.loginServerLabel = m.top.findNode("loginServerLabel")
    m.qcCodeLabel = m.top.findNode("qcCodeLabel")
    m.loginButtons = m.top.findNode("loginButtons")
    m.loginBtnFocus = [m.top.findNode("loginBtnFocus0"), m.top.findNode("loginBtnFocus1"), m.top.findNode("loginBtnFocus2")]
    m.loginBtnIdle = [m.top.findNode("loginBtnIdle0"), m.top.findNode("loginBtnIdle1"), m.top.findNode("loginBtnIdle2")]
    m.loginBtnLbl = [m.top.findNode("loginBtnLbl0"), m.top.findNode("loginBtnLbl1"), m.top.findNode("loginBtnLbl2")]
    m.loginStatus = m.top.findNode("loginStatus")

    m.profileView = m.top.findNode("profileView")
    m.profileCards = m.top.findNode("profileCards")
    m.profileHint = m.top.findNode("profileHint")
    m.profCards = []
    m.profGlows = []
    m.profInits = []
    m.profNames = []
    for i = 0 to 4
        m.profCards.Push(m.top.findNode("profCard" + i.ToStr()))
        m.profGlows.Push(m.top.findNode("profGlow" + i.ToStr()))
        m.profInits.Push(m.top.findNode("profInit" + i.ToStr()))
        m.profNames.Push(m.top.findNode("profName" + i.ToStr()))
    end for

    m.browseView = m.top.findNode("browseView")
    m.browseBackdrop = m.top.findNode("browseBackdrop")
    if m.browseBackdrop <> invalid then m.browseBackdrop.observeField("loadStatus", "onBrowseBackdropLoadStatus")
    m.backdropFadeAnim = m.top.findNode("backdropFadeAnim")
    m.browseSectionLabel = m.top.findNode("browseSectionLabel")
    m.browseHeroTitle = m.top.findNode("browseHeroTitle")
    m.heroBadges = m.top.findNode("heroBadges")
    m.heroBadgeGroups = [m.top.findNode("heroBadge0"), m.top.findNode("heroBadge1"), m.top.findNode("heroBadge2")]
    m.heroBadgeLabels = [m.top.findNode("heroBadgeLbl0"), m.top.findNode("heroBadgeLbl1"), m.top.findNode("heroBadgeLbl2")]
    m.browseHeroOverview = m.top.findNode("browseHeroOverview")

    m.navBar = m.top.findNode("navBar")
    m.sidebarBgCollapsed = m.top.findNode("sidebarBgCollapsed")
    m.sidebarBgExpanded = m.top.findNode("sidebarBgExpanded")
    m.sidebarBrandText = m.top.findNode("sidebarBrandText")
    m.sidebarMoreUp = m.top.findNode("sidebarMoreUp")
    m.sidebarMoreDown = m.top.findNode("sidebarMoreDown")
    m.sidebarCustomizeHint = m.top.findNode("sidebarCustomizeHint")
    m.navTabGroups = []
    m.navIconBgs = []
    m.navPillFocus = []
    m.navPillActive = []
    m.navIcons = []
    m.navLbls = []
    for i = 0 to 11
        m.navTabGroups.Push(m.top.findNode("navTab" + i.ToStr()))
        m.navIconBgs.Push(m.top.findNode("navIconBg" + i.ToStr()))
        m.navPillFocus.Push(m.top.findNode("navPillFocus" + i.ToStr()))
        m.navPillActive.Push(m.top.findNode("navPillActive" + i.ToStr()))
        m.navIcons.Push(m.top.findNode("navIcon" + i.ToStr()))
        m.navLbls.Push(m.top.findNode("navLbl" + i.ToStr()))
    end for
    m.browseStatus = m.top.findNode("browseStatus")
    m.browseFilterBar = m.top.findNode("browseFilterBar")
    m.filterBgs = [m.top.findNode("filterBg0"), m.top.findNode("filterBg1"), m.top.findNode("filterBg2")]
    m.filterAccents = [m.top.findNode("filterAccent0"), m.top.findNode("filterAccent1"), m.top.findNode("filterAccent2")]
    m.filterLbls = [m.top.findNode("filterLbl0"), m.top.findNode("filterLbl1"), m.top.findNode("filterLbl2")]
    m.browseRows = m.top.findNode("browseRows")
    m.browseGrid = m.top.findNode("browseGrid")
    m.liveGuideView = m.top.findNode("liveGuideView")
    m.liveGuideHeader = m.top.findNode("liveGuideHeader")
    m.liveGuideClock = m.top.findNode("liveGuideClock")
    m.liveGuideFocusTitle = m.top.findNode("liveGuideFocusTitle")
    m.liveGuideFocusDesc = m.top.findNode("liveGuideFocusDesc")
    m.liveGuideStatus = m.top.findNode("liveGuideStatus")
    m.liveCatList = m.top.findNode("liveCatList")
    m.liveGuideList = m.top.findNode("liveGuideList")
    m.searchView = m.top.findNode("searchView")
    m.searchHeader = m.top.findNode("searchHeader")
    m.searchHint = m.top.findNode("searchHint")
    m.searchStatus = m.top.findNode("searchStatus")
    m.searchKeyboard = m.top.findNode("searchKeyboard")
    m.searchKeyTip = m.top.findNode("searchKeyTip")
    m.searchSuggestHeader = m.top.findNode("searchSuggestHeader")
    m.searchSuggestEmpty = m.top.findNode("searchSuggestEmpty")
    m.searchSuggestList = m.top.findNode("searchSuggestList")
    m.searchResultsHeader = m.top.findNode("searchResultsHeader")
    m.searchResultsEmpty = m.top.findNode("searchResultsEmpty")
    m.searchResultsGrid = m.top.findNode("searchResultsGrid")

    m.detailView = m.top.findNode("detailView")
    m.detailBackdrop = m.top.findNode("detailBackdrop")
    m.detailPoster = m.top.findNode("detailPoster")
    m.detailTitle = m.top.findNode("detailTitle")
    m.detailBadgeGroups = [m.top.findNode("detailBadge0"), m.top.findNode("detailBadge1"), m.top.findNode("detailBadge2")]
    m.detailBadgeLabels = [m.top.findNode("detailBadgeLbl0"), m.top.findNode("detailBadgeLbl1"), m.top.findNode("detailBadgeLbl2")]
    m.detailOverview = m.top.findNode("detailOverview")
    m.detailButtons = m.top.findNode("detailButtons")
    m.detailBtnGroups = [m.top.findNode("detailBtn0"), m.top.findNode("detailBtn1"), m.top.findNode("detailBtn2"), m.top.findNode("detailBtn3"), m.top.findNode("detailBtn4")]
    m.detailBtnFocus = [m.top.findNode("detailBtnFocus0"), m.top.findNode("detailBtnFocus1"), m.top.findNode("detailBtnFocus2"), m.top.findNode("detailBtnFocus3"), m.top.findNode("detailBtnFocus4")]
    m.detailBtnIdle = [m.top.findNode("detailBtnIdle0"), m.top.findNode("detailBtnIdle1"), m.top.findNode("detailBtnIdle2"), m.top.findNode("detailBtnIdle3"), m.top.findNode("detailBtnIdle4")]
    m.detailBtnLbl0 = m.top.findNode("detailBtnLbl0")
    m.detailBtnIcons = [invalid, m.top.findNode("detailBtnIcon1"), m.top.findNode("detailBtnIcon2"), m.top.findNode("detailBtnIcon3"), m.top.findNode("detailBtnIcon4")]
    m.detailQualitySeg = m.top.findNode("detailQualitySeg")
    m.detailQualFocus = m.top.findNode("detailQualFocus")
    m.detailQualActiveIdle = m.top.findNode("detailQualActiveIdle")
    m.detailQualActiveFocus = m.top.findNode("detailQualActiveFocus")
    m.detailQualLbl1080 = m.top.findNode("detailQualLbl1080")
    m.detailQualLbl4k = m.top.findNode("detailQualLbl4k")
    m.detailSlotMap = []
    m.detailStatus = m.top.findNode("detailStatus")
    m.seasonTabs = m.top.findNode("seasonTabs")
    m.episodeRows = m.top.findNode("episodeRows")
    m.detailExtraRows = m.top.findNode("detailExtraRows")
    m.personView = m.top.findNode("personView")
    m.personStatus = m.top.findNode("personStatus")
    m.personPhoto = m.top.findNode("personPhoto")
    m.personGrid = m.top.findNode("personGrid")
    m.personGrid.observeField("itemFocused", "onPersonWorkFocused")
    m.personGrid.observeField("itemSelected", "onPersonWorkSelected")
    m.person = invalid
    m.detailActions = []
    m.detailHasExtras = false
    m.watchlistMap = {}
    m.profileProof = ""
    m.pendingPinProfile = invalid
    m.calendarTvQueue = []
    m.calendarTvActive = 0
    m.rokuSupports4k = TriboonDeviceSupports4k()
    savedQ = TriboonRegRead("quality_pref")
    if savedQ = "4" and m.rokuSupports4k
        m.qualityPref = 4
    else
        m.qualityPref = 3
    end if

    m.playerView = m.top.findNode("playerView")
    m.videoPlayer = m.top.findNode("videoPlayer")
    m.rtlCaption = m.top.findNode("rtlCaption")
    m.rtlText = m.top.findNode("rtlCaptionText")
    m.rtlPlate = m.top.findNode("rtlCaptionPlate")
    m.playerLoading = m.top.findNode("playerLoading")
    m.playerLoadingBg = m.top.findNode("playerLoadingBg")
    m.playerLoadingScrim = m.top.findNode("playerLoadingScrim")
    m.playerSpinner = m.top.findNode("playerSpinner")
    m.playerSpinnerAnim = m.top.findNode("playerSpinnerAnim")
    m.playerLoadingTitle = m.top.findNode("playerLoadingTitle")
    m.playerLoadingStatus = m.top.findNode("playerLoadingStatus")
    m.playerOverlay = m.top.findNode("playerOverlay")
    m.playerLiveBadge = m.top.findNode("playerLiveBadge")
    m.playerTitle = m.top.findNode("playerTitle")
    m.playerStatus = m.top.findNode("playerStatus")
    m.playerClock = m.top.findNode("playerClock")
    m.playerEndsAt = m.top.findNode("playerEndsAt")
    m.playerEpgCards = m.top.findNode("playerEpgCards")
    m.playerEpgNowWhen = m.top.findNode("playerEpgNowWhen")
    m.playerEpgNowTitle = m.top.findNode("playerEpgNowTitle")
    m.playerEpgNextCard = m.top.findNode("playerEpgNextCard")
    m.playerEpgNextWhen = m.top.findNode("playerEpgNextWhen")
    m.playerEpgNextTitle = m.top.findNode("playerEpgNextTitle")
    m.playerEpgLine = m.top.findNode("playerEpgLine")
    m.playerScrubGroup = m.top.findNode("playerScrubGroup")
    m.playerTimeElapsed = m.top.findNode("playerTimeElapsed")
    m.playerTimeTotal = m.top.findNode("playerTimeTotal")
    m.playerBarFill = m.top.findNode("playerBarFill")
    m.playerBarKnob = m.top.findNode("playerBarKnob")
    m.playerControls = m.top.findNode("playerControls")
    m.playerBtnHint = m.top.findNode("playerBtnHint")
    m.playerSkipPill = m.top.findNode("playerSkipPill")
    m.playerSkipBg = m.top.findNode("playerSkipBg")
    m.playerSkipLabel = m.top.findNode("playerSkipLabel")
    m.playerSkipCloseBg = m.top.findNode("playerSkipCloseBg")
    m.playerSkipCloseLabel = m.top.findNode("playerSkipCloseLabel")
    m.playerSkipSegments = []
    m.playerSkipUsed = {}
    m.activeSkipSegment = invalid
    m.playerSkipFocusIdx = 0
    m.hudBtnFocus = []
    m.hudBtnIdle = []
    m.hudIcons = []
    m.hudBtns = []
    for i = 0 to 6
        m.hudBtns.Push(m.top.findNode("hudBtn" + i.ToStr()))
        m.hudBtnFocus.Push(m.top.findNode("hudBtnFocus" + i.ToStr()))
        m.hudBtnIdle.Push(m.top.findNode("hudBtnIdle" + i.ToStr()))
        m.hudIcons.Push(m.top.findNode("hudIcon" + i.ToStr()))
    end for
    m.hudBtnIdx = 2
    m.hudVisible = false
    m.hudIdleTicks = 0
    m.hudTrackMode = ""
    m.hudTrackIds = []

    m.qcPollTimer = m.top.findNode("qcPollTimer")
    m.watchSaveTimer = m.top.findNode("watchSaveTimer")
    m.hudTickTimer = m.top.findNode("hudTickTimer")
    m.bufWatchdogTimer = m.top.findNode("bufWatchdogTimer")
    m.vodProgressTimer = m.top.findNode("vodProgressTimer")
    m.vodRetryTimer = m.top.findNode("vodRetryTimer")
    m.liveBackupTimer = m.top.findNode("liveBackupTimer")
    m.heroBackdropTimer = m.top.findNode("heroBackdropTimer")
    m.searchDebounceTimer = m.top.findNode("searchDebounceTimer")
    m.channelStore = m.top.findNode("channelStore")
    m.menuEditorOverlay = m.top.findNode("menuEditorOverlay")
    m.menuEditorTitle = m.top.findNode("menuEditorTitle")
    m.menuEditorHint = m.top.findNode("menuEditorHint")
    m.defaultEditorTitle = m.menuEditorTitle.text
    m.defaultEditorHint = m.menuEditorHint.text
    m.menuEditorList = m.top.findNode("menuEditorList")
    m.menuEditorStatus = m.top.findNode("menuEditorStatus")
    m.rfiEmail = ""
    m.dialogBeaconOpen = false
    m.pendingDeepLink = invalid
    m.profileReady = false
    m.linkedTitle = invalid
    m.linkedChannel = ""
end sub

sub setupControls()
    ' Apply bundled Vazirmatn fonts so both Persian and Latin render crisply everywhere
    rowFont = TriboonMakeFont(25, true)

    m.browseRows.rowLabelFont = rowFont
    m.browseRows.rowLabelColor = "0xF5F5F7FF"
    m.episodeRows.rowLabelFont = rowFont
    m.episodeRows.rowLabelColor = "0xF5F5F7FF"
    if m.detailExtraRows <> invalid
        m.detailExtraRows.rowLabelFont = rowFont
        m.detailExtraRows.rowLabelColor = "0xF5F5F7FF"
        m.detailExtraRows.observeField("rowItemSelected", "onDetailExtraSelected")
        m.detailExtraRows.observeField("rowItemFocused", "onDetailExtraFocused")
    end if

    m.tabEntries = [
        { key: "search", label: "Search", title: "SEARCH", icon: "pkg:/images/ui/ic-search.png" },
        { key: "home", label: "Home", title: "HOME", icon: "pkg:/images/ui/ic-home.png" },
        { key: "movies", label: "Movies", title: "MOVIES", icon: "pkg:/images/ui/ic-movies.png" },
        { key: "tv", label: "TV Shows", title: "TV SHOWS", icon: "pkg:/images/ui/ic-tv.png" },
        { key: "libraries", label: "Libraries", title: "LIBRARIES", icon: "pkg:/images/ui/ic-libraries.png" },
        { key: "livetv", label: "Live TV", title: "LIVE TV", icon: "pkg:/images/ui/ic-live.png" },
        { key: "account", label: "Account", title: "ACCOUNT", icon: "pkg:/images/ui/ic-account.png" }
    ]
    m.tabKeys = ["search", "home", "movies", "tv", "libraries", "livetv", "account"]
    m.tabTitles = ["SEARCH", "HOME", "MOVIES", "TV SHOWS", "LIBRARIES", "LIVE TV", "ACCOUNT"]
    updateNavBarVisuals(false)
    updateConnectButtonsVisuals()
    updateLoginButtonsVisuals()

    m.browseRows.observeField("rowItemSelected", "onBrowseItemSelected")
    m.browseRows.observeField("rowItemFocused", "onBrowseItemFocused")
    if m.browseGrid <> invalid
        m.browseGrid.observeField("itemSelected", "onBrowseGridItemSelected")
        m.browseGrid.observeField("itemFocused", "onBrowseGridItemFocused")
    end if
    if m.liveCatList <> invalid
        m.liveCatList.observeField("itemFocused", "onLiveCatFocused")
        m.liveCatList.observeField("itemSelected", "onLiveCatSelected")
    end if
    if m.liveGuideList <> invalid
        m.liveGuideList.observeField("itemFocused", "onLiveGuideRowFocused")
        m.liveGuideList.observeField("itemSelected", "onLiveGuideRowSelected")
    end if
    if m.searchSuggestList <> invalid
        m.searchSuggestList.observeField("itemFocused", "onSearchSuggestFocused")
        m.searchSuggestList.observeField("itemSelected", "onSearchSuggestSelected")
    end if
    if m.searchResultsGrid <> invalid
        m.searchResultsGrid.observeField("itemFocused", "onSearchResultFocused")
        m.searchResultsGrid.observeField("itemSelected", "onSearchResultSelected")
    end if
    if m.searchKeyboard <> invalid
        if m.searchKeyboard.textEditBox <> invalid
            m.searchKeyboard.textEditBox.hintText = "Search movies, TV, local & Live..."
            m.searchKeyboard.textEditBox.maxTextLength = 60
            m.searchKeyboard.textEditBox.width = 540
        end if
        m.searchKeyboard.observeField("text", "onSearchKeyboardTextChanged")
    end if
    if m.searchDebounceTimer <> invalid
        m.searchDebounceTimer.observeField("fire", "onSearchDebounceTick")
    end if
    if m.seasonTabs <> invalid
        m.seasonTabs.observeField("rowItemSelected", "onSeasonTabSelected")
        m.seasonTabs.observeField("rowItemFocused", "onSeasonTabFocused")
    end if
    m.episodeRows.observeField("rowItemSelected", "onEpisodeItemSelected")
    m.episodeRows.observeField("rowItemFocused", "onEpisodeItemFocused")
    if m.menuEditorList <> invalid
        m.menuEditorList.font = TriboonMakeFont(24, false)
        m.menuEditorList.focusedFont = TriboonMakeFont(24, true)
        m.menuEditorList.observeField("itemSelected", "onMenuEditorItemSelected")
    end if

    m.videoPlayer.observeField("state", "onVideoStateChanged")
    m.videoPlayer.observeField("position", "onVideoPositionChanged")
    m.vodProgressTimer.observeField("fire", "onVodProgressTick")
    m.vodRetryTimer.observeField("fire", "onVodRetry")
    m.liveBackupTimer.observeField("fire", "onLiveBackupTick")
    m.qcPollTimer.observeField("fire", "onQuickConnectPollTick")
    m.connectionTimer.observeField("fire", "onConnectionTick")
    m.netNoteTimer.observeField("fire", "askNetNote")
    m.watchSaveTimer.observeField("fire", "onWatchSaveTick")
    if m.hudTickTimer <> invalid
        m.hudTickTimer.observeField("fire", "onHudTick")
    end if
    if m.bufWatchdogTimer <> invalid
        m.bufWatchdogTimer.observeField("fire", "onBufWatchdogFire")
    end if
    if m.heroBackdropTimer <> invalid
        m.heroBackdropTimer.observeField("fire", "onHeroBackdropTick")
    end if
    if m.channelStore <> invalid
        m.channelStore.observeField("userData", "onRokuUserData")
    end if
end sub

sub setBadges(groups as Object, labels as Object, parts as Object)
    for i = 0 to 2
        g = groups[i]
        l = labels[i]
        if g = invalid or l = invalid then continue for
        if parts <> invalid and i < parts.Count() and parts[i] <> ""
            l.text = parts[i]
            g.visible = true
        else
            l.text = ""
            g.visible = false
        end if
    end for
end sub

sub updateConnectButtonsVisuals()
    for i = 0 to 1
        foc = (i = m.connectBtnIdx)
        if m.connBtnFocus[i] <> invalid then m.connBtnFocus[i].visible = foc
        if m.connBtnIdle[i] <> invalid then m.connBtnIdle[i].visible = true
        if m.connBtnLbl[i] <> invalid
            if foc then m.connBtnLbl[i].color = "0x14161AFF" else m.connBtnLbl[i].color = "0xEDEFF3FF"
        end if
    end for
end sub

sub updateLoginButtonsVisuals()
    for i = 0 to 2
        foc = (i = m.loginBtnIdx)
        if m.loginBtnFocus[i] <> invalid then m.loginBtnFocus[i].visible = foc
        if m.loginBtnIdle[i] <> invalid then m.loginBtnIdle[i].visible = true
        if m.loginBtnLbl[i] <> invalid
            if foc then m.loginBtnLbl[i].color = "0x14161AFF" else m.loginBtnLbl[i].color = "0xEDEFF3FF"
        end if
    end for
end sub

sub setDetailButtons(labels as Object)
    acts = []
    for i = 0 to labels.Count() - 1
        k = "icon"
        if i = 0 then k = "play"
        acts.Push({ id: "slot_" + i.ToStr(), kind: k, label: labels[i], icon: "pkg:/images/ui/ic-sources.png", hint: labels[i], active: false })
    end for
    setDetailActions(acts)
end sub

sub setDetailActions(actions as Object)
    m.detailActions = actions
    m.detailBtnCount = actions.Count()
    if m.detailBtnCount > 6 then m.detailBtnCount = 6
    if m.detailBtnIdx >= m.detailBtnCount then m.detailBtnIdx = 0
    m.detailSlotMap = []

    if m.detailQualitySeg <> invalid then m.detailQualitySeg.visible = false
    for s = 0 to 4
        if m.detailBtnGroups[s] <> invalid then m.detailBtnGroups[s].visible = false
    end for

    curX = 0
    gap = 12
    nextIconSlot = 1
    for i = 0 to m.detailBtnCount - 1
        act = actions[i]
        kind = "icon"
        if act.kind <> invalid then kind = act.kind.ToStr()
        if kind = "play"
            g = m.detailBtnGroups[0]
            if g <> invalid
                g.translation = [curX, 0]
                g.visible = true
            end if
            if m.detailBtnLbl0 <> invalid and act.label <> invalid then m.detailBtnLbl0.text = act.label
            m.detailSlotMap.Push({ kind: "play", slot: 0 })
            curX = curX + 176 + gap
        else if kind = "quality"
            if m.detailQualitySeg <> invalid
                m.detailQualitySeg.translation = [curX, 0]
                m.detailQualitySeg.visible = true
            end if
            m.detailSlotMap.Push({ kind: "quality", slot: -1 })
            curX = curX + 154 + gap
        else
            if nextIconSlot <= 4
                g = m.detailBtnGroups[nextIconSlot]
                ic = m.detailBtnIcons[nextIconSlot]
                if g <> invalid
                    g.translation = [curX, 0]
                    g.visible = true
                end if
                if ic <> invalid and act.icon <> invalid and act.icon.ToStr() <> ""
                    ic.uri = act.icon.ToStr()
                end if
                m.detailSlotMap.Push({ kind: "icon", slot: nextIconSlot })
                nextIconSlot = nextIconSlot + 1
                curX = curX + 52 + gap
            else
                m.detailSlotMap.Push({ kind: "none", slot: -1 })
            end if
        end if
    end for

    onBtns = (m.activeView = "detail" and not m.episodeRows.isInFocusChain() and (m.seasonTabs = invalid or not m.seasonTabs.isInFocusChain()) and (m.detailExtraRows = invalid or not m.detailExtraRows.isInFocusChain()))
    updateDetailButtonsVisuals(onBtns)
end sub

sub updateDetailFocusHint()
    if m.detailStatus = invalid or m.detailActions = invalid then return
    if m.detailBtnIdx < 0 or m.detailBtnIdx >= m.detailActions.Count() then return
    act = m.detailActions[m.detailBtnIdx]
    if act <> invalid and act.hint <> invalid
        m.detailStatus.text = act.hint.ToStr()
    end if
end sub

sub updateDetailButtonsVisuals(barHasFocus as Boolean)
    for i = 0 to m.detailBtnCount - 1
        if i >= m.detailSlotMap.Count() then exit for
        sm = m.detailSlotMap[i]
        foc = barHasFocus and (i = m.detailBtnIdx)
        isAct = false
        if i < m.detailActions.Count() and m.detailActions[i].active = true then isAct = true

        if sm.kind = "play"
            if m.detailBtnFocus[0] <> invalid then m.detailBtnFocus[0].visible = foc
            if m.detailBtnIdle[0] <> invalid then m.detailBtnIdle[0].visible = true
            if m.detailBtnLbl0 <> invalid
                if foc then m.detailBtnLbl0.color = "0x14161AFF" else m.detailBtnLbl0.color = "0xFFFFFFFF"
            end if
        else if sm.kind = "quality"
            is4k = (m.qualityPref = 4)
            pillX = 6
            if is4k then pillX = 78
            if m.detailQualFocus <> invalid then m.detailQualFocus.visible = foc
            if m.detailQualActiveIdle <> invalid
                m.detailQualActiveIdle.translation = [pillX, 6]
                m.detailQualActiveIdle.visible = not foc
            end if
            if m.detailQualActiveFocus <> invalid
                m.detailQualActiveFocus.translation = [pillX, 6]
                m.detailQualActiveFocus.visible = foc
            end if
            if m.detailQualLbl1080 <> invalid and m.detailQualLbl4k <> invalid
                if foc
                    if is4k
                        m.detailQualLbl1080.color = "0x585C68FF"
                        m.detailQualLbl4k.color = "0xFFFFFFFF"
                    else
                        m.detailQualLbl1080.color = "0xFFFFFFFF"
                        m.detailQualLbl4k.color = "0x585C68FF"
                    end if
                else
                    if is4k
                        m.detailQualLbl1080.color = "0x8A8E9BFF"
                        m.detailQualLbl4k.color = "0xEDEFF3FF"
                    else
                        m.detailQualLbl1080.color = "0xEDEFF3FF"
                        m.detailQualLbl4k.color = "0x8A8E9BFF"
                    end if
                end if
            end if
        else if sm.kind = "icon" and sm.slot >= 1 and sm.slot <= 4
            s = sm.slot
            if m.detailBtnFocus[s] <> invalid then m.detailBtnFocus[s].visible = foc
            if m.detailBtnIdle[s] <> invalid then m.detailBtnIdle[s].visible = true
            if m.detailBtnIcons[s] <> invalid
                if isAct
                    m.detailBtnIcons[s].blendColor = "0xC13BD6FF"
                else if foc
                    m.detailBtnIcons[s].blendColor = "0x14161AFF"
                else
                    m.detailBtnIcons[s].blendColor = "0xEDEFF3FF"
                end if
            end if
        end if
    end for
end sub

' Reuse the five card nodes. The saved profile, PIN prompt and OK action
' always use the full profile list, even when the row has scrolled.
sub renderProfileWindow(first as Integer)
    m.profileOffset = first
    for i = 0 to 4
        m.profCards[i].visible = (first + i < m.profileCount)
        if first + i < m.profileCount
            p = m.profilesListData[first + i]
            pName = "Profile"
            if p.name <> invalid and p.name.ToStr().Trim() <> "" then pName = p.name.ToStr().Trim()
            m.profNames[i].text = TriboonFormatText(pName)
            m.profInits[i].text = UCase(Left(pName, 1))
        end if
    end for
end sub

sub updateProfileVisuals()
    first = m.profileOffset
    if first < 0 then first = 0
    if m.profileFocusIdx < first then first = m.profileFocusIdx
    if m.profileFocusIdx >= first + 5 then first = m.profileFocusIdx - 4
    if m.profileOffset <> first then renderProfileWindow(first)
    if m.profileCount > 5
        m.profileHint.text = "Use LEFT and RIGHT to choose a profile   •   " + (m.profileFocusIdx + 1).ToStr() + " of " + m.profileCount.ToStr()
    else
        m.profileHint.text = "Choose your profile to continue"
    end if
    for i = 0 to 4
        if first + i >= m.profileCount then exit for
        foc = (first + i = m.profileFocusIdx)
        if m.profGlows[i] <> invalid
            if foc then m.profGlows[i].opacity = 1.0 else m.profGlows[i].opacity = 0.0
        end if
        if m.profCards[i] <> invalid
            m.profCards[i].scale = [1.0, 1.0]
        end if
        if m.profNames[i] <> invalid
            if foc then m.profNames[i].color = "0xEDEFF3FF" else m.profNames[i].color = "0x9B8FADFF"
        end if
    end for
end sub

function iconUriForLibrary(lib as Object) as String
    if lib = invalid then return "pkg:/images/ui/ic-libraries.png"
    icKey = ""
    if lib.icon <> invalid and lib.icon.ToStr() <> "" and LCase(lib.icon.ToStr()) <> "auto"
        icKey = LCase(lib.icon.ToStr())
    else if lib.kind <> invalid and lib.kind.ToStr() <> ""
        icKey = LCase(lib.kind.ToStr())
    else if lib.mediaType <> invalid and lib.mediaType.ToStr() <> ""
        icKey = LCase(lib.mediaType.ToStr())
    end if
    nm = ""
    if lib.name <> invalid then nm = LCase(lib.name.ToStr())
    if icKey = "tv" or icKey = "show" or icKey = "shows" or icKey = "series" or Instr(1, nm, "tv") > 0 or Instr(1, nm, "show") > 0 or Instr(1, nm, "series") > 0
        return "pkg:/images/ui/ic-tv.png"
    else if icKey = "movie" or icKey = "movies" or icKey = "film" or Instr(1, nm, "movie") > 0 or Instr(1, nm, "film") > 0
        return "pkg:/images/ui/ic-movies.png"
    end if
    return "pkg:/images/ui/ic-libraries.png"
end function

function defaultMenuPrefsObject() as Object
    return {
        order: ["search", "home", "watchlist", "discover", "calendar", "movies", "tv", "kids", "livetv", "music", "audiobooks"],
        hidden: [],
        known: ["search", "home", "watchlist", "discover", "calendar", "movies", "tv", "kids", "livetv", "music", "audiobooks"]
    }
end function

function normalizeMenuPrefsObject(raw as Object) as Object
    def = defaultMenuPrefsObject()
    if raw = invalid or type(raw) <> "roAssociativeArray" then return def
    ord = []
    if raw.order <> invalid and type(raw.order) = "roArray"
        seenOrd = {}
        for each k in raw.order
            if k <> invalid
                ks = k.ToStr().Trim()
                if ks <> "" and not seenOrd.DoesExist(ks)
                    seenOrd[ks] = true
                    ord.Push(ks)
                end if
            end if
        end for
    end if
    if ord.Count() = 0 then ord = def.order

    hid = []
    if raw.hidden <> invalid and type(raw.hidden) = "roArray"
        seenHid = {}
        for each k in raw.hidden
            if k <> invalid
                ks = k.ToStr().Trim()
                if ks <> "" and ks <> "home" and ks <> "account" and not seenHid.DoesExist(ks)
                    seenHid[ks] = true
                    hid.Push(ks)
                end if
            end if
        end for
    end if

    knw = []
    if raw.known <> invalid and type(raw.known) = "roArray"
        for each k in raw.known
            if k <> invalid and k.ToStr().Trim() <> "" then knw.Push(k.ToStr().Trim())
        end for
    else
        knw = def.known
    end if
    return { order: ord, hidden: hid, known: knw }
end function

sub loadMenuPrefsFromRegistry()
    rawJson = TriboonRegRead("menu_prefs_" + m.profileId)
    if rawJson <> ""
        parsed = ParseJson(rawJson)
        if parsed <> invalid and type(parsed) = "roAssociativeArray"
            m.menuPrefs = normalizeMenuPrefsObject(parsed)
            return
        end if
    end if
    m.menuPrefs = defaultMenuPrefsObject()
end sub

sub fetchProfilePrefs()
    loadMenuPrefsFromRegistry()
    m.catalogSaveTag = "save_catalog_language_" + m.profileId
    if m.currentUser <> invalid and m.currentUser.id <> invalid then m.catalogSaveTag = m.catalogSaveTag + "_" + m.currentUser.id.ToStr()
    m.catalogLanguageEdited = m.pendingTasks.DoesExist(m.catalogSaveTag)
    m.catalogLanguage = cachedCatalogLanguage()
    m.comingSoonSaveTag = "save_coming_soon_" + Mid(m.catalogSaveTag, Len("save_catalog_language_") + 1)
    m.hideComingSoon = ""
    if m.comingSoonUnsaved.DoesExist(m.comingSoonSaveTag) then m.hideComingSoon = m.comingSoonUnsaved[m.comingSoonSaveTag]
    rebuildSidebarWithLibraries(m.librariesMeta)
    apiRequest("profile_prefs", "GET", "/api/me/prefs?profile=" + m.profileId.EncodeUriComponent(), invalid, true, 12)
end sub

sub handleProfilePrefs(res as Object)
    if not res.ok or res.data = invalid or type(res.data) <> "roAssociativeArray" then return
    prefsObj = res.data.prefs
    if prefsObj = invalid or type(prefsObj) <> "roAssociativeArray" then return
    ' A selection on this Roku takes precedence over a delayed initial GET.
    if not m.catalogLanguageEdited then applyCatalogLanguage(prefsObj.catalogLanguage, false)
    ' The server already used this saved choice for the first rows, so nothing needs to load again.
    if not m.comingSoonUnsaved.DoesExist(m.comingSoonSaveTag)
        m.hideComingSoon = "0"
        if prefsObj.hideComingSoon <> invalid and prefsObj.hideComingSoon.ToStr() = "1" then m.hideComingSoon = "1"
        if m.activeTab = "account" then renderAccountTab()
    end if
    if prefsObj.menu <> invalid and prefsObj.menu.ToStr() <> ""
        parsed = ParseJson(prefsObj.menu.ToStr())
        if parsed <> invalid and type(parsed) = "roAssociativeArray"
            m.menuPrefs = normalizeMenuPrefsObject(parsed)
            TriboonRegWrite("menu_prefs_" + m.profileId, FormatJson(m.menuPrefs))
            rebuildSidebarWithLibraries(m.librariesMeta)
            if m.menuEditorOpen and (m.menuEditorReturnTo = "sidebar" or m.menuEditorReturnTo = "account") then renderMenuEditorList(-1)
        end if
    end if
    if prefsObj.liveRecent <> invalid and prefsObj.liveRecent.ToStr() <> ""
        rParsed = ParseJson(prefsObj.liveRecent.ToStr())
        if rParsed <> invalid and type(rParsed) = "roArray"
            loaded = []
            for each rItem in rParsed
                if rItem <> invalid and type(rItem) = "roAssociativeArray" and rItem.idx <> invalid and loaded.Count() < 5
                    rTitle = "Live TV"
                    if rItem.name <> invalid and rItem.name.ToStr() <> "" then rTitle = rItem.name.ToStr()
                    rChId = ""
                    if rItem.chid <> invalid then rChId = rItem.chid.ToStr()
                    loaded.Push({ idx: Int(Val(rItem.idx.ToStr())), id: rChId, title: rTitle, chPos: -1 })
                end if
            end for
            m.liveRecentChannels = loaded
            if loaded.Count() > 0
                m.lastLiveChannel = loaded[0]
            else
                m.lastLiveChannel = invalid
            end if
        end if
    end if
end sub

function normalizeCatalogLanguage(raw as Dynamic) as String
    if type(raw) <> "roString" and type(raw) <> "String" then return "all"
    code = LCase(raw.Trim())
    if not CreateObject("roRegex", "^[a-z]{2}$", "").IsMatch(code) then return "all"
    return code
end function

' Keep just the last profile's selection for fast startup. Profiles on
' different servers or under different accounts can share the same ID.
function cachedCatalogLanguage() as String
    if m.currentUser = invalid or m.currentUser.id = invalid then return "all"
    raw = TriboonRegRead("catalogLanguage")
    if raw = "" then return "all"
    rec = ParseJson(raw)
    if type(rec) <> "roAssociativeArray" then return "all"
    if rec.server <> m.serverUrl or rec.user <> m.currentUser.id or rec.profile <> m.profileId then return "all"
    return normalizeCatalogLanguage(rec.code)
end function

function catalogLanguageOptions() as Object
    return [
        ["all", "All languages"], ["ar", "Arabic"], ["bn", "Bengali"], ["zh", "Chinese"],
        ["da", "Danish"], ["nl", "Dutch"], ["en", "English"], ["fi", "Finnish"],
        ["fr", "French"], ["de", "German"], ["el", "Greek"], ["he", "Hebrew"],
        ["hi", "Hindi"], ["id", "Indonesian"], ["it", "Italian"], ["ja", "Japanese"],
        ["ko", "Korean"], ["ml", "Malayalam"], ["mr", "Marathi"], ["no", "Norwegian"],
        ["fa", "Persian"], ["pl", "Polish"], ["pt", "Portuguese"], ["pa", "Punjabi"],
        ["ro", "Romanian"], ["ru", "Russian"], ["es", "Spanish"], ["sv", "Swedish"],
        ["ta", "Tamil"], ["te", "Telugu"], ["th", "Thai"], ["tr", "Turkish"],
        ["uk", "Ukrainian"], ["ur", "Urdu"], ["vi", "Vietnamese"]
    ]
end function

function catalogLanguageLabel() as String
    for each opt in catalogLanguageOptions()
        if opt[0] = m.catalogLanguage then return opt[1]
    end for
    return UCase(m.catalogLanguage)
end function

' The editor's scrolling LabelList fits the full set of languages on HD screens.
sub renderCatalogLanguageList(focusIndex as Integer)
    m.menuEditorEntries = catalogLanguageOptions()
    root = CreateObject("roSGNode", "ContentNode")
    selected = 0
    for i = 0 to m.menuEditorEntries.Count() - 1
        opt = m.menuEditorEntries[i]
        nd = root.createChild("ContentNode")
        ' Leave room for the rounded ends of the list's focus bitmap.
        nd.title = "        " + opt[1]
        if opt[0] = m.catalogLanguage
            selected = i
            nd.title = nd.title + "  (selected)"
        end if
    end for
    if focusIndex < 0 or focusIndex >= m.menuEditorEntries.Count() then focusIndex = selected
    m.menuEditorList.content = root
    m.menuEditorList.jumpToItem = focusIndex
    m.menuEditorStatus.text = "Current choice   •   " + catalogLanguageLabel() + "          OK to select     •     * to reset     •     Back to cancel"
end sub

sub chooseCatalogLanguage(code as String)
    markListSelectionGuard()
    if m.activeTab = "account" then applyCatalogLanguage(code, true)
    closeMenuEditor()
end sub

sub applyCatalogLanguage(raw as Dynamic, fromPicker as Boolean)
    code = normalizeCatalogLanguage(raw)
    ' Selecting the current value explicitly also permits retrying a failed sync.
    if code = m.catalogLanguage and not fromPicker then return
    m.catalogLanguage = code
    if m.activeTab = "home" or m.activeTab = "discover" then updateNavBarVisuals(m.navBar <> invalid and m.navBar.isInFocusChain())
    if m.currentUser <> invalid and m.currentUser.id <> invalid
        TriboonRegWrite("catalogLanguage", FormatJson({ server: m.serverUrl, user: m.currentUser.id, profile: m.profileId, code: code }))
    end if
    if fromPicker
        m.catalogLanguageEdited = true
        apiRequest(m.catalogSaveTag, "POST", "/api/me/prefs", { profile: m.profileId, prefs: { catalogLanguage: code }, writerId: m.prefWriterId + "_catalog", seq: nextPrefWriteSeq() }, true, 12)
    end if
    if m.activeTab = "account"
        renderAccountTab()
        if not fromPicker and m.menuEditorOpen and m.menuEditorReturnTo = "catalog_language" then renderCatalogLanguageList(m.menuEditorList.itemFocused)
    else if m.activeTab = "home"
        ' Trending, now playing and on-air rows are re-filtered from their raw pages.
        m.homeRowsCache.Delete("home_movies")
        m.homeRowsCache.Delete("home_tv")
        loadHomePopular()
        rebuildHomeRows()
    else if m.activeTab = "discover"
        ' The prior sparse-feed fallback may still be in flight under other task tags.
        m.discoverTabSeq = m.discoverTabSeq + 1
        m.discoverTabCache = {}
        loadDiscoverTab()
        rebuildDiscoverRows()
    end if
end sub

sub toggleComingSoon()
    choice = "1"
    if m.hideComingSoon = "1" then choice = "0"
    m.hideComingSoon = choice
    m.comingSoonUnsaved[m.comingSoonSaveTag] = choice
    ' Home, Discover, Calendar and the grids load again when opened. Search keeps its trending titles.
    m.searchTrendingCache = invalid
    apiRequest(m.comingSoonSaveTag, "POST", "/api/me/prefs", { profile: m.profileId, prefs: { hideComingSoon: choice }, writerId: m.prefWriterId + "_soon", seq: nextPrefWriteSeq() }, true, 12)
    renderAccountTab()
end sub

sub handleComingSoonSave(tag as String, res as Object)
    if res.ok
        m.comingSoonUnsaved.Delete(tag)
    else if tag = m.comingSoonSaveTag and m.activeTab = "account"
        m.browseStatus.text = "Coming soon choice works until you close Triboon. Profile sync failed."
    end if
end sub

function nextPrefWriteSeq() as Integer
    if m.prefWriteSeq = invalid then m.prefWriteSeq = 0
    m.prefWriteSeq = m.prefWriteSeq + 1
    return m.prefWriteSeq
end function

function nextRecentPrefWriteSeq() as Integer
    if m.recentPrefWriteSeq = invalid then m.recentPrefWriteSeq = 0
    m.recentPrefWriteSeq = m.recentPrefWriteSeq + 1
    return m.recentPrefWriteSeq
end function

function nextWatchWriteSeq() as Integer
    if m.watchWriteSeq = invalid then m.watchWriteSeq = 0
    m.watchWriteSeq = m.watchWriteSeq + 1
    return m.watchWriteSeq
end function

sub saveMenuPrefs()
    if m.menuPrefs = invalid then m.menuPrefs = defaultMenuPrefsObject()
    m.menuPrefs = normalizeMenuPrefsObject(m.menuPrefs)
    jsonStr = FormatJson(m.menuPrefs)
    TriboonRegWrite("menu_prefs_" + m.profileId, jsonStr)
    apiRequest("save_profile_prefs", "POST", "/api/me/prefs", { profile: m.profileId, prefs: { menu: jsonStr }, writerId: m.prefWriterId, seq: nextPrefWriteSeq() }, true, 12)
    rebuildSidebarWithLibraries(m.librariesMeta)
    stillVisible = false
    for each tk in m.tabKeys
        if tk = m.activeTab
            stillVisible = true
            exit for
        end if
    end for
    if not stillVisible and not m.menuEditorOpen
        loadTab("home")
    end if
end sub

function isMenuKeyHidden(menuKey as String) as Boolean
    if menuKey = "home" or menuKey = "account" then return false
    if m.menuPrefs = invalid or m.menuPrefs.hidden = invalid then return false
    for each hk in m.menuPrefs.hidden
        if hk = menuKey then return true
    end for
    return false
end function

function buildAllCustomizableSidebarEntries(validLibs as Object) as Object
    baseList = [
        { key: "search", label: "Search", title: "SEARCH", icon: "pkg:/images/ui/ic-search.png" },
        { key: "home", label: "Home", title: "HOME", icon: "pkg:/images/ui/ic-home.png" },
        { key: "watchlist", label: "Watchlist", title: "WATCHLIST", icon: "pkg:/images/ui/ic-bookmark.png" },
        { key: "discover", label: "Discover", title: "DISCOVER", icon: "pkg:/images/ui/ic-discover.png" },
        { key: "calendar", label: "Calendar", title: "CALENDAR", icon: "pkg:/images/ui/ic-calendar.png" },
        { key: "movies", label: "Movies", title: "MOVIES", icon: "pkg:/images/ui/ic-movies.png" },
        { key: "tv", label: "TV Shows", title: "TV SHOWS", icon: "pkg:/images/ui/ic-tv.png" },
        { key: "kids", label: "Kids", title: "KIDS", icon: "pkg:/images/ui/ic-kids.png" }
    ]
    if validLibs <> invalid and type(validLibs) = "roArray"
        for each lib in validLibs
            dispName = TriboonFormatText(lib.name.ToStr().Trim())
            baseList.Push({ key: "lib:" + lib.id.ToStr(), label: dispName, title: UCase(dispName), icon: iconUriForLibrary(lib) })
        end for
    end if
    baseList.Push({ key: "livetv", label: "Live TV", title: "LIVE TV", icon: "pkg:/images/ui/ic-live.png" })

    byKey = {}
    for each e in baseList
        byKey[e.key] = e
    end for

    ordered = []
    used = {}
    if m.menuPrefs <> invalid and m.menuPrefs.order <> invalid and type(m.menuPrefs.order) = "roArray"
        for each ok in m.menuPrefs.order
            if byKey.DoesExist(ok) and not used.DoesExist(ok)
                ordered.Push(byKey[ok])
                used[ok] = true
            end if
        end for
    end if
    for each e in baseList
        if not used.DoesExist(e.key)
            ordered.Push(e)
            used[e.key] = true
        end if
    end for
    return ordered
end function

sub ensureRokuKeysInMenuOrder(entries as Object)
    if m.menuPrefs = invalid then m.menuPrefs = defaultMenuPrefsObject()
    seen = {}
    for each k in m.menuPrefs.order
        seen[k] = true
    end for
    for each e in entries
        if not seen.DoesExist(e.key)
            m.menuPrefs.order.Push(e.key)
            seen[e.key] = true
        end if
    end for
end sub

function moveMenuKeyInOrder(menuKey as String, delta as Integer, visibleOnly = false as Boolean) as Boolean
    entries = buildAllCustomizableSidebarEntries(m.librariesMeta)
    workList = entries
    if visibleOnly
        workList = []
        for each e in entries
            if not isMenuKeyHidden(e.key) then workList.Push(e)
        end for
    end if
    curIdx = -1
    for i = 0 to workList.Count() - 1
        if workList[i].key = menuKey
            curIdx = i
            exit for
        end if
    end for
    targetIdx = curIdx + delta
    if curIdx < 0 or targetIdx < 0 or targetIdx >= workList.Count() then return false

    ensureRokuKeysInMenuOrder(entries)
    otherKey = workList[targetIdx].key
    idxA = -1
    idxB = -1
    for i = 0 to m.menuPrefs.order.Count() - 1
        if m.menuPrefs.order[i] = menuKey then idxA = i
        if m.menuPrefs.order[i] = otherKey then idxB = i
    end for
    if idxA < 0 or idxB < 0 then return false
    m.menuPrefs.order[idxA] = otherKey
    m.menuPrefs.order[idxB] = menuKey
    saveMenuPrefs()
    return true
end function

function toggleMenuKeyHidden(menuKey as String) as Boolean
    if menuKey = "home" or menuKey = "account" then return false
    if m.menuPrefs = invalid then m.menuPrefs = defaultMenuPrefsObject()
    nextHidden = []
    wasHidden = false
    for each hk in m.menuPrefs.hidden
        if hk = menuKey
            wasHidden = true
        else
            nextHidden.Push(hk)
        end if
    end for
    if not wasHidden then nextHidden.Push(menuKey)
    m.menuPrefs.hidden = nextHidden
    saveMenuPrefs()
    return not wasHidden
end function

sub resetMenuPrefsToDefault()
    m.menuPrefs = defaultMenuPrefsObject()
    saveMenuPrefs()
end sub

function displayLayoutLabel(rowsMode as Boolean) as String
    if rowsMode then return "Rows"
    return "Full-screen grid"
end function

sub renderDisplayOptions(idx as Integer)
    backdrop = "Off"
    if m.showBrowseBackdrop then backdrop = "On"
    m.menuEditorEntries = [
        { key: "watchlistLayout", label: "Watchlist", value: displayLayoutLabel(m.watchlistRowsMode) },
        { key: "catalogLayout", label: "Movies & TV Shows", value: displayLayoutLabel(m.catalogRowsMode) },
        { key: "browseBackdrop", label: "Show backdrop", value: backdrop }
    ]
    root = CreateObject("roSGNode", "ContentNode")
    for each choice in m.menuEditorEntries
        nd = root.createChild("ContentNode")
        nd.title = "        " + choice.label + "    •    " + choice.value
    end for
    m.menuEditorList.content = root
    m.menuEditorList.jumpToItem = idx
    m.menuEditorStatus.text = "Movies & TV Shows includes local libraries     •     OK to change     •     Back to finish"
end sub

sub toggleDisplayOption(idx as Integer)
    choice = m.menuEditorEntries[idx]
    if choice.key = "browseBackdrop"
        m.showBrowseBackdrop = not m.showBrowseBackdrop
        value = "off"
        if m.showBrowseBackdrop then value = "on"
    else
        if choice.key = "watchlistLayout"
            m.watchlistRowsMode = not m.watchlistRowsMode
            rowsMode = m.watchlistRowsMode
        else
            m.catalogRowsMode = not m.catalogRowsMode
            rowsMode = m.catalogRowsMode
        end if
        value = "grid"
        if rowsMode then value = "rows"
    end if
    TriboonRegWrite(choice.key, value)
    renderDisplayOptions(idx)
end sub

sub openMenuEditor(returnTo as String)
    if m.menuEditorOverlay = invalid or m.menuEditorList = invalid then return
    m.menuEditorReturnTo = returnTo
    m.menuEditorOpen = true
    m.menuEditorOverlay.visible = true
    if returnTo = "display"
        m.menuEditorTitle.text = "Display options"
        m.menuEditorHint.text = "Choose how Watchlist, Movies and TV Shows look on this Roku."
        m.menuEditorList.focusBitmapUri = "pkg:/images/ui/hud-btn-focus.png"
        renderDisplayOptions(0)
    else if returnTo = "catalog_language"
        m.menuEditorTitle.text = "Original language"
        m.menuEditorHint.text = "Filter Home and Discover recommendations. Audio and subtitles stay the same."
        m.menuEditorList.focusBitmapUri = "pkg:/images/ui/hud-btn-focus.png"
        renderCatalogLanguageList(-1)
    else
        m.menuEditorTitle.text = m.defaultEditorTitle
        m.menuEditorHint.text = m.defaultEditorHint
        m.menuEditorList.focusBitmapUri = "pkg:/images/ui/pill-wide-focus.png"
        renderMenuEditorList(0)
        if m.menuEditorStatus <> invalid then m.menuEditorStatus.text = "Changes save and sync across your Triboon devices."
    end if
    m.menuEditorList.setFocus(true)
end sub

sub closeMenuEditor()
    if m.menuEditorOverlay <> invalid then m.menuEditorOverlay.visible = false
    m.menuEditorOpen = false
    stillVisible = false
    for each tk in m.tabKeys
        if tk = m.activeTab
            stillVisible = true
            exit for
        end if
    end for
    if not stillVisible
        loadTab("home")
        return
    end if
    if m.menuEditorReturnTo = "sidebar"
        m.navBar.setFocus(true)
        updateNavBarVisuals(true)
    else
        focusActiveBrowseContent()
    end if
end sub

sub renderMenuEditorList(keepIdx as Integer)
    if m.menuEditorList = invalid then return
    prevIdx = keepIdx
    if prevIdx < 0 then prevIdx = m.menuEditorList.itemFocused
    if prevIdx < 0 then prevIdx = 0
    m.menuEditorEntries = buildAllCustomizableSidebarEntries(m.librariesMeta)
    root = CreateObject("roSGNode", "ContentNode")
    for i = 0 to m.menuEditorEntries.Count() - 1
        e = m.menuEditorEntries[i]
        nd = root.createChild("ContentNode")
        numPrefix = "   " + (i + 1).ToStr() + ".  "
        if e.key = "home"
            nd.title = numPrefix + "[Pinned]  " + e.label
        else if isMenuKeyHidden(e.key)
            nd.title = numPrefix + "[Hidden]  " + e.label
        else
            nd.title = numPrefix + "[Shown]   " + e.label
        end if
    end for
    m.menuEditorList.content = root
    if prevIdx >= m.menuEditorEntries.Count() then prevIdx = m.menuEditorEntries.Count() - 1
    if prevIdx >= 0 then m.menuEditorList.jumpToItem = prevIdx
end sub

sub onMenuEditorItemSelected()
    if not m.menuEditorOpen or m.menuEditorList = invalid then return
    idx = m.menuEditorList.itemSelected
    if idx < 0 or idx >= m.menuEditorEntries.Count() then return
    e = m.menuEditorEntries[idx]
    if m.menuEditorReturnTo = "display"
        toggleDisplayOption(idx)
        return
    end if
    if m.menuEditorReturnTo = "catalog_language"
        chooseCatalogLanguage(e[0])
        return
    end if
    if e.key = "home"
        if m.menuEditorStatus <> invalid then m.menuEditorStatus.text = "Home stays visible (you can still reorder it with LEFT / RIGHT)."
        return
    end if
    nowHidden = toggleMenuKeyHidden(e.key)
    renderMenuEditorList(idx)
    if m.menuEditorStatus <> invalid
        if nowHidden
            m.menuEditorStatus.text = "Hid """ + e.label + """ from Left Menu (saved & synced)."
        else
            m.menuEditorStatus.text = "Showing """ + e.label + """ in Left Menu (saved & synced)."
        end if
    end if
end sub

sub moveMenuEditorItem(delta as Integer)
    if not m.menuEditorOpen or m.menuEditorList = invalid then return
    idx = m.menuEditorList.itemFocused
    if idx < 0 or idx >= m.menuEditorEntries.Count() then return
    e = m.menuEditorEntries[idx]
    if moveMenuKeyInOrder(e.key, delta)
        nextIdx = idx + delta
        renderMenuEditorList(nextIdx)
        if m.menuEditorStatus <> invalid
            dirLbl = "up"
            if delta > 0 then dirLbl = "down"
            m.menuEditorStatus.text = "Moved """ + e.label + """ " + dirLbl + " (saved & synced)."
        end if
    end if
end sub

sub rebuildSidebarWithLibraries(libs as Object)
    validLibs = []
    if libs <> invalid and type(libs) = "roArray"
        for each lib in libs
            if lib <> invalid and lib.id <> invalid and lib.id.ToStr() <> "" and lib.name <> invalid and lib.name.ToStr().Trim() <> ""
                validLibs.Push(lib)
            end if
        end for
    end if
    m.librariesMeta = validLibs
    if m.menuPrefs = invalid then loadMenuPrefsFromRegistry()

    allCustom = buildAllCustomizableSidebarEntries(validLibs)
    visibleCustom = []
    for each e in allCustom
        if not isMenuKeyHidden(e.key) then visibleCustom.Push(e)
    end for

    entries = []
    for each e in visibleCustom
        entries.Push(e)
    end for
    entries.Push({ key: "account", label: "Account", title: "ACCOUNT", icon: "pkg:/images/ui/ic-account.png" })

    prevFocusedKey = ""
    if m.tabKeys <> invalid and m.navFocusIdx >= 0 and m.navFocusIdx < m.tabKeys.Count()
        prevFocusedKey = m.tabKeys[m.navFocusIdx]
    end if

    m.tabEntries = entries
    m.tabKeys = []
    m.tabTitles = []
    for each e in entries
        m.tabKeys.Push(e.key)
        m.tabTitles.Push(e.title)
    end for

    if m.navFocusIdx >= m.tabKeys.Count() then m.navFocusIdx = 0
    if m.navBar <> invalid and m.navBar.isInFocusChain() and prevFocusedKey <> ""
        for i = 0 to m.tabKeys.Count() - 1
            if m.tabKeys[i] = prevFocusedKey
                m.navFocusIdx = i
                exit for
            end if
        end for
    else
        for i = 0 to m.tabKeys.Count() - 1
            if m.tabKeys[i] = m.activeTab
                m.navFocusIdx = i
                exit for
            end if
        end for
    end if
    updateNavBarVisuals(m.navBar <> invalid and m.navBar.isInFocusChain())
end sub

sub updateNavBarVisuals(barHasFocus as Boolean)
    tabCount = m.tabKeys.Count()
    activeIdx = 1
    if activeIdx >= tabCount then activeIdx = 0
    for i = 0 to tabCount - 1
        if m.tabKeys[i] = m.activeTab then activeIdx = i
    end for
    if m.browseSectionLabel <> invalid and activeIdx < m.tabTitles.Count()
        sectionTitle = m.tabTitles[activeIdx]
        if m.catalogLanguage <> "all" and (m.activeTab = "home" or m.activeTab = "discover")
            sectionTitle = sectionTitle + "  •  " + UCase(catalogLanguageLabel())
        end if
        m.browseSectionLabel.text = sectionTitle
    end if
    if m.sidebarBgCollapsed <> invalid then m.sidebarBgCollapsed.visible = not barHasFocus
    if m.sidebarBgExpanded <> invalid then m.sidebarBgExpanded.visible = barHasFocus
    if m.sidebarBrandText <> invalid then m.sidebarBrandText.visible = barHasFocus
    if m.sidebarCustomizeHint <> invalid then m.sidebarCustomizeHint.visible = barHasFocus

    maxSlots = 12
    anchorIdx = activeIdx
    if barHasFocus then anchorIdx = m.navFocusIdx
    if anchorIdx < 0 then anchorIdx = 0
    if anchorIdx >= tabCount and tabCount > 0 then anchorIdx = tabCount - 1

    if tabCount <= maxSlots
        m.navScrollOffset = 0
    else
        if anchorIdx < m.navScrollOffset then m.navScrollOffset = anchorIdx
        if anchorIdx >= m.navScrollOffset + maxSlots then m.navScrollOffset = anchorIdx - maxSlots + 1
        maxOff = tabCount - maxSlots
        if m.navScrollOffset > maxOff then m.navScrollOffset = maxOff
        if m.navScrollOffset < 0 then m.navScrollOffset = 0
    end if

    shownCount = tabCount - m.navScrollOffset
    if shownCount > maxSlots then shownCount = maxSlots
    if shownCount < 0 then shownCount = 0

    stride = 72
    startY = 124
    if shownCount >= 11
        stride = 68
        startY = 118
    else if shownCount >= 9
        stride = 70
        startY = 122
    end if
    if m.navScrollOffset > 0 and startY < 130
        startY = 130
        if shownCount >= 11 then stride = 66
    end if

    if m.sidebarMoreUp <> invalid
        m.sidebarMoreUp.visible = (m.navScrollOffset > 0)
        if barHasFocus
            m.sidebarMoreUp.text = "^  More above"
        else
            m.sidebarMoreUp.text = "^"
        end if
    end if
    if m.sidebarMoreDown <> invalid
        m.sidebarMoreDown.visible = (m.navScrollOffset + maxSlots < tabCount)
        if barHasFocus
            m.sidebarMoreDown.text = "v  More below"
        else
            m.sidebarMoreDown.text = "v"
        end if
    end if

    for slot = 0 to maxSlots - 1
        dataIdx = m.navScrollOffset + slot
        grp = m.navTabGroups[slot]
        if dataIdx >= tabCount or dataIdx >= m.tabEntries.Count()
            if grp <> invalid then grp.visible = false
            continue for
        end if
        e = m.tabEntries[dataIdx]
        if grp <> invalid
            grp.translation = [0, startY + slot * stride]
            grp.visible = true
        end if
        iconBg = m.navIconBgs[slot]
        pillFoc = m.navPillFocus[slot]
        pillAct = m.navPillActive[slot]
        icNode = m.navIcons[slot]
        lblNode = m.navLbls[slot]
        if iconBg = invalid or pillFoc = invalid or pillAct = invalid or icNode = invalid or lblNode = invalid then continue for

        if icNode.uri <> e.icon then icNode.uri = e.icon
        if lblNode.text <> e.label then lblNode.text = e.label

        isFocused = barHasFocus and (dataIdx = m.navFocusIdx)
        isActive = (dataIdx = activeIdx)

        iconBg.visible = (not barHasFocus) and isActive
        pillFoc.visible = isFocused
        pillAct.visible = barHasFocus and isActive and (not isFocused)
        lblNode.visible = barHasFocus

        if isFocused
            icNode.blendColor = "0x14161AFF"
            icNode.opacity = 1.0
            lblNode.color = "0x14161AFF"
        else if isActive
            icNode.blendColor = "0xEDEFF3FF"
            icNode.opacity = 1.0
            lblNode.color = "0xEDEFF3FF"
        else
            icNode.blendColor = "0x9B8FADFF"
            icNode.opacity = 0.85
            lblNode.color = "0x9B8FADFF"
        end if
    end for
end sub

sub requestRokuUserEmail()
    if m.channelStore = invalid then return
    m.channelStore.requestedUserData = "email"
    m.channelStore.command = "getUserData"
end sub

sub onRokuUserData()
    if m.channelStore = invalid then return
    ud = m.channelStore.userData
    if ud <> invalid and ud.email <> invalid and ud.email <> ""
        m.rfiEmail = ud.email.ToStr()
    end if
end sub

sub onDeepLinkArgs(event as Object)
    args = event.getData()
    if args = invalid or args.contentId = invalid or args.contentId.ToStr() = "" then return
    m.pendingDeepLink = {
        contentId: args.contentId.ToStr(),
        mediaType: ""
    }
    if args.mediaType <> invalid then m.pendingDeepLink.mediaType = LCase(args.mediaType.ToStr())
    ' The browse screen shows before the sign-in and profile are known. A link handled that early is lost when Home loads.
    if m.profileReady and m.authToken <> "" and (m.activeView = "browse" or m.activeView = "detail" or m.activeView = "player")
        handlePendingDeepLink()
    end if
end sub

sub handlePendingDeepLink()
    if m.pendingDeepLink = invalid then return
    dl = m.pendingDeepLink
    m.pendingDeepLink = invalid
    m.linkedTitle = invalid
    m.linkedChannel = ""
    cancelApiTask("link_title")
    ' The film or channel that plays now makes room for the linked one.
    if m.activeView = "player" then stopPlayerAndReturn()
    rawCid = dl.contentId.Trim()
    if Left(LCase(rawCid), 7) = "search:"
        qStr = Mid(rawCid, 8).Trim()
        if qStr <> ""
            showView("browse")
            loadTab("search")
            if m.searchKeyboard <> invalid then m.searchKeyboard.text = Left(qStr, 60)
            return
        end if
    end if
    if Left(LCase(rawCid), 5) = "live:"
        chQuery = LCase(Mid(rawCid, 6).Trim())
        if chQuery <> ""
            showView("browse")
            loadTab("livetv")
            ' Opening the tab empties the channel list, so the channel starts when the list arrives.
            m.linkedChannel = chQuery
            return
        end if
    end if
    if Left(LCase(rawCid), 6) = "local:"
        parts = rawCid.Split(":")
        if parts.Count() >= 3
            libId = parts[1].Trim()
            libRe = CreateObject("roRegex", "^[A-Za-z0-9._-]+$", "")
            if libId <> "" and libId <> "." and libId <> ".." and libRe <> invalid and libRe.IsMatch(libId)
                idxVal = Int(Val(parts[2]))
                meta = { title: "Triboon", type: "movie", libId: libId, idx: idxVal }
                startLocalPlayback(libId, idxVal, "Triboon", rawCid, 0, meta)
                return
            end if
        end if
    end if
    mType = dl.mediaType
    if mType = "" or mType = "episode" or mType = "series" or mType = "season" then mType = "tv"
    if mType <> "movie" and mType <> "tv" then mType = "movie"
    cid = Val(rawCid)
    if cid > 0
        key = "tmdb:" + mType + ":" + Int(cid).ToStr()
        seasonNum = invalid
        episodeNum = invalid
        if mType = "tv"
            seasonNum = 1
            episodeNum = 1
            key = key + ":s1e1"
        end if
        ' The link only carries a number. Releases are found by name, so ask for the title first.
        m.linkedTitle = { key: key, mediaType: mType, tmdbId: Int(cid), season: seasonNum, episode: episodeNum, data: invalid, playSeq: m.playSeq }
        if m.activeView = "browse" then m.browseStatus.text = "Opening title..."
        apiRequest("link_title", "GET", "/api/tmdb/" + mType + "/" + Int(cid).ToStr(), invalid, true, 12)
    end if
end sub

sub handleLinkedTitle(res as Object)
    if m.linkedTitle = invalid then return
    if not res.ok or type(res.data) <> "roAssociativeArray"
        m.linkedTitle = invalid
        if m.activeView = "browse" then m.browseStatus.text = "Could not open that title. Try searching for it."
        return
    end if
    m.linkedTitle.data = res.data
    playLinkedTitle()
end sub

sub playLinkedTitle()
    lt = m.linkedTitle
    if lt = invalid or lt.data = invalid then return
    ' The saved place comes with the watch history that loads with Home.
    if m.pendingTasks.DoesExist("home_watch") then return
    m.linkedTitle = invalid
    if lt.playSeq <> m.playSeq then return
    d = lt.data
    title = ""
    dateStr = ""
    if lt.mediaType = "tv"
        if d.name <> invalid then title = d.name.ToStr()
        if d.first_air_date <> invalid then dateStr = d.first_air_date.ToStr()
    else
        if d.title <> invalid then title = d.title.ToStr()
        if d.release_date <> invalid then dateStr = d.release_date.ToStr()
    end if
    if title = ""
        if m.activeView = "browse" then m.browseStatus.text = "Could not open that title. Try searching for it."
        return
    end if
    yearVal = Int(Val(Left(dateStr, 4)))
    meta = { title: title, type: lt.mediaType, tmdbId: lt.tmdbId, year: yearVal }
    if d.poster_path <> invalid then meta.poster = d.poster_path.ToStr()
    if d.backdrop_path <> invalid then meta.backdrop = d.backdrop_path.ToStr()
    if d.overview <> invalid then meta.overview = d.overview.ToStr()
    dispTitle = title
    if lt.season <> invalid
        meta.season = lt.season
        meta.episode = lt.episode
        dispTitle = title + " S" + lt.season.ToStr() + "E" + lt.episode.ToStr()
    end if
    startCatalogPlayback(title, lt.mediaType, yearVal, lt.tmdbId, lt.season, lt.episode, lt.key, savedPlaceSec(lt.key), meta, dispTitle)
end sub

sub markListSelectionGuard()
    m.suppressNextOk = true
    if m.suppressOkTimer <> invalid then m.suppressOkTimer.Mark()
end sub

sub showView(name as String)
    prevView = m.activeView
    m.activeView = name
    if prevView = "profiles" and name <> "profiles"
        cancelApiTask("profile_pin_verify")
        m.pendingPinProfile = invalid
    end if
    if name = "detail" and (m.linkedTitle <> invalid or m.linkedChannel <> "")
        ' The viewer opened a page while a link was still loading: the link must not start over it.
        m.linkedTitle = invalid
        m.linkedChannel = ""
        cancelApiTask("link_title")
        m.browseStatus.text = ""
    end if
    if name <> "detail" and name <> "player" then clearPerson()
    ' Release paged episode data and stop in-flight lookups on Back. The
    ' player still needs this detail for Next, watch state and its return.
    if prevView = "detail" and name <> "player" and name <> "detail"
        clearDetailRequests()
        m.detailContext = invalid
    end if
    if prevView <> name and (name = "detail" or name = "player")
        markListSelectionGuard()
    end if
    if name <> "connection"
        m.connectionTimer.control = "stop"
        m.connectionAsking = false
        cancelApiTask("connection_probe")
    end if
    if name <> "browse" and name <> "detail" then hideNetNote()
    m.connectionView.visible = (name = "connection")
    m.connectView.visible = (name = "connect")
    m.loginView.visible = (name = "login")
    m.profileView.visible = (name = "profiles")
    m.browseView.visible = (name = "browse")
    m.detailView.visible = (name = "detail")
    m.playerView.visible = (name = "player")

    if name <> "login"
        m.qcPollTimer.control = "stop"
    end if
    if m.menuEditorOverlay <> invalid and m.menuEditorOpen
        m.menuEditorOpen = false
        m.menuEditorOverlay.visible = false
    end if
    if name <> "player"
        cancelVodRecovery()
        m.watchSaveTimer.control = "stop"
        if m.hudTickTimer <> invalid then m.hudTickTimer.control = "stop"
        if m.bufWatchdogTimer <> invalid then m.bufWatchdogTimer.control = "stop"
        m.hudVisible = false
        hidePlaybackSpinner()
    end if
    if name = "player"
        if m.heroBackdropTimer <> invalid then m.heroBackdropTimer.control = "stop"
        if m.browseBackdrop <> invalid
            m.lastBackdropUrl = ""
            m.browseBackdrop.uri = ""
        end if
        if m.detailBackdrop <> invalid then m.detailBackdrop.uri = ""
    end if

    if name = "connect" or name = "connection" or name = "login" or name = "profiles"
        if not m.dialogBeaconOpen
            m.top.signalBeacon("AppDialogInitiate")
            m.dialogBeaconOpen = true
        end if
    else if name = "browse"
        if m.dialogBeaconOpen
            m.top.signalBeacon("AppDialogComplete")
            m.dialogBeaconOpen = false
        end if
    end if

    if name = "connect"
        if m.serverUrl <> ""
            m.connectServerDisplay.text = m.serverUrl
        else
            m.connectServerDisplay.text = "Example: http://192.168.1.50:7777"
        end if
        m.connectBtnIdx = 0
        updateConnectButtonsVisuals()
        m.connectButtons.setFocus(true)
    else if name = "connection"
        m.connectionBtnIdx = 0
        updateConnectionButtons()
        m.connectionButtons.setFocus(true)
    else if name = "login"
        m.loginServerLabel.text = "Server: " + m.serverUrl
        m.loginBtnIdx = 0
        updateLoginButtonsVisuals()
        m.loginButtons.setFocus(true)
    else if name = "profiles"
        updateProfileVisuals()
        m.profileCards.setFocus(true)
    else if name = "browse"
        updateNavBarVisuals(false)
        if m.activeTab = "livetv" and m.liveGuideView <> invalid
            m.liveGuideView.visible = true
            if m.searchView <> invalid then m.searchView.visible = false
            m.browseRows.visible = false
            if m.browseGrid <> invalid then m.browseGrid.visible = false
            if m.liveGuideList <> invalid and m.liveGuideList.content <> invalid and m.liveGuideList.content.getChildCount() > 0
                m.liveGuideList.setFocus(true)
            else if m.liveCatList <> invalid
                m.liveCatList.setFocus(true)
            end if
        else if m.activeTab = "search" and m.searchView <> invalid
            if m.liveGuideView <> invalid then m.liveGuideView.visible = false
            m.searchView.visible = true
            m.browseRows.visible = false
            if m.browseGrid <> invalid then m.browseGrid.visible = false
            if m.browseFilterBar <> invalid then m.browseFilterBar.visible = false
            focusActiveBrowseContent()
        else
            if m.liveGuideView <> invalid then m.liveGuideView.visible = false
            if m.searchView <> invalid then m.searchView.visible = false
            useGrid = isGridTabKey(m.activeTab)
            m.browseRows.visible = not useGrid
            if m.browseGrid <> invalid then m.browseGrid.visible = useGrid
            focusActiveBrowseContent()
            if useGrid then syncBrowseHeroToFocused()
        end if
    else if name = "detail"
        m.detailBtnIdx = 0
        updateDetailButtonsVisuals(true)
        m.detailButtons.setFocus(true)
    else if name = "player"
        m.playerView.setFocus(true)
    end if
end sub

' =============================================================================
' BACKGROUND API TASK DISPATCH
' =============================================================================

sub cancelApiTask(tag as String)
    if m.pendingTasks.DoesExist(tag)
        oldTask = m.pendingTasks[tag]
        if oldTask <> invalid
            oldTask.unobserveField("response")
            oldTask.control = "STOP"
        end if
        m.pendingTasks.Delete(tag)
    end if
end sub

sub apiRequest(tag as String, method as String, path as String, body as Object, authenticated as Boolean, timeoutSec = 15 as Integer)
    cancelApiTask(tag)
    task = CreateObject("roSGNode", "TriboonApiTask")
    task.requestTag = tag
    task.method = method
    reqPath = path
    if authenticated and m.profileId <> invalid and m.profileId <> "" and reqPath <> "/api/me"
        if Instr(1, reqPath, "_pf=") = 0 and Instr(1, reqPath, "profile=") = 0
            sep = "?"
            if Instr(1, reqPath, "?") > 0 then sep = "&"
            reqPath = reqPath + sep + "_pf=" + m.profileId
        end if
    end if
    ' Hide coming soon: the server leaves out titles that are not out yet. Search stays complete.
    if m.hideComingSoon <> "" and Left(reqPath, 10) = "/api/tmdb/" and Left(reqPath, 17) <> "/api/tmdb/search/"
        soonSep = "?"
        if Instr(1, reqPath, "?") > 0 then soonSep = "&"
        reqPath = reqPath + soonSep + "_rel=" + m.hideComingSoon
    end if
    task.url = m.serverUrl + reqPath
    task.timeoutSec = timeoutSec
    if authenticated then task.token = m.authToken
    if authenticated and m.profileProof <> invalid and m.profileProof <> "" then task.profileProof = m.profileProof
    if body <> invalid then task.bodyJson = TriboonApiJson(body)
    task.observeField("response", "onApiResponse")
    m.pendingTasks[tag] = task
    task.control = "RUN"
end sub

function isCancellableTabTaskTag(tag as String) as Boolean
    if Left(tag, 5) = "home_" then return true
    if Left(tag, 9) = "discover_" or Left(tag, 9) = "disc_tab_" then return true
    if Left(tag, 8) = "cal_tab_" or Left(tag, 7) = "cal_tv_" then return true
    if tag = "libraries_list" or Left(tag, 9) = "lib_view_" or Left(tag, 8) = "lib_row_" then return true
    if Left(tag, 11) = "iptv_guide_" or tag = "iptv_epg" or Left(tag, 9) = "iptv_epg_" or tag = "iptv_channels" then return true
    if tag = "tab_watchlist" or tag = "search_multi" or tag = "search_local" or tag = "search_trending" or tag = "iptv_channels_search" or tag = "watch_local_lookup" then return true
    if Left(tag, 7) = "movies_" or Left(tag, 3) = "tv_" then return true
    return false
end function

sub cancelTabTasks()
    m.pendingWatchResume = invalid
    if m.pendingTasks = invalid then return
    toStop = []
    for each tk in m.pendingTasks.Keys()
        if isCancellableTabTaskTag(tk) then toStop.Push(tk)
    end for
    for each tk in toStop
        cancelApiTask(tk)
    end for
end sub

' m.comingSoonUnsaved is not cleared here: its keys name the profile and user, so switching away and
' back keeps a choice whose save has not landed yet.
sub clearUserSessionCaches()
    cancelTabTasks()
    m.catalogSaveTag = ""
    m.hideComingSoon = ""
    m.comingSoonSaveTag = ""
    resetWatchlistFilters()
    m.watchlistRows = invalid
    m.watchlistView = []
    m.watchedMap = {}
    m.watchedShowIds = {}
    m.watchedItems = []
    m.watchlistMap = {}
    m.profileReady = false
    m.linkedTitle = invalid
    m.linkedChannel = ""
    cancelApiTask("link_title")
    m.watchPlaces = {}
    m.lastPlaceKey = ""
    cancelApiTask("profile_prefs")
    cancelApiTask("iptv_fav")
    clearLiveGuide()
    m.librariesMeta = []
    m.homeLibsMeta = []
    resetLibraryPages()
    if m.searchResultsGrid <> invalid then m.searchResultsGrid.content = invalid
    if m.searchSuggestList <> invalid then m.searchSuggestList.content = invalid
    m.localArtByKey = {}
    m.liveGuideBatchCache = {}
    m.liveEpgCache = {}
    m.homeRowsCache = {}
    m.discoverTabCache = {}
    m.calendarTabCache = {}
    m.searchCache = {}
    m.searchSuggestItems = []
    m.searchTrendingCache = invalid
    m.searchDraft = ""
    m.searchReqQuery = ""
    m.lastSearchQuery = ""
    if m.searchKeyboard <> invalid then m.searchKeyboard.text = ""
    m.detailContext = invalid
    m.lastLiveChannel = invalid
    m.liveRecentChannels = []
    m.liveDwellSpan = invalid
    m.liveDwellIntentional = false
    m.liveRightDown = false
    m.liveRightHeld = false
    if m.liveRightHoldTimer <> invalid then m.liveRightHoldTimer.control = "stop"
end sub

function backdropImgSize() as String
    if m.rokuSupports4k = true then return "w1280"
    return "w780"
end function

function iptvProfileParam() as String
    if m.profileId = invalid or m.profileId = "" then return ""
    return "&_pf=" + m.profileId.EncodeUriComponent()
end function

' Plain questions to /api/server, sent without the sign-in.
function isServerCheckTag(tag as String) as Boolean
    return tag = "verify_server" or tag = "server_info" or tag = "connection_probe" or tag = "net_probe"
end function

sub onApiResponse(event as Object)
    res = event.getData()
    if res = invalid then return
    tag = res.tag
    srcNode = event.getRoSGNode()
    if srcNode <> invalid then srcNode.unobserveField("response")
    ' A canceled task can already have a response queued. Only the current
    ' request may populate the catalog, episode list or release picker.
    profileRead = isCancellableTabTaskTag(tag) or tag = "profile_pin_verify" or tag = "profile_prefs" or tag = "iptv_fav" or tag = m.catalogSaveTag or Left(tag, 17) = "save_coming_soon_"
    if tag = "tab_watchlist" or tag = "search_multi" or tag = "search_local" or tag = "iptv_channels_search" or profileRead or tag = "me" or tag = "link_title" or isServerCheckTag(tag) or tag = "tmdb_detail" or tag = "tmdb_person" or tag = "local_tmdb_detail" or tag = "tmdb_season" or tag = "sources_search" or tag = "local_show_eps" or tag = "watch_local_lookup"
        if not m.pendingTasks.DoesExist(tag) then return
        if srcNode = invalid or not m.pendingTasks[tag].isSameNode(srcNode) then return
    end if
    if tag <> invalid and m.pendingTasks.DoesExist(tag)
        curTask = m.pendingTasks[tag]
        if curTask = invalid or srcNode = invalid or curTask.isSameNode(srcNode)
            m.pendingTasks.Delete(tag)
        end if
    end if

    ' A delayed save from a previous profile or an earlier choice cannot update this screen.
    if Instr(1, tag, "save_catalog_language_") = 1 and tag <> m.catalogSaveTag then return
    ' A 401 to a question asked without the sign-in says nothing about the sign-in.
    if res.status = 401 and tag <> "login" and tag <> "login_2fa" and tag <> "qc_poll" and not isServerCheckTag(tag)
        m.authToken = ""
        m.profileProof = ""
        TriboonRegWrite("authToken", "")
        clearUserSessionCaches()
        showView("login")
        m.loginStatus.text = "Session expired. Please sign in again."
        startQuickConnect()
        return
    end if

    noteServerAnswer(tag, res)

    if tag = "verify_server"
        handleVerifyServer(res)
    else if tag = "connection_probe"
        handleConnectionProbe(res)
    else if tag = "net_probe"
        handleNetProbe(res)
    else if tag = "server_info"
        handleServerInfo(res)
    else if tag = "qc_create"
        handleQuickConnectCreate(res)
    else if tag = "qc_poll"
        handleQuickConnectPoll(res)
    else if tag = "login" or tag = "login_2fa"
        handleLoginResponse(res)
    else if tag = "me"
        handleMeResponse(res)
    else if tag = "profile_pin_verify"
        handleProfilePinVerify(res)
    else if tag = "profile_prefs"
        handleProfilePrefs(res)
    else if tag = m.catalogSaveTag
        if not res.ok and m.activeTab = "account" then m.browseStatus.text = "Original language saved on this Roku. Profile sync failed."
    else if Left(tag, 17) = "save_coming_soon_"
        handleComingSoonSave(tag, res)
    else if tag = "save_profile_prefs" or tag = "save_profile_prefs_live_recent"
        ' Persisted remotely to /api/me/prefs; local registry already updated.
    else if tag = "link_title"
        handleLinkedTitle(res)
    else if tag = "home_watch_local_art"
        handleWatchArtLookup(res)
    else if tag = "home_watchlist"
        handleHomeWatchlist(res)
    else if tag = "tab_watchlist"
        handleWatchlistTab(res)
    else if Left(tag, 9) = "disc_tab_"
        handleDiscoverTabResponse(tag, res)
    else if Left(tag, 8) = "cal_tab_" or Left(tag, 7) = "cal_tv_"
        handleCalendarTabResponse(tag, res)
    else if tag = "watchlist_toggle"
        handleWatchlistToggle(res)
    else if tag = "trailer_resolve" or Left(tag, 16) = "trailer_resolve_"
        handleTrailerResolve(tag, res)
    else if tag = "play_tracks" or Left(tag, 12) = "play_tracks_"
        handlePlayTracks(tag, res)
        if tag = ("play_tracks_" + m.activePlaySeq.ToStr()) then requestEpisodePartChapters()
    else if Left(tag, 14) = "part_chapters_"
        handleEpisodePartChapters(tag, res)
    else if Left(tag, 5) = "home_"
        if tag = "home_libs"
            handleHomeLibrariesList(res)
        else
            handleHomeRowResponse(tag, res)
        end if
    else if Left(tag, 7) = "movies_"
        handleCatalogRowResponse("movies", tag, res)
    else if Left(tag, 3) = "tv_"
        handleCatalogRowResponse("tv", tag, res)
    else if tag = "genres_movie" or tag = "genres_tv"
        handleTmdbGenres(tag, res)
    else if Left(tag, 9) = "discover_"
        handleDiscoverCatalogRow(tag, res)
    else if tag = "libraries_list"
        handleLibrariesList(res)
    else if Left(tag, 9) = "lib_view_"
        handleLibraryViewPage(tag, res)
    else if Left(tag, 8) = "lib_row_"
        handleLibraryItemsRow(tag, res)
    else if tag = "local_show_eps"
        handleLocalShowEpisodes(res)
    else if tag = "watch_local_lookup"
        handleWatchLocalLookup(res)
    else if tag = "iptv_channels"
        handleIptvChannels(res)
    else if tag = "iptv_channels_search"
        handleSearchIptvChannels(res)
    else if Left(tag, 11) = "iptv_guide_"
        handleIptvGuide(res)
    else if tag = "iptv_fav"
        handleIptvFav(res)
    else if tag = "iptv_epg" or Left(tag, 9) = "iptv_epg_"
        handleIptvEpg(tag, res)
    else if tag = "iptv_play" or Left(tag, 10) = "iptv_play_"
        handleIptvPlay(tag, res)
    else if tag = "sources_search"
        handleSourcesSearch(res)
    else if tag = "watch_remove" or Left(tag, 13) = "watch_remove_"
        handleWatchRemove(res)
    else if tag = "search_multi" or tag = "search_local"
        handleSearchResults(tag, res)
    else if tag = "search_trending"
        handleSearchTrending(res)
    else if tag = "tmdb_detail"
        handleTmdbDetail(res)
    else if tag = "tmdb_person"
        handleTmdbPerson(res)
    else if tag = "local_tmdb_detail"
        handleLocalTmdbDetail(res)
    else if tag = "tmdb_season"
        handleTmdbSeason(res)
    else if tag = "play_vod" or Left(tag, 9) = "play_vod_"
        handlePlayVodResponse(tag, res)
    else if Left(tag, 7) = "hls_kf_"
        handleHlsKeyframe(tag, res)
    else if tag = "play_stop" or Left(tag, 10) = "play_stop_" or Left(tag, 11) = "roku_issue_"
        ' Fire-and-forget playback stop / diagnostic beacon.
    end if
end sub

' =============================================================================
' CONNECT & AUTH FLOWS
' =============================================================================

sub onConnectButtonIdx(idx as Integer)
    if idx = 0
        openKeyboardDialog("server_url", "Triboon Server Address", "http://192.168.1.50:7777", m.serverUrl, false)
    else if idx = 1
        verifyAndConnect(m.serverUrl)
    end if
end sub

sub verifyAndConnect(rawUrl as String)
    clean = TriboonNormalizeServerUrl(rawUrl)
    if clean = ""
        m.connectStatus.text = "Enter a valid http:// or https:// Triboon server address."
        return
    end if
    m.serverUrl = clean
    m.connectServerDisplay.text = clean
    m.connectStatus.text = "Checking server..."
    apiRequest("verify_server", "GET", "/api/server", invalid, false, 10)
end sub

sub applyServerInfo(info as Dynamic)
    if info = invalid or type(info) <> "roAssociativeArray" then return
    if info.version <> invalid and info.version.ToStr().Trim() <> ""
        m.serverVersion = info.version.ToStr().Trim()
        TriboonRegWrite("serverVersion", m.serverVersion)
    end if
    m.serverSupportsHlsTs = TriboonServerSupportsHlsTs(info)
end sub

sub handleServerInfo(res as Object)
    if res <> invalid and res.ok and TriboonIsValidServerInfo(res.data)
        applyServerInfo(res.data)
    else if res <> invalid and m.activeView = "login" and m.qcCode = "" and serverIsAway(res)
        ' Signed out and the saved server is off: a code or a password cannot work yet.
        showConnection(res.status)
    end if
end sub

' =============================================================================
' CONNECTION VIEW
' Same rules and words as clients/shared/connection-screen.js.
' =============================================================================

' 404 and 5xx come from a proxy in front of a server that is not there. A page instead of
' Triboon's own answer means the same. Being refused (401, 403) is a sign-in matter.
function serverIsAway(res as Object) as Boolean
    if res = invalid then return true
    if res.ok then return res.data = invalid
    return res.status <= 0 or res.status = 404 or res.status >= 500
end function

sub showConnection(status as Integer)
    m.connectionStatus = status
    if m.activeView <> "connection" then showView("connection")
    drawConnection()
    m.connectionAsking = false
    m.connectionLeft = 10
    m.connectionWhen.text = "Trying again in 10s"
    m.connectionTimer.control = "start"
end sub

sub drawConnection()
    ' Link status, never "the internet works": a server in the house opens without internet.
    linked = true
    info = CreateObject("roDeviceInfo")
    if info <> invalid then linked = info.GetLinkStatus()
    wire = 1225
    m.connectionServerIcon.blendColor = "0x6B6E79FF"
    if m.connectionStatus >= 502 and m.connectionStatus <= 504
        m.connectionTitle.text = "Your server isn’t ready yet"
        m.connectionText.text = "It may still be starting. Triboon will open by itself when it’s ready."
        m.connectionServerIcon.blendColor = "0xEDEFF3FF"
        wire = 1458
    else if m.connectionStatus <= 0 and not linked
        m.connectionTitle.text = "No connection"
        m.connectionText.text = "This TV isn’t connected to a network. Check its Wi-Fi or cable."
        wire = 117
    else
        m.connectionTitle.text = "Can’t reach your server"
        m.connectionText.text = "This TV is connected, but Triboon isn’t answering. Check that your server is turned on."
    end if
    m.connectionWire.width = wire
    m.connectionDot.translation = [230 + wire - 13, 291]
end sub

sub updateConnectionButtons()
    for i = 0 to 1
        foc = (i = m.connectionBtnIdx)
        m.connectionBtnFocus[i].visible = foc
        if foc then m.connectionBtnLbl[i].color = "0x14161AFF" else m.connectionBtnLbl[i].color = "0xEDEFF3FF"
    end for
end sub

sub onConnectionTick()
    if m.activeView <> "connection" or m.connectionAsking then return
    m.connectionLeft = m.connectionLeft - 1
    if m.connectionLeft <= 0
        askConnection()
    else
        m.connectionWhen.text = "Trying again in " + m.connectionLeft.ToStr() + "s"
    end if
end sub

sub askConnection()
    if m.connectionAsking then return
    m.connectionAsking = true
    m.connectionTimer.control = "stop"
    m.connectionWhen.text = "Trying now..."
    apiRequest("connection_probe", "GET", "/api/server", invalid, false, 8)
end sub

sub handleConnectionProbe(res as Object)
    if m.activeView <> "connection" then return
    if serverIsAway(res) or (res.ok and not TriboonIsValidServerInfo(res.data))
        showConnection(res.status)
        return
    end if
    if res.ok then applyServerInfo(res.data)
    if m.authToken <> ""
        m.connectionWhen.text = "Opening Triboon..."
        fetchMe()
    else
        showView("login")
        startQuickConnect()
    end if
end sub

' The page stays as it is when the server stops answering while browsing. One failed request can
' be a slow one, so the notice waits until a plain question gets no answer either.
sub noteServerAnswer(tag as String, res as Object)
    if tag = "net_probe" or tag = "connection_probe" or m.currentUser = invalid then return
    if m.activeView <> "browse" and m.activeView <> "detail" then return
    ' Triboon answers 404 and 5xx itself, always as JSON. A proxy in front of a stopped server
    ' sends a page.
    fromProxy = (res.status = 404 or res.status >= 500) and res.isJson <> true
    if res.status > 0 and not fromProxy
        netCameBack()
    else if not m.pendingTasks.DoesExist("net_probe") and not m.netNote.visible
        askNetNote()
    end if
end sub

sub askNetNote()
    if m.activeView <> "browse" and m.activeView <> "detail" then return
    apiRequest("net_probe", "GET", "/api/server", invalid, false, 8)
end sub

sub handleNetProbe(res as Object)
    if m.activeView <> "browse" and m.activeView <> "detail" then return
    if not serverIsAway(res)
        netCameBack()
    else
        m.netNote.visible = true
        m.netNoteTimer.control = "start"
    end if
end sub

sub netCameBack()
    wasOut = m.netNote.visible
    hideNetNote()
    if not wasOut or m.activeView <> "browse" or m.menuEditorOpen then return
    ' A page whose request was lost would show "Loading" or "Could not load" for good.
    note = m.browseStatus.text
    if Left(note, 7) = "Loading" or Left(note, 14) = "Could not load" then loadTab(m.activeTab)
end sub

sub hideNetNote()
    m.netNoteTimer.control = "stop"
    m.netNote.visible = false
    cancelApiTask("net_probe")
end sub

sub handleVerifyServer(res as Object)
    if not res.ok or not TriboonIsValidServerInfo(res.data)
        if res.error <> ""
            m.connectStatus.text = res.error
        else
            m.connectStatus.text = "This address did not respond as a Triboon server."
        end if
        return
    end if
    applyServerInfo(res.data)
    sameServer = (m.serverUrl = TriboonRegRead("serverUrl"))
    TriboonRegWrite("serverUrl", m.serverUrl)
    m.connectStatus.text = ""
    if not sameServer and m.authToken <> ""
        ' This sign-in belongs to the other server and must not be sent to the new one.
        m.authToken = ""
        m.profileProof = ""
        TriboonRegWrite("authToken", "")
        clearUserSessionCaches()
    end if
    fromConnection = m.connectFromConnection
    m.connectFromConnection = false
    if fromConnection and m.authToken <> ""
        fetchMe() ' same address, still signed in
        return
    end if
    showView("login")
    startQuickConnect()
end sub

sub startQuickConnect()
    m.qcCode = ""
    m.qcSecret = ""
    m.qcCodeLabel.text = "Requesting..."
    m.loginStatus.text = "Requesting 6-digit Quick Connect code..."
    apiRequest("qc_create", "POST", "/api/quickconnect", { deviceName: "Roku TV" }, false, 10)
end sub

sub handleQuickConnectCreate(res as Object)
    if not res.ok or res.data = invalid or res.data.code = invalid
        m.qcCodeLabel.text = "Unavailable"
        m.loginStatus.text = "Quick Connect unavailable. Use Sign In with Password."
        return
    end if
    m.qcCode = res.data.code.ToStr()
    m.qcSecret = ""
    if res.data.secret <> invalid then m.qcSecret = res.data.secret.ToStr()
    m.qcCodeLabel.text = m.qcCode
    m.loginStatus.text = "Waiting for approval in Triboon..."
    m.qcPollTimer.control = "start"
end sub

sub onQuickConnectPollTick()
    if m.activeView <> "login" or m.qcCode = "" then return
    pollUrl = "/api/quickconnect/" + m.qcCode
    if m.qcSecret <> invalid and m.qcSecret <> ""
        pollUrl = pollUrl + "?secret=" + m.qcSecret.EncodeUriComponent()
    end if
    apiRequest("qc_poll", "GET", pollUrl, invalid, false, 8)
end sub

sub handleQuickConnectPoll(res as Object)
    if not res.ok or res.data = invalid then return
    st = ""
    if res.data.status <> invalid then st = LCase(res.data.status.ToStr())
    if st = "approved" and res.data.token <> invalid and res.data.token <> ""
        m.qcPollTimer.control = "stop"
        completeSignIn(res.data.token.ToStr(), res.data.user)
    else if st = "expired"
        m.qcPollTimer.control = "stop"
        m.loginStatus.text = "Code expired. Select New Quick Connect Code."
    end if
end sub

sub onLoginButtonIdx(idx as Integer)
    if idx = 0
        startQuickConnect()
    else if idx = 1
        requestRokuUserEmail()
        openKeyboardDialog("login_user", "Username", "Enter Triboon username", m.rfiEmail, false)
    else if idx = 2
        showView("connect")
    end if
end sub

sub handleLoginResponse(res as Object)
    if not res.ok or res.data = invalid
        m.loginStatus.text = res.error
        return
    end if
    if res.data.requiresTwoFactor = true and res.data.challenge <> invalid
        m.pending2faChallenge = res.data.challenge.ToStr()
        openKeyboardDialog("login_2fa", "Two-Factor Code", "Enter 6-digit authenticator code", "", false)
        return
    end if
    if res.data.token <> invalid and res.data.token <> ""
        completeSignIn(res.data.token.ToStr(), res.data.user)
    else
        m.loginStatus.text = "Sign in failed."
    end if
end sub

sub completeSignIn(token as String, userObj as Dynamic)
    m.authToken = token
    TriboonRegWrite("authToken", token)
    if userObj <> invalid
        m.currentUser = userObj
        afterUserLoaded()
    else
        fetchMe()
    end if
end sub

sub fetchMe()
    apiRequest("me", "GET", "/api/me", invalid, true, 12)
end sub

sub handleMeResponse(res as Object)
    ' No answer from the server says nothing about the sign-in: keep it and keep trying.
    if serverIsAway(res)
        showConnection(res.status)
        return
    end if
    if not res.ok or res.data = invalid
        showView("login")
        m.loginStatus.text = res.error
        startQuickConnect()
        return
    end if
    m.currentUser = res.data
    afterUserLoaded()
end sub

sub afterUserLoaded()
    profiles = invalid
    if m.currentUser <> invalid and m.currentUser.profiles <> invalid
        profiles = m.currentUser.profiles
    end if
    if profiles <> invalid and type(profiles) = "roArray" and profiles.Count() > 1
        foundSaved = false
        savedProf = invalid
        for each p in profiles
            if p.id <> invalid and p.id.ToStr() = m.profileId
                foundSaved = true
                savedProf = p
                exit for
            end if
        end for
        savedLocked = false
        if savedProf <> invalid and (savedProf.pinSet = true or savedProf.hasPin = true or savedProf.locked = true)
            savedLocked = true
        end if
        if (not foundSaved) or (savedLocked and (m.profileProof = invalid or m.profileProof = "")) or (not m.pickedProfileThisSession and not m.skipProfilePicker)
            openProfilePicker(profiles)
            return
        end if
    else if profiles <> invalid and type(profiles) = "roArray" and profiles.Count() = 1
        p0 = profiles[0]
        if p0.id <> invalid
            m.profileId = p0.id.ToStr()
            TriboonRegWrite("profileId", m.profileId)
        end if
        if (p0.pinSet = true or p0.hasPin = true or p0.locked = true) and (m.profileProof = invalid or m.profileProof = "")
            openProfilePicker(profiles)
            return
        end if
    end if
    showView("browse")
    fetchProfilePrefs()
    loadTab("home")
    m.profileReady = true
    handlePendingDeepLink()
end sub

sub openProfilePicker(profiles as Object)
    m.profilesListData = profiles
    m.profileCount = profiles.Count()
    m.profileFocusIdx = 0
    m.profileOffset = -1
    for i = 0 to m.profileCount - 1
        p = profiles[i]
        if p.id <> invalid and p.id.ToStr() = m.profileId then m.profileFocusIdx = i
    end for

    shown = m.profileCount
    if shown > 5 then shown = 5
    cardW = 216
    gap = 56
    totalW = shown * cardW + (shown - 1) * gap
    startX = Int((1920 - totalW) / 2)
    m.profileCards.translation = [startX, 384]
    for i = 0 to shown - 1
        m.profCards[i].translation = [i * (cardW + gap), 0]
    end for
    showView("profiles")
end sub

sub onProfileSelectedIdx(idx as Integer)
    if m.profilesListData = invalid or idx < 0 or idx >= m.profilesListData.Count() then return
    cancelApiTask("profile_pin_verify")
    m.pendingPinProfile = invalid
    p = m.profilesListData[idx]
    if p <> invalid and (p.pinSet = true or p.hasPin = true or p.locked = true)
        m.pendingPinProfile = p
        pName = "Profile"
        if p.name <> invalid and p.name.ToStr() <> "" then pName = p.name.ToStr()
        openKeyboardDialog("profile_pin", "Profile PIN", "Enter PIN for " + pName, "", true)
        return
    end if
    m.profileProof = ""
    completeProfileSelect(p)
end sub

sub handleProfilePinVerify(res as Object)
    p = m.pendingPinProfile
    if res <> invalid and res.ok and res.data <> invalid and res.data.ok = true and p <> invalid
        m.profileProof = ""
        if res.data.proof <> invalid then m.profileProof = res.data.proof.ToStr()
        m.pendingPinProfile = invalid
        completeProfileSelect(p)
        return
    end if
    errMsg = "Incorrect PIN. Try again."
    if res <> invalid and res.error <> invalid and res.error <> "" then errMsg = res.error
    showActionMenu("Profile Locked", errMsg, ["OK"], [{ act: "cancel" }])
    if m.profileCards <> invalid then m.profileCards.setFocus(true)
end sub

sub completeProfileSelect(p as Object)
    if p <> invalid and p.id <> invalid
        m.profileId = p.id.ToStr()
        TriboonRegWrite("profileId", m.profileId)
    end if
    clearUserSessionCaches()
    m.pickedProfileThisSession = true
    showView("browse")
    fetchProfilePrefs()
    loadTab("home")
    m.profileReady = true
    handlePendingDeepLink()
end sub

' =============================================================================
' BROWSE TABS & ROWS
' =============================================================================

sub focusActiveBrowseContent()
    if m.activeTab = "livetv"
        if m.liveGuideList <> invalid and m.liveGuideList.content <> invalid and m.liveGuideList.content.getChildCount() > 0
            m.liveGuideList.setFocus(true)
        else if m.liveCatList <> invalid
            m.liveCatList.setFocus(true)
        end if
        return
    end if
    if m.activeTab = "search" and m.searchView <> invalid
        if m.searchLastFocusZone = "results" and m.searchResultsGrid <> invalid and m.searchResultsGrid.content <> invalid and m.searchResultsGrid.content.getChildCount() > 0
            m.searchResultsGrid.setFocus(true)
        else if m.searchLastFocusZone = "suggest" and m.searchSuggestList <> invalid and m.searchSuggestItems <> invalid and m.searchSuggestItems.Count() > 0
            m.searchSuggestList.setFocus(true)
        else if m.searchKeyboard <> invalid
            m.searchLastFocusZone = "keyboard"
            m.searchKeyboard.setFocus(true)
        end if
        return
    end if
    if isGridTabKey(m.activeTab) and m.browseGrid <> invalid and m.browseGrid.visible
        if m.activeTab = "watchlist" and m.watchlistRows <> invalid and not m.browseHasRows
            m.browseFilterBar.setFocus(true)
            updateBrowseFilterBarVisuals(true)
            return
        end if
        if emptyMovieOrShowCatalog()
            m.browseFilterBar.setFocus(true)
            updateBrowseFilterBarVisuals(true)
            return
        end if
        m.browseGrid.setFocus(true)
    else if m.browseRows <> invalid
        m.browseRows.setFocus(true)
    end if
end sub

sub clearBrowseHero(title as String)
    m.browseHeroTitle.text = title
    setBadges(m.heroBadgeGroups, m.heroBadgeLabels, [])
    m.browseHeroOverview.text = ""
    m.pendingBackdropUrl = ""
    if m.heroBackdropTimer <> invalid then m.heroBackdropTimer.control = "stop"
    if m.backdropFadeAnim <> invalid then m.backdropFadeAnim.control = "stop"
    if m.browseBackdrop <> invalid
        m.lastBackdropUrl = ""
        m.browseBackdrop.uri = ""
    end if
end sub

' The scene uses an FHD design canvas. Roku can render it on a smaller UI
' layer even when the video decoder and the connected display support 4K.
function fullHdBrowseGrid() as Boolean
    di = CreateObject("roDeviceInfo")
    if di = invalid then return false
    ui = di.GetUIResolution()
    if ui = invalid or ui.width = invalid or ui.height = invalid then return false
    return ui.width >= 1920 and ui.height >= 1080
end function

' Keep both layouts on one MarkupGrid so paging, selection and detail return
' all use the same flat index. Change geometry only while the tab is empty.
sub applyBrowseDisplay(tabKey as String)
    catalog = (tabKey = "movies" or tabKey = "tv")
    if Left(tabKey, 4) = "lib:" then catalog = isLocalLibraryMeta(getLibraryMetaByTab(tabKey))
    custom = (tabKey = "watchlist" or catalog)
    m.rowsMode = (tabKey = "watchlist" and m.watchlistRowsMode) or (catalog and m.catalogRowsMode)
    compact = custom and not m.rowsMode
    m.browseBackdrop.visible = not custom or m.showBrowseBackdrop
    m.heroBadges.visible = not compact
    m.browseHeroOverview.visible = not compact
    if compact
        ' Keep roughly the same rendered poster and label size on both UI layers.
        if fullHdBrowseGrid()
            m.browseGrid.numColumns = 9
            m.browseGrid.numRows = 3
            m.browseGrid.scale = [0.78, 0.78]
        else
            m.browseGrid.numColumns = 6
            m.browseGrid.numRows = 2
            m.browseGrid.scale = [1.16, 1.16]
        end if
        m.browseGrid.translation = [128, 138]
        m.browseFilterBar.translation = [1176, 52]
        m.browseStatus.translation = [144, 104]
        m.browseStatus.width = 1650
    else
        m.browseGrid.numColumns = 7
        m.browseGrid.scale = [1.0, 1.0]
        m.browseStatus.width = 920
        if m.rowsMode
            m.browseGrid.numRows = 1
            m.browseGrid.translation = [128, 642]
            m.browseFilterBar.translation = [1176, 556]
            m.browseStatus.translation = [144, 568]
        else
            m.browseGrid.numRows = 2
            m.browseGrid.translation = [128, 292]
            m.browseFilterBar.translation = [1176, 230]
            m.browseStatus.translation = [144, 224]
        end if
    end if
    ' Only the customizable tabs use viewport-based paging. Kids and
    ' libraries retain the existing three-row preload window.
    m.browsePageSize = m.browseGrid.numColumns * 3
    if custom then m.browsePageSize = m.browseGrid.numColumns * m.browseGrid.numRows
    if m.rowsMode
        m.browseHeroTitle.translation = [144, 174]
        m.heroBadges.translation = [144, 244]
        m.browseHeroOverview.translation = [144, 306]
        m.browseHeroOverview.height = 160
        m.browseHeroOverview.maxLines = 5
    else
        m.browseHeroTitle.translation = [144, 48]
        m.heroBadges.translation = [144, 114]
        m.browseHeroOverview.translation = [144, 162]
        m.browseHeroOverview.height = 64
        m.browseHeroOverview.maxLines = 2
    end if
end sub

sub loadTab(tabKey as String)
    cancelTabTasks()
    m.linkedTitle = invalid
    m.linkedChannel = ""
    m.watchlistRows = invalid
    m.watchlistView = []
    m.filterBtnIdx = 0
    m.activeTab = tabKey
    activeIdx = 1
    if activeIdx >= m.tabKeys.Count() then activeIdx = 0
    for i = 0 to m.tabKeys.Count() - 1
        if m.tabKeys[i] = tabKey
            m.navFocusIdx = i
            activeIdx = i
        end if
    end for
    updateNavBarVisuals(false)
    m.browseHasRows = false
    m.homeRowsCache = {}
    m.discoverTabCache = {}
    m.discoverTabSeq = m.discoverTabSeq + 1
    m.calendarTabCache = {}
    m.calendarTabSeq = m.calendarTabSeq + 1
    m.calendarUpcoming = []
    m.calendarShowQueried = {}
    m.calendarTvQueue = []
    m.calendarTvActive = 0
    m.searchCache = {}
    m.discoverBaseQuery = ""
    m.discoverDone = true
    m.discoverInflight = 0
    m.discoverCache = {}
    m.discoverRenderedPages = {}
    m.discoverSeenIds = {}
    resetLibraryPages()
    m.browseRows.content = CreateObject("roSGNode", "ContentNode")
    if m.browseGrid <> invalid then m.browseGrid.content = CreateObject("roSGNode", "ContentNode")

    ' Clear stale hero artwork and metadata from the previous tab immediately
    if activeIdx < m.tabTitles.Count()
        clearBrowseHero(m.tabTitles[activeIdx])
    else
        clearBrowseHero("Triboon")
    end if
    isLiveTab = (tabKey = "livetv")
    if isLiveTab then clearLiveGuide()
    isSearchTab = (tabKey = "search")
    isGridTab = isGridTabKey(tabKey)
    if m.liveGuideView <> invalid
        m.liveGuideView.visible = isLiveTab
    end if
    if m.searchView <> invalid
        m.searchView.visible = isSearchTab
    end if
    if not isSearchTab and m.searchDebounceTimer <> invalid
        m.searchDebounceTimer.control = "stop"
    end if
    if m.browseFilterBar <> invalid
        m.browseFilterBar.visible = isGridTab
    end if
    m.browseRows.visible = (not isLiveTab and not isSearchTab and not isGridTab)
    if m.browseGrid <> invalid
        m.browseGrid.visible = (not isLiveTab and not isSearchTab and isGridTab)
        applyBrowseDisplay(tabKey)
    end if
    if isGridTab then updateBrowseFilterBarVisuals(false)
    if tabKey <> "search" and m.activeView = "browse"
        focusActiveBrowseContent()
    end if

    if tabKey = "home"
        m.browseStatus.text = "Loading Home..."
        m.homeLibsMeta = []
        apiRequest("home_watch", "GET", "/api/watch?profile=" + m.profileId.EncodeUriComponent(), invalid, true, 12)
        apiRequest("home_watchlist", "GET", "/api/watchlist", invalid, true, 12)
        apiRequest("home_libs", "GET", "/api/libraries", invalid, true, 12)
        apiRequest("home_trending", "GET", "/api/tmdb/trending/all/day", invalid, true, 12)
        apiRequest("home_now_playing", "GET", "/api/tmdb/movie/now_playing", invalid, true, 12)
        apiRequest("home_on_air", "GET", "/api/tmdb/tv/on_the_air", invalid, true, 12)
        loadHomePopular()
    else if tabKey = "watchlist"
        m.browseStatus.text = "Loading Watchlist..."
        apiRequest("tab_watchlist", "GET", "/api/watchlist", invalid, true, 12)
    else if tabKey = "discover"
        loadDiscoverTab()
    else if tabKey = "calendar"
        loadCalendarTab()
    else if tabKey = "movies"
        if m.tmdbGenres.movie.Count() = 0
            apiRequest("genres_movie", "GET", "/api/tmdb/genre/movie/list", invalid, true, 12)
        end if
        loadCatalogTabRows("movies")
    else if tabKey = "tv"
        if m.tmdbGenres.tv.Count() = 0
            apiRequest("genres_tv", "GET", "/api/tmdb/genre/tv/list", invalid, true, 12)
        end if
        loadCatalogTabRows("tv")
    else if tabKey = "kids"
        if m.tmdbGenres.movie.Count() = 0
            apiRequest("genres_movie", "GET", "/api/tmdb/genre/movie/list", invalid, true, 12)
        end if
        loadCatalogTabRows("kids")
    else if Left(tabKey, 4) = "lib:"
        if m.tmdbGenres.movie.Count() = 0
            apiRequest("genres_movie", "GET", "/api/tmdb/genre/movie/list", invalid, true, 12)
        end if
        if m.tmdbGenres.tv.Count() = 0
            apiRequest("genres_tv", "GET", "/api/tmdb/genre/tv/list", invalid, true, 12)
        end if
        loadLibraryTabRows(tabKey, 0)
    else if tabKey = "libraries"
        m.browseStatus.text = "Loading Libraries..."
        apiRequest("libraries_list", "GET", "/api/libraries", invalid, true, 12)
    else if tabKey = "livetv"
        m.browseStatus.text = ""
        if m.liveGuideHeader <> invalid then m.liveGuideHeader.text = "LIVE TV GUIDE"
        if m.liveGuideClock <> invalid then m.liveGuideClock.text = formatLiveGuideClock() + "   •   * Fav / Search   •   OK Watch"
        if m.liveGuideFocusTitle <> invalid then m.liveGuideFocusTitle.text = "Loading Live TV Guide..."
        if m.liveGuideFocusDesc <> invalid then m.liveGuideFocusDesc.text = ""
        if m.liveGuideStatus <> invalid then m.liveGuideStatus.text = "Loading channels..."
        apiRequest("iptv_channels", "GET", "/api/iptv/channels?lean=1" + iptvProfileParam(), invalid, true, 15)
    else if tabKey = "search"
        m.browseStatus.text = ""
        m.searchLastFocusZone = "keyboard"
        if m.searchTrendingCache = invalid
            apiRequest("search_trending", "GET", "/api/tmdb/trending/all/day", invalid, true, 12)
        end if
        if m.liveAllChannels = invalid or m.liveAllChannels.Count() = 0
            apiRequest("iptv_channels_search", "GET", "/api/iptv/channels?lean=1" + iptvProfileParam(), invalid, true, 15)
        end if
        curQ = ""
        if m.searchKeyboard <> invalid then curQ = m.searchKeyboard.text.Trim()
        if Len(curQ) >= 2
            m.searchDraft = curQ
            triggerLiveSearch(curQ)
        else
            renderSearchEmptyState()
        end if
        if m.activeView = "browse" and m.searchKeyboard <> invalid
            m.searchKeyboard.setFocus(true)
        end if
    else if tabKey = "account"
        renderAccountTab()
    end if
end sub

' API replies can land while the left menu editor is open. Update content
' underneath it, but leave the D-pad routed to the visible overlay.
function canFocusBrowseAfterLoad() as Boolean
    return m.activeView = "browse" and not m.menuEditorOpen and not m.navBar.isInFocusChain()
end function

sub setBrowseContent(root as Object)
    prevRow = 0
    prevCol = 0
    keepFocus = false
    if m.browseHasRows and m.browseRows.rowItemFocused <> invalid and m.browseRows.rowItemFocused.Count() >= 2
        prevRow = m.browseRows.rowItemFocused[0]
        prevCol = m.browseRows.rowItemFocused[1]
        if prevRow > 0 or prevCol > 0 then keepFocus = true
    end if
    m.browseRows.content = root
    if root <> invalid and root.getChildCount() > 0
        m.browseHasRows = true
        if keepFocus and prevRow < root.getChildCount()
            rowNode = root.getChild(prevRow)
            if rowNode <> invalid and prevCol < rowNode.getChildCount()
                m.browseRows.jumpToRowItem = [prevRow, prevCol]
            end if
        else if not keepFocus
            m.browseRows.jumpToRowItem = [0, 0]
        end if
    end if
    syncBrowseHeroToFocused()
    if canFocusBrowseAfterLoad() and (m.browseFilterBar = invalid or not m.browseFilterBar.isInFocusChain()) then m.browseRows.setFocus(true)
end sub

sub renderAccountTab()
    verTag = ""
    if m.serverVersion <> invalid and m.serverVersion <> "" then verTag = " (v" + m.serverVersion + ")"
    upgradeNote = ""
    if m.serverSupportsHlsTs = false then upgradeNote = "  •  Update server to v3.6.11+ for Roku audio"
    m.browseStatus.text = "Server: " + m.serverUrl + verTag + "  •  Profile: " + m.profileId + upgradeNote
    root = CreateObject("roSGNode", "ContentNode")
    row = root.createChild("ContentNode")
    row.title = "Account & Server"
    skipLbl = "Skip Startup Picker: Off"
    if m.skipProfilePicker then skipLbl = "Skip Startup Picker: On"
    soonLbl = "Coming Soon Titles: Shown"
    if m.hideComingSoon = "1" then soonLbl = "Coming Soon Titles: Hidden"
    actions = [
        { title: "Switch Profile", action: "switch_profile", desc: "Switch to another profile on this Triboon account." },
        { title: skipLbl, action: "toggle_skip_picker", desc: "Skip the profile picker when opening Triboon on this Roku." },
        { title: "Customize Left Menu", action: "customize_menu", desc: "Reorder or hide items in the left sidebar (syncs across devices)." },
        { title: "Display options", action: "display", desc: "Choose rows or a full-screen grid and show or hide backdrop art on this Roku." },
        { title: "Original Language", action: "catalog_language", desc: catalogLanguageLabel() + " • Filter movie and TV recommendations on Home and Discover for this profile." },
        { title: soonLbl, action: "toggle_coming_soon", desc: "Show or hide movies still only in cinemas and shows that haven't started, for this profile. Search stays complete." },
        { title: "Change Server", action: "change_server", desc: "Connect this Roku to a different Triboon server address." },
        { title: "Sign Out", action: "sign_out", desc: "Sign out of this account on this Roku device." }
    ]
    for each a in actions
        item = row.createChild("ContentNode")
        item.title = a.title
        item.addFields({ itemKind: "account_action", actionId: a.action, rawTitle: a.title, overview: a.desc })
    end for
    setBrowseContent(root)
end sub

function smartLibraryDiscoverPath(lib as Object) as String
    mType = "movie"
    if lib.mediaType <> invalid and LCase(lib.mediaType.ToStr()) = "tv" then mType = "tv"
    if lib.kind <> invalid and LCase(lib.kind.ToStr()) = "tv" then mType = "tv"
    sortBy = "popularity.desc"
    if lib.sort <> invalid and lib.sort.ToStr() <> "" then sortBy = lib.sort.ToStr()
    qPath = "/api/tmdb/discover/" + mType + "?sort_by=" + sortBy.EncodeUriComponent()
    if lib.genreId <> invalid and lib.genreId.ToStr() <> ""
        qPath = qPath + "&with_genres=" + lib.genreId.ToStr().EncodeUriComponent()
    end if
    return qPath
end function

sub handleHomeLibrariesList(res as Object)
    if not res.ok or res.data = invalid then return
    libs = invalid
    if type(res.data) = "roArray"
        libs = res.data
    else if type(res.data) = "roAssociativeArray" and res.data.libraries <> invalid
        libs = res.data.libraries
    end if
    if libs = invalid or type(libs) <> "roArray" then return
    rebuildSidebarWithLibraries(libs)
    if m.activeTab <> "home" then return
    m.homeLibsMeta = libs
    for each lib in m.homeLibsMeta
        if lib.id <> invalid
            if lib.path <> invalid and lib.path.ToStr().Trim() <> ""
                apiRequest("home_lib_" + lib.id.ToStr(), "GET", "/api/libraries/" + lib.id.ToStr() + "/items?offset=0&limit=30", invalid, true, 15)
            else
                apiRequest("home_lib_" + lib.id.ToStr(), "GET", smartLibraryDiscoverPath(lib), invalid, true, 15)
            end if
        end if
    end for
end sub

' Saved places by watch key, so a title page can continue where the viewer stopped.
sub rememberWatchPlace(wk as String, posSec as Float, durSec as Float, isWatched as Boolean)
    if wk = "" then return
    if isWatched or posSec <= 30 or (durSec > 60 and posSec / durSec >= 0.94)
        m.watchPlaces.Delete(wk)
    else
        m.watchPlaces[wk] = Int(posSec)
    end if
end sub

' Where Play on a title page starts: the saved place, or 0 for "Start from Beginning".
function titleStartSec(wk as String) as Integer
    if m.startOver then return 0
    return savedPlaceSec(wk)
end function

function savedPlaceSec(wk as String) as Integer
    if wk = "" or m.watchedMap.DoesExist(wk) or not m.watchPlaces.DoesExist(wk) then return 0
    return m.watchPlaces[wk]
end function

sub ingestWatchRows(watchRows as Object)
    ' A list asked for just as a film stopped can still hold the place from before.
    justSaved = (m.lastPlaceKey <> "" and m.lastPlaceClock.TotalSeconds() < 10)
    lastPlace = 0
    if justSaved then lastPlace = savedPlaceSec(m.lastPlaceKey)
    m.watchPlaces = {}
    m.watchedMap = {}
    m.watchedShowIds = {}
    m.watchedItems = []
    if watchRows = invalid or type(watchRows) <> "roArray" then return
    for each w in watchRows
        if w = invalid or w.key = invalid then continue for
        wk = w.key.ToStr()
        if w.watched = true
            m.watchedMap[wk] = true
            m.watchedItems.Push(w)
            if Left(wk, 8) = "tmdb:tv:"
                parts = wk.Split(":")
                if parts.Count() >= 3
                    m.watchedShowIds["tmdb:tv:" + parts[2]] = true
                end if
            end if
        else
            playPos = 0.0
            playDur = 0.0
            if w.position <> invalid then playPos = Val(w.position.ToStr())
            if w.duration <> invalid then playDur = Val(w.duration.ToStr())
            rememberWatchPlace(wk, playPos, playDur, false)
        end if
    end for
    if justSaved
        m.watchPlaces.Delete(m.lastPlaceKey)
        if lastPlace > 0 then m.watchPlaces[m.lastPlaceKey] = lastPlace
    end if
end sub

function isTmdbWatched(mType as String, tmdbId as Integer) as Boolean
    if tmdbId <= 0 then return false
    k = "tmdb:" + mType + ":" + tmdbId.ToStr()
    if m.watchedMap.DoesExist(k) then return true
    if mType = "tv" and m.watchedShowIds.DoesExist(k) then return true
    return false
end function

sub handleHomeRowResponse(tag as String, res as Object)
    if tag = "home_watch" and res.ok and res.data <> invalid and type(res.data) = "roArray"
        ingestWatchRows(res.data)
        if m.activeView = "detail" and m.detailContext <> invalid then refreshDetailActionBar()
    end if
    if tag = "home_watch" then playLinkedTitle()
    if m.activeTab <> "home" then return
    if res.ok and res.data <> invalid
        m.homeRowsCache[tag] = res.data
        if tag = "home_watch" and type(res.data) = "roArray"
            requestMissingWatchLocalArt(res.data)
        end if
    end if
    rebuildHomeRows()
end sub

sub requestMissingWatchLocalArt(watchRows as Object)
    missing = []
    for each w in watchRows
        if w <> invalid and w.watched <> true and w.key <> invalid
            wk = w.key.ToStr()
            if Left(LCase(wk), 6) = "local:" and not m.localArtByKey.DoesExist(wk)
                missing.Push(wk)
                if missing.Count() >= 25 then exit for
            end if
        end if
    end for
    if missing.Count() > 0
        apiRequest("home_watch_local_art", "GET", "/api/libraries/local-lookup?keys=" + missing.Join(",").EncodeUriComponent(), invalid, true, 12)
    end if
end sub

sub handleWatchArtLookup(res as Object)
    if not res.ok or res.data = invalid or res.data.items = invalid then return
    updated = false
    for each k in res.data.items
        it = res.data.items[k]
        if it <> invalid
            cacheLocalArtEntry(k, it)
            updated = true
        end if
    end for
    if updated and m.activeTab = "home"
        rebuildHomeRows()
    end if
end sub

sub cacheLocalArtEntry(keyStr as String, it as Object)
    if keyStr = "" or it = invalid then return
    artU = localPosterFor(it)
    thumbU = ""
    if it.thumbUrl <> invalid and it.thumbUrl.ToStr() <> ""
        thumbU = TriboonResolveUrl(m.serverUrl, it.thumbUrl)
    end if
    bgU = ""
    if it.backdrop <> invalid and it.backdrop.ToStr() <> ""
        bgU = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(it.backdrop, backdropImgSize()))
    else if it.backdropUrl <> invalid and it.backdropUrl.ToStr() <> ""
        bgU = TriboonResolveUrl(m.serverUrl, it.backdropUrl)
    else if thumbU <> ""
        bgU = thumbU
    end if
    ovU = ""
    if it.overview <> invalid and it.overview.ToStr() <> ""
        ovU = it.overview.ToStr()
    else if it.description <> invalid and it.description.ToStr() <> ""
        ovU = it.description.ToStr()
    else if it.plot <> invalid and it.plot.ToStr() <> ""
        ovU = it.plot.ToStr()
    end if
    yrU = 0
    if it.year <> invalid then yrU = Int(Val(it.year.ToStr()))
    if m.localArtByKey.Count() >= 300 and not m.localArtByKey.DoesExist(keyStr)
        m.localArtByKey = {}
    end if
    m.localArtByKey[keyStr] = {
        poster: artU,
        thumb: thumbU,
        backdrop: bgU,
        overview: ovU,
        year: yrU
    }
end sub

sub handleHomeWatchlist(res as Object)
    if not res.ok or res.data = invalid or type(res.data) <> "roArray" then return
    m.watchlistMap = {}
    for each w in res.data
        if w <> invalid and w.key <> invalid and w.key.ToStr() <> ""
            m.watchlistMap[w.key.ToStr()] = true
        end if
    end for
    m.homeRowsCache["home_watchlist"] = res.data
    if m.activeTab = "home"
        rebuildHomeRows()
    end if
end sub

sub handleWatchlistToggle(res as Object)
    if not res.ok or res.data = invalid or res.data.key = invalid then return
    wk = res.data.key.ToStr()
    if res.data.on = true
        m.watchlistMap[wk] = true
        if m.activeView = "detail" then m.detailStatus.text = "Added to Watchlist"
    else
        m.watchlistMap.Delete(wk)
        if m.activeView = "detail" then m.detailStatus.text = "Removed from Watchlist"
    end if
    if m.activeView = "detail" and m.detailContext <> invalid
        refreshDetailActionBar()
    end if
    if m.activeTab = "watchlist"
        apiRequest("tab_watchlist", "GET", "/api/watchlist", invalid, true, 12)
    end if
end sub

function watchlistMediaType(w as Object) as String
    key = LCase(w.key.ToStr())
    kind = ""
    if w.meta.type <> invalid then kind = LCase(w.meta.type.ToStr())
    if Left(key, 10) = "audiobook:" or kind = "audiobook" then return ""
    if Left(key, 8) = "tmdb:tv:" then return "tv"
    if Left(key, 11) = "tmdb:movie:" then return "movie"
    if kind = "tv" or kind = "series" or kind = "show" or kind = "episode" then return "tv"
    return "movie"
end function

function appendWatchlistItemToParent(parent as Object, w as Dynamic) as Boolean
    if parent = invalid or w = invalid or w.key = invalid then return false
    wk = w.key.ToStr()
    meta = w.meta
    if meta = invalid then return false
    wType = watchlistMediaType(w)
    if wType = "" then return false
    rawTitle = "Saved"
    if meta.title <> invalid and meta.title.ToStr() <> "" then rawTitle = meta.title.ToStr()
    wPoster = ""
    if meta.poster <> invalid and meta.poster.ToStr() <> ""
        pRaw = meta.poster.ToStr()
        if Left(pRaw, 5) = "/api/" or Left(LCase(pRaw), 4) = "http"
            wPoster = TriboonResolveUrl(m.serverUrl, pRaw)
        else
            wPoster = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(pRaw, "w342"))
        end if
    end if
    wBg = ""
    if meta.backdrop <> invalid and meta.backdrop.ToStr() <> ""
        bRaw = meta.backdrop.ToStr()
        if Left(bRaw, 5) = "/api/" or Left(LCase(bRaw), 4) = "http"
            wBg = TriboonResolveUrl(m.serverUrl, bRaw)
        else
            wBg = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(bRaw, backdropImgSize()))
        end if
    end if
    wYear = 0
    if meta.year <> invalid then wYear = Int(Val(meta.year.ToStr()))
    wOv = ""
    if meta.overview <> invalid then wOv = meta.overview.ToStr()
    tmdbIdNum = 0
    if meta.tmdbId <> invalid then tmdbIdNum = Int(Val(meta.tmdbId.ToStr()))
    if tmdbIdNum = 0 and Left(LCase(wk), 5) = "tmdb:"
        kp = wk.Split(":")
        if kp.Count() >= 3
            tmdbIdNum = Int(Val(kp[2]))
        end if
    end if
    if tmdbIdNum > 0
        mType = wType
        pPath = ""
        if meta.poster <> invalid then pPath = meta.poster.ToStr()
        item = parent.createChild("ContentNode")
        item.title = TriboonFormatText(rawTitle)
        if wPoster <> "" then item.HDPosterUrl = wPoster
        item.addFields({
            itemKind: "tmdb",
            rawTitle: rawTitle,
            tmdbId: tmdbIdNum,
            mediaType: mType,
            watchKey: wk,
            year: wYear,
            overview: wOv,
            posterPath: pPath,
            backdropUrl: wBg,
            voteAverage: 0.0,
            isWatched: isTmdbWatched(mType, tmdbIdNum),
            progress: 0.0
        })
        return true
    else if meta.libId <> invalid and meta.idx <> invalid
        locKind = "movie"
        if wType = "tv" then locKind = "show"
        item = parent.createChild("ContentNode")
        item.title = TriboonFormatText(rawTitle)
        if wPoster <> "" then item.HDPosterUrl = wPoster
        item.addFields({
            itemKind: "local",
            rawTitle: rawTitle,
            libId: meta.libId.ToStr(),
            libName: "Library",
            localIdx: Int(Val(meta.idx.ToStr())),
            localKind: locKind,
            tmdbId: 0,
            voteAverage: 0.0,
            watchKey: wk,
            year: wYear,
            overview: wOv,
            backdropUrl: wBg,
            fallbackThumbUrl: wBg,
            isWatched: (wk <> "" and m.watchedMap.DoesExist(wk)),
            progress: 0.0
        })
        return true
    end if
    return false
end function

sub resetWatchlistFilters()
    m.watchlistType = "All"
    m.watchlistSort = "Newest"
end sub

sub openWatchlistPicker(kind as String)
    if kind = "type"
        choices = ["All", "Movies", "TV Shows"]
        labels = ["All titles", "Movies", "TV shows"]
        prompt = "Show titles"
        current = m.watchlistType
    else
        choices = ["Newest", "Oldest", "A–Z", "Z–A"]
        labels = ["Newest added", "Oldest added", "Title A–Z", "Title Z–A"]
        prompt = "Sort Watchlist"
        current = m.watchlistSort
    end if
    acts = []
    for each choice in choices
        acts.Push({ act: "watchlist_filter", kind: kind, value: choice })
    end for
    showActionMenu(prompt, "Current: " + current, labels, acts)
end sub

sub handleWatchlistTab(res as Object)
    if m.activeTab <> "watchlist" or m.browseGrid = invalid then return
    if not res.ok or type(res.data) <> "roArray"
        m.browseStatus.text = "Could not load Watchlist. Select Watchlist again to retry."
        return
    end if
    m.watchlistRows = res.data
    m.watchlistMap = {}
    for each w in m.watchlistRows
        if w <> invalid and w.key <> invalid and w.key.ToStr() <> ""
            m.watchlistMap[w.key.ToStr()] = true
        end if
    end for
    renderWatchlistGrid()
end sub

' The server returns newest added first. Keep that array and the membership map intact.
' Only the view is sorted, so switching back to Date added requires no extra API calls.
function watchlistProjection(rows as Object, showType as String, order as String) as Object
    view = []
    alphabetical = (order = "A–Z" or order = "Z–A")
    undated = []
    for each w in rows
        if w = invalid or w.key = invalid or w.meta = invalid then continue for
        media = watchlistMediaType(w)
        if media = "" then continue for
        if showType = "Movies" and media <> "movie" then continue for
        if showType = "TV Shows" and media <> "tv" then continue for
        entry = { row: w }
        if alphabetical
            entry.title = "Saved"
            if w.meta.title <> invalid then entry.title = w.meta.title.ToStr().Trim()
        else if w.addedAt = invalid or Val(w.addedAt.ToStr()) <= 0
            undated.Push(entry)
            continue for
        end if
        view.Push(entry)
    end for
    if alphabetical then view.SortBy("title", "i")
    if order = "Oldest" or order = "Z–A"
        lo = 0
        hi = view.Count() - 1
        while lo < hi
            saved = view[lo]
            view[lo] = view[hi]
            view[hi] = saved
            lo = lo + 1
            hi = hi - 1
        end while
    end if
    view.Append(undated)
    return view
end function

' Keep the full Watchlist for sorting but build only one screen and a spare
' row of content nodes per batch. MarkupGrid creates visible posters on demand.
sub appendWatchlistBatch(gridRoot as Object)
    count = m.watchlistView.Count()
    target = m.browsePageSize + m.browseGrid.numColumns
    added = 0
    while m.watchlistCursor < count and added < 56 and added < target
        idx = m.watchlistCursor
        m.watchlistCursor = m.watchlistCursor + 1
        if appendWatchlistItemToParent(gridRoot, m.watchlistView[idx].row) then added = added + 1
    end while
end sub

sub renderWatchlistGrid()
    if m.activeTab <> "watchlist" or m.watchlistRows = invalid or m.browseGrid = invalid then return
    m.watchlistView = watchlistProjection(m.watchlistRows, m.watchlistType, m.watchlistSort)
    m.watchlistCursor = 0
    gridRoot = CreateObject("roSGNode", "ContentNode")
    appendWatchlistBatch(gridRoot)
    m.browseGrid.content = gridRoot
    if gridRoot.getChildCount() > 0
        m.browseHasRows = true
        m.browseStatus.text = ""
        m.browseGrid.jumpToItem = 0
        syncBrowseHeroToFocused()
    else
        m.browseHasRows = false
        m.browseHeroTitle.text = "WATCHLIST"
        setBadges(m.heroBadgeGroups, m.heroBadgeLabels, [])
        m.browseHeroOverview.text = ""
        m.pendingBackdropUrl = ""
        if m.heroBackdropTimer <> invalid then m.heroBackdropTimer.control = "stop"
        if m.browseBackdrop <> invalid
            m.lastBackdropUrl = ""
            m.browseBackdrop.uri = ""
        end if
        m.browseStatus.text = "Your Watchlist is empty. Open any movie or show and select Watchlist to save it here."
        if m.watchlistType <> "All" and m.watchlistRows.Count() > 0
            m.browseStatus.text = "No matches. Change Type or select Reset to see all saved titles."
        end if
        m.filterBtnIdx = 0
    end if
    if canFocusBrowseAfterLoad()
        updateBrowseFilterBarVisuals(false)
        focusActiveBrowseContent()
    end if
end sub

sub addWatchlistRow(root as Object, rowTitle as String, rows as Dynamic)
    if type(rows) <> "roArray" or rows.Count() = 0 then return
    row = CreateObject("roSGNode", "ContentNode")
    row.title = TriboonFormatText(rowTitle)
    added = 0
    for each w in rows
        if appendWatchlistItemToParent(row, w)
            added = added + 1
            if added >= 20 then exit for
        end if
    end for
    if added > 0 then root.appendChild(row)
end sub

function catalogLanguageQuery() as String
    if m.catalogLanguage = "all" then return ""
    return "&with_original_language=" + m.catalogLanguage
end function

sub loadHomePopular()
    ' The unfiltered popular endpoints return only the first worldwide page.
    if m.catalogLanguage = "all"
        apiRequest("home_movies", "GET", "/api/tmdb/movie/popular", invalid, true, 12)
        apiRequest("home_tv", "GET", "/api/tmdb/tv/popular", invalid, true, 12)
    else
        requestPopularByLanguage("home_movies", "home_tv")
    end if
end sub

sub requestPopularByLanguage(movieTag as String, tvTag as String)
    query = "?sort_by=popularity.desc&include_adult=false" + catalogLanguageQuery()
    apiRequest(movieTag, "GET", "/api/tmdb/discover/movie" + query, invalid, true, 12)
    apiRequest(tvTag, "GET", "/api/tmdb/discover/tv" + query, invalid, true, 12)
end sub

sub rebuildHomeRows()
    root = CreateObject("roSGNode", "ContentNode")
    if m.homeRowsCache.DoesExist("home_watch")
        addWatchRow(root, "Continue Watching", m.homeRowsCache["home_watch"])
    end if
    if m.homeRowsCache.DoesExist("home_watchlist")
        addWatchlistRow(root, "My Watchlist", m.homeRowsCache["home_watchlist"])
    end if
    if m.homeLibsMeta <> invalid and type(m.homeLibsMeta) = "roArray"
        for each lib in m.homeLibsMeta
            if lib.id <> invalid
                lk = "home_lib_" + lib.id.ToStr()
                if m.homeRowsCache.DoesExist(lk)
                    libData = m.homeRowsCache[lk]
                    if libData.items <> invalid
                        addLocalItemsRow(root, lib, libData.items)
                    else if libData.results <> invalid
                        mType = "movie"
                        if lib.mediaType <> invalid and LCase(lib.mediaType.ToStr()) = "tv" then mType = "tv"
                        addTmdbRow(root, lib.name, libData, mType)
                    end if
                end if
            end if
        end for
    end if
    if m.homeRowsCache.DoesExist("home_trending")
        addRecommendationRow(root, "Trending Today", m.homeRowsCache["home_trending"], "")
    end if
    if m.homeRowsCache.DoesExist("home_now_playing")
        addRecommendationRow(root, "New Movies", m.homeRowsCache["home_now_playing"], "movie")
    end if
    if m.homeRowsCache.DoesExist("home_on_air")
        addRecommendationRow(root, "Airing This Week", m.homeRowsCache["home_on_air"], "tv")
    end if
    if m.homeRowsCache.DoesExist("home_movies")
        addRecommendationRow(root, "Popular Movies", m.homeRowsCache["home_movies"], "movie")
    end if
    if m.homeRowsCache.DoesExist("home_tv")
        addRecommendationRow(root, "Popular TV Shows", m.homeRowsCache["home_tv"], "tv")
    end if
    setRecommendationContent(root, "home_")
end sub

function localPosterFor(it as Object) as String
    if it = invalid then return ""
    if it.artUrl <> invalid and it.artUrl.ToStr() <> ""
        return TriboonResolveUrl(m.serverUrl, it.artUrl)
    else if it.poster <> invalid and it.poster.ToStr() <> ""
        return TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(it.poster, "w342"))
    else if it.thumbUrl <> invalid and it.thumbUrl.ToStr() <> ""
        return TriboonResolveUrl(m.serverUrl, it.thumbUrl)
    end if
    return ""
end function

function localEpisodeStillFor(ep as Object, wideFallback = "" as String) as String
    if ep = invalid then return ""
    if ep.thumbUrl <> invalid and ep.thumbUrl.ToStr() <> ""
        return TriboonResolveUrl(m.serverUrl, ep.thumbUrl)
    else if ep.backdrop <> invalid and ep.backdrop.ToStr() <> ""
        return TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(ep.backdrop, "w500"))
    else if wideFallback <> ""
        return wideFallback
    else if ep.artUrl <> invalid and ep.artUrl.ToStr() <> ""
        return TriboonResolveUrl(m.serverUrl, ep.artUrl)
    else if ep.poster <> invalid and ep.poster.ToStr() <> ""
        return TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(ep.poster, "w342"))
    end if
    return ""
end function

sub setFormattedDescription(lblNode as Object, rawText as Dynamic, maxChars = 62 as Integer, maxLines = 3 as Integer)
    if lblNode = invalid then return
    txt = ""
    if rawText <> invalid then txt = rawText.ToStr().Trim()
    if txt = ""
        lblNode.text = ""
        lblNode.horizAlign = "left"
        return
    end if
    if TriboonHasRtl(txt)
        lblNode.text = TriboonFormatParagraph(txt, maxChars, maxLines)
        if TriboonIsPrimaryRtl(txt)
            lblNode.horizAlign = "right"
        else
            lblNode.horizAlign = "left"
        end if
    else
        lblNode.text = txt
        lblNode.horizAlign = "left"
    end if
end sub

sub appendLocalItemToParent(parent as Object, lib as Object, it as Object, rowName as String)
    if parent = invalid or it = invalid then return
    node = parent.createChild("ContentNode")
    rawT = "Untitled"
    if it.title <> invalid and it.title.ToStr() <> "" then rawT = it.title.ToStr()
    node.title = TriboonFormatText(rawT)
    node.HDPosterUrl = localPosterFor(it)
    libIdStr = ""
    if lib <> invalid and lib.id <> invalid and lib.id.ToStr() <> ""
        libIdStr = lib.id.ToStr()
    else if it.libraryId <> invalid and it.libraryId.ToStr() <> ""
        libIdStr = it.libraryId.ToStr()
    end if
    itemLibName = rowName
    if it.libraryName <> invalid and it.libraryName.ToStr() <> "" then itemLibName = it.libraryName.ToStr()
    wk = ""
    if it.watchKey <> invalid and it.watchKey.ToStr() <> "" then wk = it.watchKey.ToStr()
    ovStr = ""
    if it.overview <> invalid and it.overview.ToStr() <> ""
        ovStr = it.overview.ToStr()
    else if it.description <> invalid and it.description.ToStr() <> ""
        ovStr = it.description.ToStr()
    else if it.plot <> invalid and it.plot.ToStr() <> ""
        ovStr = it.plot.ToStr()
    end if
    yrVal = 0
    if it.year <> invalid then yrVal = Int(Val(it.year.ToStr()))
    tmdbNum = 0
    if it.tmdbId <> invalid then tmdbNum = Int(Val(it.tmdbId.ToStr()))
    voteVal = 0.0
    if it.voteAverage <> invalid
        voteVal = Val(it.voteAverage.ToStr())
    else if it.rating <> invalid
        voteVal = Val(it.rating.ToStr())
    end if
    locKind = "movie"
    if it.kind <> invalid and it.kind.ToStr() <> "" then locKind = LCase(it.kind.ToStr())
    thumbStr = ""
    if it.thumbUrl <> invalid and it.thumbUrl.ToStr() <> ""
        thumbStr = TriboonResolveUrl(m.serverUrl, it.thumbUrl)
    end if
    bgStr = ""
    if it.backdrop <> invalid and it.backdrop.ToStr() <> ""
        bgStr = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(it.backdrop, backdropImgSize()))
    else if it.backdropUrl <> invalid and it.backdropUrl.ToStr() <> ""
        bgStr = TriboonResolveUrl(m.serverUrl, it.backdropUrl)
    else if thumbStr <> ""
        ' 16:9 server-generated frame thumbnail gives every custom/Persian movie or show a real cinema backdrop
        bgStr = thumbStr
    end if
    itemIdxVal = 0
    if it.idx <> invalid then itemIdxVal = Int(Val(it.idx.ToStr()))
    if wk <> "" then cacheLocalArtEntry(wk, it)
    if libIdStr <> "" then cacheLocalArtEntry("local:" + libIdStr + ":" + itemIdxVal.ToStr(), it)
    node.addFields({
        itemKind: "local",
        rawTitle: rawT,
        libId: libIdStr,
        libName: itemLibName,
        localIdx: itemIdxVal,
        localKind: locKind,
        tmdbId: tmdbNum,
        voteAverage: voteVal,
        watchKey: wk,
        year: yrVal,
        overview: ovStr,
        backdropUrl: bgStr,
        fallbackThumbUrl: thumbStr,
        isWatched: (wk <> "" and m.watchedMap.DoesExist(wk)),
        progress: 0.0
    })
end sub

sub addLocalItemsRow(root as Object, lib as Object, items as Dynamic)
    if items = invalid or type(items) <> "roArray" or items.Count() = 0 then return
    row = root.createChild("ContentNode")
    rowName = "Library"
    if lib <> invalid and lib.name <> invalid then rowName = lib.name.ToStr()
    rowTitleStr = rowName
    if lib <> invalid and lib.rowTitle <> invalid and lib.rowTitle.ToStr() <> "" then rowTitleStr = lib.rowTitle.ToStr()
    row.title = TriboonFormatText(rowTitleStr)
    for each it in items
        appendLocalItemToParent(row, lib, it, rowName)
    end for
end sub

function todayIsoDate() as String
    return isoDateWithDayOffset(0)
end function

function isoDateWithDayOffset(offsetDays as Integer) as String
    dt = CreateObject("roDateTime")
    sec = dt.AsSeconds() + (offsetDays * 86400)
    dt.FromSeconds(sec)
    dt.ToLocalTime()
    y = dt.GetYear().ToStr()
    mo = dt.GetMonth().ToStr()
    if Len(mo) < 2 then mo = "0" + mo
    da = dt.GetDayOfMonth().ToStr()
    if Len(da) < 2 then da = "0" + da
    return y + "-" + mo + "-" + da
end function

sub loadDiscoverTab()
    m.browseStatus.text = "Loading Discover..."
    seqStr = m.discoverTabSeq.ToStr()
    today = isoDateWithDayOffset(0)
    newFrom = isoDateWithDayOffset(-150)
    soonFrom = isoDateWithDayOffset(1)
    soonTo = isoDateWithDayOffset(365)
    langQ = catalogLanguageQuery()
    apiRequest("disc_tab_" + seqStr + "_newm", "GET", "/api/tmdb/discover/movie?sort_by=primary_release_date.desc&vote_count.gte=8&include_adult=false&primary_release_date.gte=" + newFrom + "&primary_release_date.lte=" + today + langQ, invalid, true, 12)
    apiRequest("disc_tab_" + seqStr + "_newt", "GET", "/api/tmdb/discover/tv?sort_by=first_air_date.desc&vote_count.gte=5&include_adult=false&first_air_date.gte=" + newFrom + "&first_air_date.lte=" + today + langQ, invalid, true, 12)
    apiRequest("disc_tab_" + seqStr + "_trend", "GET", "/api/tmdb/trending/all/week", invalid, true, 12)
    apiRequest("disc_tab_" + seqStr + "_topm", "GET", "/api/tmdb/discover/movie?sort_by=vote_average.desc&vote_count.gte=600" + langQ, invalid, true, 12)
    apiRequest("disc_tab_" + seqStr + "_topt", "GET", "/api/tmdb/discover/tv?sort_by=vote_average.desc&vote_count.gte=250" + langQ, invalid, true, 12)
    apiRequest("disc_tab_" + seqStr + "_soonm", "GET", "/api/tmdb/discover/movie?sort_by=popularity.desc&primary_release_date.gte=" + soonFrom + "&primary_release_date.lte=" + soonTo + langQ, invalid, true, 12)
end sub

sub handleDiscoverTabResponse(tag as String, res as Object)
    if m.activeTab <> "discover" then return
    prefix = "disc_tab_" + m.discoverTabSeq.ToStr() + "_"
    if Left(tag, Len(prefix)) <> prefix then return
    slotKey = Mid(tag, Len(prefix) + 1)
    if res.ok and res.data <> invalid
        m.discoverTabCache[slotKey] = res.data
    end if
    rebuildDiscoverRows()
end sub

sub rebuildDiscoverRows()
    root = CreateObject("roSGNode", "ContentNode")
    seen = {}
    if m.discoverTabCache.DoesExist("newm")
        addRecommendationRow(root, "New Movies", m.discoverTabCache["newm"], "movie", seen)
    end if
    if m.discoverTabCache.DoesExist("newt")
        addRecommendationRow(root, "New TV Shows", m.discoverTabCache["newt"], "tv", seen)
    end if
    if m.discoverTabCache.DoesExist("trend")
        addRecommendationRow(root, "Trending This Week", m.discoverTabCache["trend"], "", seen)
    end if
    if m.discoverTabCache.DoesExist("topm")
        addRecommendationRow(root, "Top Rated Movies", m.discoverTabCache["topm"], "movie", seen)
    end if
    if m.discoverTabCache.DoesExist("topt")
        addRecommendationRow(root, "Top Rated Series", m.discoverTabCache["topt"], "tv", seen)
    end if
    if m.discoverTabCache.DoesExist("soonm")
        addRecommendationRow(root, "Coming Soon", m.discoverTabCache["soonm"], "movie", seen)
    end if
    if m.discoverTabCache.DoesExist("popularm")
        addRecommendationRow(root, "Popular Movies", m.discoverTabCache["popularm"], "movie", seen)
    end if
    if m.discoverTabCache.DoesExist("populart")
        addRecommendationRow(root, "Popular TV Shows", m.discoverTabCache["populart"], "tv", seen)
    end if
    prefix = "disc_tab_" + m.discoverTabSeq.ToStr() + "_"
    if m.catalogLanguage <> "all" and root.getChildCount() = 0 and not m.discoverTabCache.DoesExist("triedPopular") and not pendingRecommendations(prefix)
        m.discoverTabCache.triedPopular = true
        requestPopularByLanguage(prefix + "popularm", prefix + "populart")
    end if
    setRecommendationContent(root, prefix)
end sub

sub loadCalendarTab()
    m.browseStatus.text = "Loading Calendar..."
    seqStr = m.calendarTabSeq.ToStr()
    today = isoDateWithDayOffset(0)
    soonEnd = isoDateWithDayOffset(90)
    apiRequest("cal_tab_" + seqStr + "_watch", "GET", "/api/watch?profile=" + m.profileId.EncodeUriComponent(), invalid, true, 12)
    apiRequest("cal_tab_" + seqStr + "_watchlist", "GET", "/api/watchlist", invalid, true, 12)
    apiRequest("cal_tab_" + seqStr + "_soonm", "GET", "/api/tmdb/discover/movie?sort_by=popularity.desc&primary_release_date.gte=" + today + "&primary_release_date.lte=" + soonEnd, invalid, true, 12)
    apiRequest("cal_tab_" + seqStr + "_soont", "GET", "/api/tmdb/discover/tv?sort_by=popularity.desc&first_air_date.gte=" + today + "&first_air_date.lte=" + soonEnd, invalid, true, 12)
end sub

sub queueCalendarShowChecks(rows as Dynamic)
    if type(rows) <> "roArray" then return
    for each r in rows
        if m.calendarShowQueried.Count() >= 12 then exit for
        if r = invalid or r.key = invalid then continue for
        wk = r.key.ToStr()
        tmdbIdNum = 0
        isTv = false
        if Left(LCase(wk), 8) = "tmdb:tv:"
            kp = wk.Split(":")
            if kp.Count() >= 3
                tmdbIdNum = Int(Val(kp[2]))
                isTv = true
            end if
        else if r.meta <> invalid and r.meta.tmdbId <> invalid and r.meta.type <> invalid and LCase(r.meta.type.ToStr()) = "tv"
            tmdbIdNum = Int(Val(r.meta.tmdbId.ToStr()))
            isTv = true
        end if
        if isTv and tmdbIdNum > 0
            sid = tmdbIdNum.ToStr()
            if not m.calendarShowQueried.DoesExist(sid)
                m.calendarShowQueried[sid] = true
                m.calendarTvQueue.Push(sid)
            end if
        end if
    end for
    pumpCalendarTvQueue()
end sub

sub pumpCalendarTvQueue()
    if m.activeTab <> "calendar" then return
    if m.calendarTvQueue = invalid then return
    seqStr = m.calendarTabSeq.ToStr()
    while m.calendarTvActive < 3 and m.calendarTvQueue.Count() > 0
        sid = m.calendarTvQueue.Shift()
        if sid <> invalid and sid <> ""
            m.calendarTvActive = m.calendarTvActive + 1
            apiRequest("cal_tv_" + seqStr + "_" + sid, "GET", "/api/tmdb/tv/" + sid, invalid, true, 10)
        end if
    end while
end sub

sub handleCalendarTabResponse(tag as String, res as Object)
    if m.activeTab <> "calendar" then return
    seqStr = m.calendarTabSeq.ToStr()
    tabPrefix = "cal_tab_" + seqStr + "_"
    tvPrefix = "cal_tv_" + seqStr + "_"
    if Left(tag, Len(tabPrefix)) = tabPrefix
        slotKey = Mid(tag, Len(tabPrefix) + 1)
        if res.ok and res.data <> invalid
            m.calendarTabCache[slotKey] = res.data
            if slotKey = "watch" or slotKey = "watchlist"
                queueCalendarShowChecks(res.data)
            end if
        end if
        rebuildCalendarRows()
    else if Left(tag, Len(tvPrefix)) = tvPrefix
        if m.calendarTvActive > 0 then m.calendarTvActive = m.calendarTvActive - 1
        if res.ok and res.data <> invalid and res.data.next_episode_to_air <> invalid
            ne = res.data.next_episode_to_air
            if ne.air_date <> invalid and ne.air_date.ToStr() <> ""
                ad = ne.air_date.ToStr()
                today = isoDateWithDayOffset(0)
                maxDay = isoDateWithDayOffset(30)
                if ad >= today and ad <= maxDay
                    m.calendarUpcoming.Push({ show: res.data, ep: ne, airDate: ad })
                    rebuildCalendarRows()
                end if
            end if
        end if
        pumpCalendarTvQueue()
        if m.calendarUpcoming.Count() = 0 then rebuildCalendarRows()
    end if
end sub

sub rebuildCalendarRows()
    root = CreateObject("roSGNode", "ContentNode")
    if m.calendarUpcoming.Count() > 0
        ' Insertion sort chronologically by airDate
        ordered = []
        for each u in m.calendarUpcoming
            ordered.Push(u)
        end for
        for i = 1 to ordered.Count() - 1
            cur = ordered[i]
            j = i - 1
            while j >= 0 and ordered[j].airDate > cur.airDate
                ordered[j + 1] = ordered[j]
                j = j - 1
            end while
            ordered[j + 1] = cur
        end for
        row = CreateObject("roSGNode", "ContentNode")
        row.title = "My Upcoming Episodes (Next 30 Days)"
        for each u in ordered
            sh = u.show
            ne = u.ep
            rawTitle = "Show"
            if sh.name <> invalid and sh.name.ToStr() <> "" then rawTitle = sh.name.ToStr()
            sNum = 0
            epNum = 0
            if ne.season_number <> invalid then sNum = Int(Val(ne.season_number.ToStr()))
            if ne.episode_number <> invalid then epNum = Int(Val(ne.episode_number.ToStr()))
            epTag = "S" + sNum.ToStr() + "E" + epNum.ToStr()
            epName = ""
            if ne.name <> invalid and ne.name.ToStr() <> "" then epName = " • " + ne.name.ToStr()
            ovText = "Airs " + u.airDate + "  •  " + epTag + epName
            if sh.overview <> invalid and sh.overview.ToStr() <> "" then ovText = ovText + " — " + sh.overview.ToStr()
            item = row.createChild("ContentNode")
            item.title = TriboonFormatText(rawTitle + " (" + epTag + ")")
            pPath = ""
            if sh.poster_path <> invalid then pPath = sh.poster_path.ToStr()
            if pPath <> "" then item.HDPosterUrl = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(pPath, "w342"))
            bgUrl = ""
            if sh.backdrop_path <> invalid and sh.backdrop_path.ToStr() <> ""
                bgUrl = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(sh.backdrop_path.ToStr(), backdropImgSize()))
            end if
            item.addFields({
                itemKind: "tmdb",
                rawTitle: rawTitle,
                tmdbId: Int(Val(sh.id.ToStr())),
                mediaType: "tv",
                year: Int(Val(Left(u.airDate, 4))),
                overview: ovText,
                posterPath: pPath,
                backdropUrl: bgUrl,
                voteAverage: 0.0,
                isWatched: false,
                progress: 0.0
            })
        end for
        if row.getChildCount() > 0 then root.appendChild(row)
    end if
    if m.calendarTabCache.DoesExist("soonm")
        addTmdbRow(root, "Coming Soon Movies", m.calendarTabCache["soonm"], "movie")
    end if
    if m.calendarTabCache.DoesExist("soont")
        addTmdbRow(root, "Upcoming TV Premieres", m.calendarTabCache["soont"], "tv")
    end if
    if root.getChildCount() > 0
        m.browseStatus.text = ""
    else if not pendingRecommendations("cal_tab_") and not pendingRecommendations("cal_tv_")
        m.browseStatus.text = "Nothing upcoming right now."
        if m.hideComingSoon = "1" then m.browseStatus.text = "Nothing upcoming from your shows. Coming Soon Titles are hidden in Account."
    end if
    setBrowseContent(root)
end sub

function isCatalogTabKey(tabKey as String) as Boolean
    return (tabKey = "movies" or tabKey = "tv" or tabKey = "kids" or Left(tabKey, 4) = "lib:")
end function

function isGridTabKey(tabKey as String) as Boolean
    return (isCatalogTabKey(tabKey) or tabKey = "watchlist")
end function

function getLibraryMetaByTab(tabKey as String) as Dynamic
    if Left(tabKey, 4) <> "lib:" or m.librariesMeta = invalid then return invalid
    lid = Mid(tabKey, 5)
    for each lib in m.librariesMeta
        if lib <> invalid and lib.id <> invalid and lib.id.ToStr() = lid
            return lib
        end if
    end for
    return invalid
end function

function isLocalLibraryMeta(lib as Dynamic) as Boolean
    if lib = invalid then return false
    return (lib.path <> invalid and lib.path.ToStr().Trim() <> "")
end function

sub ensureTabFilter(tabKey as String)
    if m.catalogFilters.DoesExist(tabKey) then return
    lib = getLibraryMetaByTab(tabKey)
    if isLocalLibraryMeta(lib)
        m.catalogFilters[tabKey] = { genreId: "", genreName: "All", sortKey: "added.desc", sortLabel: "Recent", watchFilter: "all", watchLabel: "All", isLocal: true }
    else
        m.catalogFilters[tabKey] = { genreId: "", genreName: "All", sortKey: "default", sortLabel: "Default", watchFilter: "all", watchLabel: "All", isLocal: false }
    end if
end sub

function genreNameForId(gid as String) as String
    if gid = "" then return "All"
    for each g in m.tmdbGenres.movie
        if g.id = gid then return g.name
    end for
    for each g in m.tmdbGenres.tv
        if g.id = gid then return g.name
    end for
    fallback = {
        "28": "Action", "12": "Adventure", "16": "Animation", "35": "Comedy",
        "80": "Crime", "99": "Documentary", "18": "Drama", "10751": "Family",
        "14": "Fantasy", "36": "History", "27": "Horror", "10402": "Music",
        "9648": "Mystery", "10749": "Romance", "878": "Sci-Fi", "53": "Thriller",
        "10752": "War", "37": "Western", "10759": "Action & Adventure",
        "10762": "Kids", "10763": "News", "10764": "Reality", "10765": "Sci-Fi & Fantasy",
        "10766": "Soap", "10767": "Talk", "10768": "War & Politics"
    }
    if fallback.DoesExist(gid) then return fallback[gid]
    return "Genre " + gid
end function

sub updateBrowseFilterBarVisuals(barHasFocus as Boolean)
    if m.browseFilterBar = invalid then return
    if not isGridTabKey(m.activeTab) then return
    if m.activeTab = "watchlist"
        m.filterLbls[0].text = "Type: " + m.watchlistType
        m.filterLbls[1].text = "Sort: " + m.watchlistSort
        m.filterLbls[2].text = "Reset"
        act = [(m.watchlistType <> "All"), (m.watchlistSort <> "Newest"), false]
    else
        ensureTabFilter(m.activeTab)
        f = m.catalogFilters[m.activeTab]
        if f = invalid then return
        if m.filterLbls[0] <> invalid then m.filterLbls[0].text = "Genre: " + f.genreName
        if m.filterLbls[1] <> invalid then m.filterLbls[1].text = "Sort: " + f.sortLabel
        if m.filterLbls[2] <> invalid then m.filterLbls[2].text = "Status: " + f.watchLabel
        isDefaultSort = (f.sortKey = "default" or f.sortKey = "added.desc")
        act = [(f.genreId <> ""), (not isDefaultSort), (f.watchFilter <> "all")]
    end if
    for i = 0 to 2
        foc = barHasFocus and (i = m.filterBtnIdx)
        if m.filterBgs[i] <> invalid
            if foc
                m.filterBgs[i].color = "0xEDEFF3FF"
            else if act[i]
                m.filterBgs[i].color = "0x2C2D33F2"
            else
                m.filterBgs[i].color = "0x18191FE6"
            end if
        end if
        if m.filterLbls[i] <> invalid
            if foc then m.filterLbls[i].color = "0x14161AFF" else m.filterLbls[i].color = "0xEDEFF3FF"
        end if
        if m.filterAccents[i] <> invalid
            m.filterAccents[i].visible = act[i]
        end if
    end for
end sub

sub resetLibraryPages()
    m.libViewReqSeq = m.libViewReqSeq + 1
    m.libViewItems = []
    m.libViewRenderedCount = 0
    m.libViewTotal = 0
    m.libViewNextOffset = 0
    m.libViewEmptyPages = 0
    m.libViewHasMore = false
    m.libViewLoading = false
    m.libViewGenres = []
end sub

sub loadLibraryTabRows(tabKey as String, appendOffset = 0 as Integer)
    lib = getLibraryMetaByTab(tabKey)
    if lib = invalid
        m.browseStatus.text = "Library not found."
        return
    end if
    ensureTabFilter(tabKey)
    f = m.catalogFilters[tabKey]

    if isLocalLibraryMeta(lib)
        if appendOffset <= 0
            resetLibraryPages()
            m.browseHasRows = false
            if m.browseGrid <> invalid then m.browseGrid.content = CreateObject("roSGNode", "ContentNode")
            m.browseStatus.text = "Loading " + TriboonFormatText(lib.name.ToStr()) + "..."
        end if
        m.libViewLoading = true
        sortKey = f.sortKey
        if sortKey = "" or sortKey = "default" then sortKey = "added.desc"
        qUrl = "/api/libraries/" + lib.id.ToStr() + "/items?offset=" + appendOffset.ToStr() + "&limit=120&sort=" + sortKey.EncodeUriComponent()
        if f.genreId <> "" then qUrl = qUrl + "&genre=" + f.genreId.EncodeUriComponent()
        apiRequest("lib_view_" + m.libViewReqSeq.ToStr() + "_" + appendOffset.ToStr(), "GET", qUrl, invalid, true, 15)
        return
    end if

    ' Smart TMDB library: browser-style vertical grid, 2 pages initially, infinite-scroll up to 25 pages
    m.homeRowsCache = {}
    m.discoverCache = {}
    m.discoverRenderedPages = {}
    m.discoverSeenIds = {}
    m.browseHasRows = false
    if m.browseGrid <> invalid then m.browseGrid.content = CreateObject("roSGNode", "ContentNode")
    m.discoverReqSeq = m.discoverReqSeq + 1
    mType = "movie"
    if lib.mediaType <> invalid and LCase(lib.mediaType.ToStr()) = "tv" then mType = "tv"
    if lib.kind <> invalid and LCase(lib.kind.ToStr()) = "tv" then mType = "tv"
    sortParam = f.sortKey
    if sortParam = "default" or sortParam = ""
        sortParam = "popularity.desc"
        if lib.sort <> invalid and lib.sort.ToStr() <> "" then sortParam = lib.sort.ToStr()
    end if
    if mType = "tv" and Left(sortParam, 20) = "primary_release_date" then sortParam = "first_air_date.desc"
    gId = f.genreId
    if gId = "" and lib.genreId <> invalid and lib.genreId.ToStr() <> "" then gId = lib.genreId.ToStr()
    baseQ = "/api/tmdb/discover/" + mType + "?sort_by=" + sortParam.EncodeUriComponent() + "&vote_count.gte=20"
    if Instr(1, sortParam, "date") > 0
        if mType = "tv" then baseQ = baseQ + "&first_air_date.lte=" + todayIsoDate() else baseQ = baseQ + "&primary_release_date.lte=" + todayIsoDate()
    end if
    if gId <> "" then baseQ = baseQ + "&with_genres=" + gId.EncodeUriComponent()
    m.discoverBaseQuery = baseQ
    m.discoverMediaType = mType
    m.discoverStartPage = 1
    m.discoverNextPage = 1
    m.discoverInflight = 0
    m.discoverDone = false
    m.browseStatus.text = "Loading " + TriboonFormatText(lib.name.ToStr()) + "..."
    fetchMoreDiscoverPages(2)
end sub

sub handleLibraryViewPage(tag as String, res as Object)
    if Left(m.activeTab, 4) <> "lib:" then return
    expectedPrefix = "lib_view_" + m.libViewReqSeq.ToStr() + "_"
    if tag <> expectedPrefix + m.libViewNextOffset.ToStr() or not m.libViewLoading then return
    m.libViewLoading = false
    if not res.ok or res.data = invalid or type(res.data.items) <> "roArray"
        m.browseStatus.text = "Could not load library items. Press DOWN to retry."
        m.libViewHasMore = true
        return
    end if

    ' Profiles can hide most or all items in a raw page. Count() is not the next offset.
    pageStart = m.libViewNextOffset
    pageWidth = 120
    if res.data.offset <> invalid then pageStart = Int(Val(res.data.offset.ToStr()))
    if res.data.limit <> invalid then pageWidth = Int(Val(res.data.limit.ToStr()))
    if pageStart <> m.libViewNextOffset or pageWidth <= 0 or pageWidth > 120
        m.browseStatus.text = "Could not load library items. Press DOWN to retry."
        m.libViewHasMore = true
        return
    end if
    m.libViewNextOffset = pageStart + pageWidth
    if res.data.genres <> invalid and type(res.data.genres) = "roArray"
        m.libViewGenres = res.data.genres
    end if
    if res.data.total <> invalid then m.libViewTotal = Int(Val(res.data.total.ToStr()))
    m.libViewHasMore = (res.data.hasMore = true)

    wasAppend = (m.libViewItems.Count() > 0)
    for each it in res.data.items
        if it <> invalid then m.libViewItems.Push(it)
    end for
    previousCount = m.libViewRenderedCount
    renderLibraryViewRows(wasAppend)
    if m.libViewHasMore and m.libViewRenderedCount = previousCount
        m.libViewEmptyPages = m.libViewEmptyPages + 1
        if m.libViewEmptyPages < 4
            m.browseStatus.text = "Loading more titles..."
            if not m.libViewLoading then loadLibraryTabRows(m.activeTab, m.libViewNextOffset)
        else
            m.browseStatus.text = "Press DOWN to check more titles."
        end if
    else
        m.libViewEmptyPages = 0
    end if
end sub

sub renderLibraryViewRows(appendOnly = false as Boolean)
    lib = getLibraryMetaByTab(m.activeTab)
    if lib = invalid or m.browseGrid = invalid then return
    ensureTabFilter(m.activeTab)
    f = m.catalogFilters[m.activeTab]
    wf = "all"
    if f <> invalid and f.watchFilter <> invalid then wf = f.watchFilter

    filtered = []
    for each it in m.libViewItems
        if it = invalid then continue for
        wk = ""
        if it.watchKey <> invalid and it.watchKey.ToStr() <> "" then wk = it.watchKey.ToStr()
        isW = (wk <> "" and m.watchedMap.DoesExist(wk))
        if not isW and it.tmdbId <> invalid
            tidN = Int(Val(it.tmdbId.ToStr()))
            if tidN > 0
                lk = "movie"
                if it.kind <> invalid and (LCase(it.kind.ToStr()) = "show" or LCase(it.kind.ToStr()) = "tv") then lk = "tv"
                isW = isTmdbWatched(lk, tidN)
            end if
        end if
        if wf = "unwatched" and isW then continue for
        if wf = "watched" and not isW then continue for
        filtered.Push(it)
    end for

    libDisp = lib.name.ToStr().Trim()
    totalDisp = filtered.Count()
    if wf = "all" and m.libViewTotal > totalDisp then totalDisp = m.libViewTotal

    if filtered.Count() = 0
        m.browseHasRows = false
        m.libViewRenderedCount = 0
        m.browseGrid.content = CreateObject("roSGNode", "ContentNode")
        if wf <> "all" or f.genreId <> ""
            m.browseStatus.text = "No matching titles in " + TriboonFormatText(libDisp) + ". Press UP to change Genre, Sort, or Status."
        else
            m.browseStatus.text = TriboonFormatText(libDisp) + " has no scanned items yet."
        end if
        return
    end if

    if appendOnly and m.browseHasRows and m.browseGrid.content <> invalid and m.libViewRenderedCount > 0 and m.libViewRenderedCount <= filtered.Count()
        gridRoot = m.browseGrid.content
        for i = m.libViewRenderedCount to filtered.Count() - 1
            appendLocalItemToParent(gridRoot, lib, filtered[i], libDisp)
        end for
        m.libViewRenderedCount = filtered.Count()
        m.browseStatus.text = totalDisp.ToStr() + " titles   •   UP for Genre / Sort / Status   •   * Mark Watched"
        return
    end if

    gridRoot = CreateObject("roSGNode", "ContentNode")
    for each it in filtered
        appendLocalItemToParent(gridRoot, lib, it, libDisp)
    end for
    m.libViewRenderedCount = filtered.Count()
    m.browseGrid.content = gridRoot
    m.browseHasRows = true
    m.browseGrid.jumpToItem = 0
    m.browseStatus.text = totalDisp.ToStr() + " titles   •   UP for Genre / Sort / Status   •   * Mark Watched"
    syncBrowseHeroToFocused()
    if canFocusBrowseAfterLoad() and (m.browseFilterBar = invalid or not m.browseFilterBar.isInFocusChain())
        focusActiveBrowseContent()
    end if
end sub

sub addWatchedCatalogGridItems(gridRoot as Object, mType as String, seenMap as Object)
    if gridRoot = invalid or m.watchedItems = invalid or m.watchedItems.Count() = 0 then return
    for each w in m.watchedItems
        if w = invalid or w.watched <> true or w.meta = invalid then continue for
        meta = w.meta
        mt = ""
        if meta.type <> invalid then mt = LCase(meta.type.ToStr())
        if mt <> mType then continue for
        tid = 0
        if meta.tmdbId <> invalid then tid = Int(Val(meta.tmdbId.ToStr()))
        if tid <= 0 then continue for
        dk = mType + ":" + tid.ToStr()
        if seenMap.DoesExist(dk) then continue for
        seenMap[dk] = true

        titleStr = "Untitled"
        if meta.title <> invalid and meta.title.ToStr() <> "" then titleStr = meta.title.ToStr()
        posterStr = ""
        if meta.poster <> invalid and meta.poster.ToStr() <> ""
            posterStr = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(meta.poster.ToStr(), "w342"))
        end if
        bgStr = ""
        if meta.backdrop <> invalid and meta.backdrop.ToStr() <> ""
            bgStr = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(meta.backdrop.ToStr(), backdropImgSize()))
        end if
        yrVal = 0
        if meta.year <> invalid then yrVal = Int(Val(meta.year.ToStr()))
        ovStr = ""
        if meta.overview <> invalid then ovStr = meta.overview.ToStr()
        item = gridRoot.createChild("ContentNode")
        item.title = TriboonFormatText(titleStr)
        item.HDPosterUrl = posterStr
        item.addFields({
            itemKind: "tmdb",
            rawTitle: titleStr,
            tmdbId: tid,
            mediaType: mType,
            year: yrVal,
            overview: ovStr,
            backdropUrl: bgStr,
            posterPath: meta.poster,
            voteAverage: 0.0,
            isWatched: true,
            progress: 0.0
        })
    end for
end sub

sub fetchMoreDiscoverPages(count = 2 as Integer)
    if m.discoverBaseQuery = "" or m.discoverDone or m.discoverInflight > 0 then return
    ' A single TMDB page covers a 720p grid or the one-strip layout.
    if m.browsePageSize <= 20 then count = 1
    if m.discoverNextPage > m.discoverMaxPages
        m.discoverDone = true
        return
    end if
    seqStr = m.discoverReqSeq.ToStr()
    sent = 0
    while sent < count and m.discoverNextPage <= m.discoverMaxPages
        p = m.discoverNextPage
        m.discoverNextPage = p + 1
        m.discoverInflight = m.discoverInflight + 1
        apiRequest("discover_" + seqStr + "_" + p.ToStr(), "GET", m.discoverBaseQuery + "&page=" + p.ToStr(), invalid, true, 12)
        sent = sent + 1
    end while
end sub

sub appendReadyDiscoverGridItems(gridRoot as Object, tabKey as String)
    if gridRoot = invalid then return
    ensureTabFilter(tabKey)
    f = m.catalogFilters[tabKey]
    wf = "all"
    if f <> invalid and f.watchFilter <> invalid then wf = f.watchFilter
    mType = m.discoverMediaType
    p = m.discoverStartPage
    while p < m.discoverNextPage
        ps = p.ToStr()
        if not m.discoverRenderedPages.DoesExist(ps)
            ' Keep out-of-order replies only until the preceding page arrives.
            if not m.discoverCache.DoesExist(ps) then exit while
            pageObj = m.discoverCache[ps]
            if pageObj <> invalid and pageObj.results <> invalid and type(pageObj.results) = "roArray"
                for each it in pageObj.results
                    appendTmdbItemToParent(gridRoot, it, mType, wf, m.discoverSeenIds)
                end for
            end if
            m.discoverRenderedPages[ps] = true
            m.discoverCache.Delete(ps)
        end if
        p = p + 1
    end while
end sub

function emptyMovieOrShowCatalog() as Boolean
    if m.activeTab <> "movies" and m.activeTab <> "tv" then return false
    return not m.browseHasRows and m.discoverBaseQuery <> "" and m.discoverDone and m.discoverInflight = 0
end function

sub loadCatalogTabRows(tabKey as String)
    ensureTabFilter(tabKey)
    f = m.catalogFilters[tabKey]
    if f = invalid then return
    m.homeRowsCache = {}
    m.discoverCache = {}
    m.discoverRenderedPages = {}
    m.discoverSeenIds = {}
    m.discoverInflight = 0
    m.discoverDone = false
    m.browseHasRows = false
    if m.browseGrid <> invalid then m.browseGrid.content = CreateObject("roSGNode", "ContentNode")
    ' In-place filter changes bypass loadTab. Discard the previous selection
    ' and its queued backdrop before waiting for the new query.
    if tabKey = "movies" or tabKey = "tv" then clearBrowseHero(m.browseSectionLabel.text)
    updateBrowseFilterBarVisuals(false)

    m.discoverReqSeq = m.discoverReqSeq + 1
    mType = "movie"
    if tabKey = "tv" then mType = "tv"
    m.discoverMediaType = mType

    sortParam = f.sortKey
    if sortParam = "default" or sortParam = "" then sortParam = "popularity.desc"
    if mType = "tv" and Left(sortParam, 20) = "primary_release_date"
        sortParam = "first_air_date.desc"
    end if

    minVotes = "15"
    if mType = "tv" then minVotes = "10"
    if sortParam = "vote_average.desc"
        minVotes = "200"
    else if Instr(1, sortParam, "date") > 0
        if mType = "tv" then minVotes = "3" else minVotes = "5"
    end if
    baseQ = "/api/tmdb/discover/" + mType + "?sort_by=" + sortParam + "&vote_count.gte=" + minVotes + "&include_adult=false"
    if Instr(1, sortParam, "date") > 0
        if mType = "tv"
            baseQ = baseQ + "&first_air_date.lte=" + todayIsoDate()
        else
            baseQ = baseQ + "&primary_release_date.lte=" + todayIsoDate()
        end if
    end if
    if f.genreId <> "" then baseQ = baseQ + "&with_genres=" + f.genreId
    if tabKey = "kids"
        baseQ = baseQ + "&certification_country=US&certification.lte=PG"
        if f.genreId = "" then baseQ = baseQ + "&with_genres=10751%7C16"
    end if

    m.discoverBaseQuery = baseQ
    m.discoverStartPage = 1
    m.discoverNextPage = 1
    if tabKey = "tv"
        m.browseStatus.text = "Loading TV Shows..."
    else if tabKey = "kids"
        m.browseStatus.text = "Loading Kids & Family..."
    else
        m.browseStatus.text = "Loading Movies..."
    end if
    ' Request at most two pages up front, then load more as focus approaches the end.
    fetchMoreDiscoverPages(2)
end sub

sub handleTmdbGenres(tag as String, res as Object)
    if not res.ok or res.data = invalid or res.data.genres = invalid then return
    list = []
    for each g in res.data.genres
        if g <> invalid and g.id <> invalid and g.name <> invalid and g.name.ToStr().Trim() <> ""
            list.Push({ id: Int(Val(g.id.ToStr())).ToStr(), name: g.name.ToStr().Trim() })
        end if
    end for
    if tag = "genres_movie"
        m.tmdbGenres.movie = list
    else if tag = "genres_tv"
        m.tmdbGenres.tv = list
    end if
end sub

sub handleDiscoverCatalogRow(tag as String, res as Object)
    if not isCatalogTabKey(m.activeTab) or m.browseGrid = invalid then return
    expectedPrefix = "discover_" + m.discoverReqSeq.ToStr() + "_"
    if Left(tag, Len(expectedPrefix)) <> expectedPrefix then return
    if m.discoverInflight > 0 then m.discoverInflight = m.discoverInflight - 1
    pageStr = Mid(tag, Len(expectedPrefix) + 1)
    pageNum = Int(Val(pageStr))
    if res.ok and res.data <> invalid
        m.discoverCache[pageStr] = res.data
        if res.data.total_pages <> invalid
            tp = Int(Val(res.data.total_pages.ToStr()))
            if tp > 0 and pageNum >= tp then m.discoverDone = true
        end if
        if res.data.results = invalid or res.data.results.Count() = 0
            m.discoverDone = true
        end if
    else if m.activeTab = "movies" or m.activeTab = "tv"
        ' Later pages cannot be appended past a missing page. Avoid fetching
        ' the rest of the catalog just because the first request failed.
        m.discoverDone = true
    end if

    ensureTabFilter(m.activeTab)
    f = m.catalogFilters[m.activeTab]
    wf = "all"
    if f <> invalid and f.watchFilter <> invalid then wf = f.watchFilter

    if m.browseGrid.content = invalid
        m.browseGrid.content = CreateObject("roSGNode", "ContentNode")
    end if
    gridRoot = m.browseGrid.content
    if not m.browseHasRows and wf = "watched"
        addWatchedCatalogGridItems(gridRoot, m.discoverMediaType, m.discoverSeenIds)
    end if

    appendReadyDiscoverGridItems(gridRoot, m.activeTab)
    totalCount = gridRoot.getChildCount()
    if totalCount > 0
        m.browseStatus.text = totalCount.ToStr() + " titles   •   UP for Genre / Sort / Status   •   * Mark Watched"
        if not m.browseHasRows
            m.browseHasRows = true
            m.browseGrid.jumpToItem = 0
            syncBrowseHeroToFocused()
            if canFocusBrowseAfterLoad() and (m.browseFilterBar = invalid or not m.browseFilterBar.isInFocusChain())
                focusActiveBrowseContent()
            end if
        end if
    else if m.discoverRenderedPages.DoesExist("1") and m.discoverInflight = 0 and m.discoverDone and not emptyMovieOrShowCatalog()
        m.browseStatus.text = "No matching titles for this filter. Press UP to change Genre, Sort, or Status."
    end if

    ' Fill the viewport when a watch-status filter thins out early pages.
    if totalCount < m.browsePageSize and not m.discoverDone and m.discoverInflight = 0
        fetchMoreDiscoverPages(2)
    end if
    ' The page limit can also finish a query without another callback.
    if emptyMovieOrShowCatalog()
        m.browseStatus.text = "No matches. Change Genre, Sort or Status."
        if not m.discoverRenderedPages.DoesExist("1") then m.browseStatus.text = "Could not load titles. Change a filter to retry."
        if canFocusBrowseAfterLoad() then focusActiveBrowseContent()
    end if
end sub

sub openCatalogFilterPicker(kind as String)
    if not isCatalogTabKey(m.activeTab) then return
    lib = getLibraryMetaByTab(m.activeTab)
    isLocLib = isLocalLibraryMeta(lib)
    dispCat = "Movies"
    if m.activeTab = "tv" then dispCat = "TV Shows"
    if m.activeTab = "kids" then dispCat = "Kids & Family"
    if lib <> invalid and lib.name <> invalid then dispCat = TriboonFormatText(lib.name.ToStr())

    btns = []
    acts = []
    if kind = "genre"
        btns.Push("All Genres")
        acts.Push({ act: "set_genre", id: "", name: "All" })
        if isLocLib and m.libViewGenres <> invalid and m.libViewGenres.Count() > 0
            for each gidRaw in m.libViewGenres
                if gidRaw = invalid then continue for
                gidStr = Int(Val(gidRaw.ToStr())).ToStr()
                if gidStr = "0" then continue for
                gName = genreNameForId(gidStr)
                btns.Push(gName)
                acts.Push({ act: "set_genre", id: gidStr, name: gName })
            end for
        else if m.activeTab = "kids"
            kidsGenres = [
                { id: "16", name: "Animation" },
                { id: "10751", name: "Family" },
                { id: "12", name: "Adventure" },
                { id: "35", name: "Comedy" },
                { id: "14", name: "Fantasy" },
                { id: "878", name: "Science Fiction" },
                { id: "10402", name: "Music" }
            ]
            for each g in kidsGenres
                btns.Push(g.name)
                acts.Push({ act: "set_genre", id: g.id, name: g.name })
            end for
        else
            useTvGenres = (m.activeTab = "tv")
            if lib <> invalid
                if (lib.mediaType <> invalid and LCase(lib.mediaType.ToStr()) = "tv") or (lib.kind <> invalid and LCase(lib.kind.ToStr()) = "tv") then useTvGenres = true
            end if
            gList = m.tmdbGenres.movie
            if useTvGenres then gList = m.tmdbGenres.tv
            if gList = invalid or gList.Count() = 0
                if useTvGenres
                    gList = [
                        { id: "10759", name: "Action & Adventure" }, { id: "16", name: "Animation" },
                        { id: "35", name: "Comedy" }, { id: "80", name: "Crime" },
                        { id: "99", name: "Documentary" }, { id: "18", name: "Drama" },
                        { id: "10751", name: "Family" }, { id: "9648", name: "Mystery" },
                        { id: "10765", name: "Sci-Fi & Fantasy" }
                    ]
                else
                    gList = [
                        { id: "28", name: "Action" }, { id: "12", name: "Adventure" },
                        { id: "16", name: "Animation" }, { id: "35", name: "Comedy" },
                        { id: "80", name: "Crime" }, { id: "99", name: "Documentary" },
                        { id: "18", name: "Drama" }, { id: "10751", name: "Family" },
                        { id: "14", name: "Fantasy" }, { id: "27", name: "Horror" },
                        { id: "9648", name: "Mystery" }, { id: "10749", name: "Romance" },
                        { id: "878", name: "Science Fiction" }, { id: "53", name: "Thriller" }
                    ]
                end if
            end if
            for each g in gList
                btns.Push(g.name)
                acts.Push({ act: "set_genre", id: g.id, name: g.name })
            end for
        end if
        showActionMenu("Filter " + dispCat + " by Genre", "Choose a genre", btns, acts)
    else if kind = "status"
        btns = ["All Titles", "Unwatched Only", "Watched Only"]
        acts = [
            { act: "set_status", key: "all", label: "All" },
            { act: "set_status", key: "unwatched", label: "Unwatched" },
            { act: "set_status", key: "watched", label: "Watched" }
        ]
        showActionMenu("Watched Status Filter", "Show all, unwatched, or watched titles", btns, acts)
    else if isLocLib
        btns = ["Recently Added", "Newest (Year)", "Top Rated", "A – Z"]
        acts = [
            { act: "set_sort", key: "added.desc", label: "Recent" },
            { act: "set_sort", key: "year.desc", label: "Newest" },
            { act: "set_sort", key: "rating.desc", label: "Top Rated" },
            { act: "set_sort", key: "title.asc", label: "A–Z" }
        ]
        showActionMenu("Sort " + dispCat, "Choose sort order", btns, acts)
    else
        btns = ["Default (Curated)", "Newest", "Most Popular", "Top Rated"]
        acts = [
            { act: "set_sort", key: "default", label: "Default" },
            { act: "set_sort", key: "primary_release_date.desc", label: "Newest" },
            { act: "set_sort", key: "popularity.desc", label: "Popular" },
            { act: "set_sort", key: "vote_average.desc", label: "Top Rated" }
        ]
        if m.activeTab = "movies"
            btns.Push("Highest Grossing")
            acts.Push({ act: "set_sort", key: "revenue.desc", label: "Grossing" })
        end if
        showActionMenu("Sort " + dispCat, "Choose sort order", btns, acts)
    end if
end sub

sub handleCatalogRowResponse(tabKey as String, tag as String, res as Object)
    if m.activeTab <> tabKey then return
    if res.ok and res.data <> invalid then m.homeRowsCache[tag] = res.data
end sub

function continueWatchingIdentityFor(w as Object, meta as Object) as String
    wk = ""
    if w <> invalid and w.key <> invalid then wk = LCase(w.key.ToStr().Trim())
    parts = wk.Split(":")
    ' Stable local key: local:<libId>:<12hex>:sXXeYY -> one card per show
    if parts.Count() >= 4 and parts[0] = "local" and Left(parts[3], 1) = "s"
        return "localshow:" + parts[1] + ":" + parts[2]
    end if
    ' TMDB episode or show: tmdb:tv:<id>:sXXeYY -> one card per show
    if parts.Count() >= 3 and parts[0] = "tmdb" and parts[1] = "tv"
        return "tv:" + parts[2]
    end if
    if parts.Count() >= 3 and parts[0] = "tmdb" and parts[1] = "movie"
        return "movie:" + parts[2]
    end if
    ' Legacy local episode key (local:<libId>:<idx>): collapse episodes of the same show by base title
    rawT = ""
    if meta <> invalid and meta.title <> invalid then rawT = meta.title.ToStr().Trim()
    mType = ""
    if meta <> invalid and meta.type <> invalid then mType = LCase(meta.type.ToStr())
    mKind = ""
    if meta <> invalid and meta._kind <> invalid then mKind = LCase(meta._kind.ToStr())
    isEp = (mType = "episode" or mKind = "episode" or (meta <> invalid and meta.season <> invalid and meta.episode <> invalid))
    baseTitle = rawT
    dashPos = Instr(1, baseTitle, " — ")
    if dashPos > 1 then baseTitle = Left(baseTitle, dashPos - 1).Trim()
    dotPos = Instr(1, baseTitle, " · ")
    if dotPos > 1 then baseTitle = Left(baseTitle, dotPos - 1).Trim()
    reEp = CreateObject("roRegex", "\s+S\d{1,2}\s*E\d{1,3}.*$", "i")
    if reEp <> invalid then baseTitle = reEp.ReplaceAll(baseTitle, "").Trim()
    baseNorm = LCase(baseTitle)
    if parts.Count() >= 2 and parts[0] = "local" and (isEp or baseNorm <> LCase(rawT)) and baseNorm <> ""
        return "localshow:" + parts[1] + ":" + baseNorm
    end if
    if isEp and meta <> invalid and meta.tmdbId <> invalid
        tid = Int(Val(meta.tmdbId.ToStr()))
        if tid > 0 then return "tv:" + tid.ToStr()
    end if
    if baseNorm <> "" and (isEp or baseNorm <> LCase(rawT))
        return "show:" + baseNorm
    end if
    if wk <> "" then return "key:" + wk
    return baseNorm
end function

sub addWatchRow(root as Object, rowTitle as String, watchRows as Dynamic)
    if type(watchRows) <> "roArray" or watchRows.Count() = 0 then return
    row = CreateObject("roSGNode", "ContentNode")
    row.title = TriboonFormatText(rowTitle)
    seenCw = {}
    added = 0
    for each w in watchRows
        if w.watched <> true and w.hidden <> true
            playPos = 0.0
            playDur = 0.0
            traktPct = 0.0
            if w.position <> invalid then playPos = Val(w.position.ToStr())
            if w.duration <> invalid then playDur = Val(w.duration.ToStr())
            if w.traktPct <> invalid then traktPct = Val(w.traktPct.ToStr())
            prog = 0.0
            if playDur > 1 then prog = playPos / playDur
            meta = w.meta
            if playPos < 15 and traktPct >= 2 and traktPct < 94
                prog = traktPct / 100.0
                if playDur > 30
                    playPos = Int(playDur * prog)
                else if meta <> invalid and meta.runtime <> invalid and Val(meta.runtime.ToStr()) > 1
                    playDur = Val(meta.runtime.ToStr()) * 60.0
                    playPos = Int(playDur * prog)
                end if
            end if
            wkRaw = ""
            if w.key <> invalid then wkRaw = LCase(w.key.ToStr())
            mTypeRaw = ""
            if meta <> invalid and meta.type <> invalid then mTypeRaw = LCase(meta.type.ToStr())
            ' Keep audiobooks out of video Continue Watching (matching web UI)
            if Left(wkRaw, 10) = "audiobook:" or mTypeRaw = "audiobook" then continue for
            if (playPos >= 15 or (traktPct >= 2 and traktPct < 94)) and prog < 0.94 and meta <> invalid
                cwId = continueWatchingIdentityFor(w, meta)
                if cwId <> "" and seenCw.DoesExist(cwId) then continue for
                if cwId <> "" then seenCw[cwId] = true
                item = row.createChild("ContentNode")
                rawTitle = "Resume"
                if meta.title <> invalid and meta.title.ToStr() <> "" then rawTitle = meta.title.ToStr()
                displayStr = rawTitle
                if meta.season <> invalid and meta.episode <> invalid
                    if Instr(1, displayStr, "S" + meta.season.ToStr()) = 0
                        displayStr = displayStr + " S" + meta.season.ToStr() + "E" + meta.episode.ToStr()
                    end if
                end if
                item.title = TriboonFormatText(displayStr)
                freshLoc = invalid
                if w.key <> invalid and m.localArtByKey.DoesExist(w.key.ToStr())
                    freshLoc = m.localArtByKey[w.key.ToStr()]
                end if

                wPoster = ""
                wFallbackThumb = ""
                if freshLoc <> invalid
                    if freshLoc.poster <> "" then wPoster = freshLoc.poster
                    if freshLoc.thumb <> "" then wFallbackThumb = freshLoc.thumb
                end if
                if wPoster = "" and meta.artUrl <> invalid and meta.artUrl.ToStr() <> ""
                    wPoster = TriboonResolveUrl(m.serverUrl, meta.artUrl)
                end if
                if wPoster = "" and meta.poster <> invalid and meta.poster.ToStr() <> ""
                    pRaw = meta.poster.ToStr()
                    if Left(pRaw, 5) = "/api/" or Left(LCase(pRaw), 4) = "http"
                        wPoster = TriboonResolveUrl(m.serverUrl, pRaw)
                    else
                        wPoster = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(pRaw, "w342"))
                    end if
                end if
                if wFallbackThumb = "" and meta.thumbUrl <> invalid and meta.thumbUrl.ToStr() <> ""
                    wFallbackThumb = TriboonResolveUrl(m.serverUrl, meta.thumbUrl)
                end if
                if wPoster = "" and wFallbackThumb <> "" then wPoster = wFallbackThumb
                if wPoster <> "" then item.HDPosterUrl = wPoster

                wBg = ""
                if freshLoc <> invalid and freshLoc.backdrop <> ""
                    wBg = freshLoc.backdrop
                else if meta.backdrop <> invalid and meta.backdrop.ToStr() <> ""
                    bRaw = meta.backdrop.ToStr()
                    if Left(bRaw, 5) = "/api/" or Left(LCase(bRaw), 4) = "http"
                        wBg = TriboonResolveUrl(m.serverUrl, bRaw)
                    else
                        wBg = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(bRaw, backdropImgSize()))
                    end if
                else if wFallbackThumb <> ""
                    wBg = wFallbackThumb
                end if
                wYear = 0
                if meta.year <> invalid then wYear = Int(Val(meta.year.ToStr()))
                if wYear <= 0 and freshLoc <> invalid and freshLoc.year > 0 then wYear = freshLoc.year
                wType = ""
                if meta.type <> invalid then wType = LCase(meta.type.ToStr())
                wOv = ""
                if freshLoc <> invalid and freshLoc.overview <> "" then wOv = freshLoc.overview
                if wOv = "" and meta.overview <> invalid then wOv = meta.overview.ToStr()
                if wOv = "" and playDur > 60
                    remMin = Int((playDur - playPos) / 60)
                    if remMin > 0 then wOv = remMin.ToStr() + " min remaining — press OK to resume."
                end if
                item.addFields({
                    itemKind: "watch",
                    rawTitle: rawTitle,
                    watchKey: w.key,
                    resumePos: Int(playPos),
                    resumeDur: Int(playDur),
                    traktPct: traktPct,
                    progress: prog,
                    year: wYear,
                    mediaType: wType,
                    overview: wOv,
                    backdropUrl: wBg,
                    fallbackThumbUrl: wFallbackThumb,
                    metaJson: FormatJson(meta)
                })
                added = added + 1
                if added >= 20 then exit for
            end if
        end if
    end for
    if added > 0 then root.appendChild(row)
end sub

function appendTmdbItemToParent(parent as Object, it as Object, defaultType as String, watchFilter = "all" as String, seenMap = invalid as Dynamic) as Boolean
    if parent = invalid or it = invalid then return false
    mType = defaultType
    if it.media_type <> invalid then mType = it.media_type.ToStr()
    if mType = "person" then return false
    if mType = ""
        if it.name <> invalid and it.title = invalid then mType = "tv" else mType = "movie"
    end if
    if it.id = invalid then return false
    tidNum = Int(Val(it.id.ToStr()))
    if tidNum <= 0 then return false
    if seenMap <> invalid
        dk = mType + ":" + tidNum.ToStr()
        if seenMap.DoesExist(dk) then return false
        seenMap[dk] = true
    end if
    isW = isTmdbWatched(mType, tidNum)
    if watchFilter = "unwatched" and isW then return false
    if watchFilter = "watched" and not isW then return false

    titleStr = "Untitled"
    if it.title <> invalid and it.title.ToStr() <> ""
        titleStr = it.title.ToStr()
    else if it.name <> invalid and it.name.ToStr() <> ""
        titleStr = it.name.ToStr()
    end if

    yearVal = 0
    dateStr = ""
    if it.release_date <> invalid then dateStr = it.release_date.ToStr()
    if dateStr = "" and it.first_air_date <> invalid then dateStr = it.first_air_date.ToStr()
    if Len(dateStr) >= 4 then yearVal = Int(Val(Left(dateStr, 4)))

    item = parent.createChild("ContentNode")
    item.title = TriboonFormatText(titleStr)
    item.HDPosterUrl = TriboonTmdbImage(it.poster_path, "w342")
    ovStr = ""
    if it.overview <> invalid then ovStr = it.overview.ToStr()
    voteVal = 0.0
    if it.vote_average <> invalid then voteVal = Val(it.vote_average.ToStr())
    item.addFields({
        itemKind: "tmdb",
        rawTitle: titleStr,
        tmdbId: tidNum,
        mediaType: mType,
        year: yearVal,
        overview: ovStr,
        backdropUrl: TriboonTmdbImage(it.backdrop_path, backdropImgSize()),
        posterPath: it.poster_path,
        voteAverage: voteVal,
        isWatched: isW,
        progress: 0.0
    })
    return true
end function

function pendingRecommendations(prefix as String) as Boolean
    ' Library metadata and artwork tasks do not necessarily trigger a shelf repaint.
    if prefix = "home_"
        for each key in ["home_trending", "home_now_playing", "home_on_air", "home_movies", "home_tv"]
            if m.pendingTasks.DoesExist(key) then return true
        end for
        return false
    end if
    for each tag in m.pendingTasks.Keys()
        if Left(tag, Len(prefix)) = prefix then return true
    end for
    return false
end function

sub setRecommendationContent(root as Object, prefix as String)
    if root.getChildCount() = 0 and m.browseHasRows
        m.browseHasRows = false
        if prefix = "home_" then clearBrowseHero("Home") else clearBrowseHero("Discover")
    end if
    if root.getChildCount() > 0 or prefix = "home_" then m.browseStatus.text = ""
    if root.getChildCount() = 0 and m.catalogLanguage <> "all"
        if pendingRecommendations(prefix)
            m.browseStatus.text = "Loading recommendations..."
        else
            m.browseStatus.text = "No matches for " + catalogLanguageLabel() + ". Change Original Language in Account."
        end if
    end if
    setBrowseContent(root)
end sub

' Keep the raw pages for profile refreshes. Only recommendations are filtered,
' before deduplication and independently of the selected audio or subtitles.
sub addRecommendationRow(root as Object, rowTitle as String, pageObj as Dynamic, defaultType as String, seenIds = invalid as Dynamic)
    if m.catalogLanguage <> "all"
        if pageObj = invalid or type(pageObj.results) <> "roArray" then return
        matches = []
        for each it in pageObj.results
            if type(it) = "roAssociativeArray" and it.original_language <> invalid and LCase(it.original_language.ToStr().Trim()) = m.catalogLanguage
                matches.Push(it)
            end if
        end for
        pageObj = { results: matches }
    end if
    addTmdbRow(root, rowTitle, pageObj, defaultType, "all", seenIds)
end sub

sub addTmdbRow(root as Object, rowTitle as String, pageObj as Dynamic, defaultType as String, watchFilter = "all" as String, seenIds = invalid as Dynamic)
    if pageObj = invalid or pageObj.results = invalid or type(pageObj.results) <> "roArray" then return
    row = CreateObject("roSGNode", "ContentNode")
    row.title = TriboonFormatText(rowTitle)
    added = 0
    for each it in pageObj.results
        if appendTmdbItemToParent(row, it, defaultType, watchFilter, seenIds)
            added = added + 1
            if added >= 24 then exit for
        end if
    end for
    if added > 0 then root.appendChild(row)
end sub

sub handleLibrariesList(res as Object)
    if m.activeTab <> "libraries" then return
    libs = invalid
    if res.ok and res.data <> invalid
        if type(res.data) = "roArray"
            libs = res.data
        else if type(res.data) = "roAssociativeArray" and res.data.libraries <> invalid
            libs = res.data.libraries
        end if
    end if
    if libs = invalid or type(libs) <> "roArray" or libs.Count() = 0
        m.browseStatus.text = "No libraries configured on this Triboon server."
        return
    end if
    rebuildSidebarWithLibraries(libs)
    m.homeRowsCache = {}
    for each lib in m.librariesMeta
        if lib.id <> invalid
            if lib.path <> invalid and lib.path.ToStr().Trim() <> ""
                apiRequest("lib_row_" + lib.id.ToStr(), "GET", "/api/libraries/" + lib.id.ToStr() + "/items?offset=0&limit=40", invalid, true, 15)
            else
                apiRequest("lib_row_" + lib.id.ToStr(), "GET", smartLibraryDiscoverPath(lib), invalid, true, 15)
            end if
        end if
    end for
end sub

sub handleLibraryItemsRow(tag as String, res as Object)
    if m.activeTab <> "libraries" then return
    if res.ok and res.data <> invalid then m.homeRowsCache[tag] = res.data

    root = CreateObject("roSGNode", "ContentNode")
    for each lib in m.librariesMeta
        k = "lib_row_" + lib.id.ToStr()
        if m.homeRowsCache.DoesExist(k)
            libData = m.homeRowsCache[k]
            if libData.items <> invalid
                addLocalItemsRow(root, lib, libData.items)
            else if libData.results <> invalid
                mType = "movie"
                if lib.mediaType <> invalid and LCase(lib.mediaType.ToStr()) = "tv" then mType = "tv"
                addTmdbRow(root, lib.name, libData, mType)
            end if
        end if
    end for
    m.browseStatus.text = ""
    setBrowseContent(root)
end sub

function formatLiveGuideClock() as String
    dt = CreateObject("roDateTime")
    dt.ToLocalTime()
    hr = dt.GetHours()
    mn = dt.GetMinutes()
    ampm = "AM"
    if hr >= 12
        ampm = "PM"
        if hr > 12 then hr = hr - 12
    end if
    if hr = 0 then hr = 12
    mnStr = mn.ToStr()
    if mn < 10 then mnStr = "0" + mnStr
    return hr.ToStr() + ":" + mnStr + " " + ampm
end function

' Never let a failed refresh or profile change leave a previous guide selectable.
sub clearLiveGuide()
    m.liveGroups = []
    m.liveAllChannels = []
    m.liveChannels = []
    m.liveChannelPos = -1
    m.liveSelectedCatIdx = -1
    m.liveSearchQuery = ""
    m.liveFavIds = {}
    m.liveGuidePageStart = 0
    m.liveGuideLoadedBatches = {}
    if m.liveCatList <> invalid then m.liveCatList.content = invalid
    if m.liveGuideList <> invalid then m.liveGuideList.content = invalid
end sub

sub handleIptvChannels(res as Object)
    if m.activeTab <> "livetv" then return
    if not res.ok or res.data = invalid or res.data.channels = invalid or res.data.channels.Count() = 0
        m.linkedChannel = ""
        if m.liveGuideFocusTitle <> invalid then m.liveGuideFocusTitle.text = "No Live TV channels available"
        if m.liveGuideFocusDesc <> invalid then m.liveGuideFocusDesc.text = "Add an IPTV playlist in Triboon Settings to see channels and guide data here."
        if m.liveGuideStatus <> invalid then m.liveGuideStatus.text = ""
        m.browseStatus.text = "No Live TV channels available."
        return
    end if

    m.liveAllChannels = res.data.channels
    m.liveFavIds = {}
    for each ch in m.liveAllChannels
        if ch.fav = true and ch.id <> invalid and ch.id.ToStr() <> ""
            m.liveFavIds[ch.id.ToStr()] = true
        end if
    end for
    m.liveSearchQuery = ""
    rebuildLiveGuideGroups(0, true)
    wanted = m.linkedChannel
    m.linkedChannel = ""
    if wanted = "" or m.activeView <> "browse" then return
    for each ch in m.liveAllChannels
        if ch <> invalid and ch.name <> invalid and Instr(1, LCase(ch.name.ToStr()), wanted) > 0
            chIdx = 0
            if ch.idx <> invalid then chIdx = Int(Val(ch.idx.ToStr()))
            chId = ""
            if ch.id <> invalid then chId = ch.id.ToStr()
            tuneLiveChannel(chIdx, chId, ch.name.ToStr())
            return
        end if
    end for
end sub

sub rebuildLiveGuideGroups(selectIdx as Integer, focusGuide as Boolean)
    groupsMap = {}
    groupOrder = []
    favList = []
    for each ch in m.liveAllChannels
        cid = ""
        if ch.id <> invalid then cid = ch.id.ToStr()
        if cid <> "" and m.liveFavIds.DoesExist(cid)
            favList.Push(ch)
        end if
        gName = "General"
        if ch.group <> invalid and ch.group.ToStr().Trim() <> "" then gName = ch.group.ToStr().Trim()
        if not groupsMap.DoesExist(gName)
            groupsMap[gName] = []
            groupOrder.Push(gName)
        end if
        groupsMap[gName].Push(ch)
    end for

    m.liveGroups = []
    m.liveGroups.Push({ name: "All Channels", channels: m.liveAllChannels })
    if favList.Count() > 0
        m.liveGroups.Push({ name: "Favorites", channels: favList, isFavorites: true })
    end if
    for each gName in groupOrder
        m.liveGroups.Push({ name: gName, channels: groupsMap[gName] })
    end for

    if selectIdx < 0 or selectIdx >= m.liveGroups.Count() then selectIdx = 0
    renderLiveCategories(selectIdx)
    m.liveSelectedCatIdx = -1
    selectLiveGuideCategory(selectIdx, focusGuide)
end sub

sub renderLiveCategories(selectIdx as Integer)
    catRoot = CreateObject("roSGNode", "ContentNode")
    for i = 0 to m.liveGroups.Count() - 1
        g = m.liveGroups[i]
        cNode = catRoot.createChild("ContentNode")
        cNode.title = TriboonFormatText(g.name)
        cNode.addFields({
            rawName: g.name,
            chCount: g.channels.Count(),
            isSelected: (i = selectIdx)
        })
    end for
    if m.liveCatList <> invalid
        m.liveGuideRendering = true
        m.liveCatList.content = catRoot
        if selectIdx >= 0 then m.liveCatList.jumpToItem = selectIdx
        m.liveGuideRendering = false
    end if
end sub

function isLiveGuideCacheFresh(rec as Dynamic) as Boolean
    if rec = invalid or type(rec) <> "roAssociativeArray" then return false
    if rec.cachedAt = invalid then return false
    dt = CreateObject("roDateTime")
    return (dt.AsSeconds() - rec.cachedAt) < 300
end function

sub putLiveGuideCache(idxKey as String, rec as Object)
    if rec = invalid then return
    dt = CreateObject("roDateTime")
    rec.cachedAt = dt.AsSeconds()
    if m.liveGuideBatchCache.Count() >= 200 and not m.liveGuideBatchCache.DoesExist(idxKey)
        m.liveGuideBatchCache = {}
    end if
    m.liveGuideBatchCache[idxKey] = rec
end sub

sub populateLiveGuideRows(headerLabel as String, chanList as Object, focusGuide as Boolean)
    m.liveChannels = chanList
    m.liveGuideGroupTitle = headerLabel
    renderLiveGuidePage(0, focusGuide)
end sub

' Keep at most three 40-channel guide batches in SceneGraph. Only the
' visible page uses row nodes. Channel surfing uses the full category.
sub renderLiveGuidePage(target as Integer, focusGuide as Boolean)
    chanList = m.liveChannels
    pageSize = 120
    if target < 0 or target >= chanList.Count() then target = 0
    m.liveGuidePageStart = Int(target / pageSize) * pageSize
    localIdx = target - m.liveGuidePageStart
    limit = chanList.Count() - m.liveGuidePageStart
    if limit > pageSize then limit = pageSize
    headerLabel = m.liveGuideGroupTitle
    if m.liveGuideHeader <> invalid
        countText = chanList.Count().ToStr()
        if chanList.Count() > pageSize
            countText = (m.liveGuidePageStart + 1).ToStr() + "-" + (m.liveGuidePageStart + limit).ToStr() + " of " + countText
        end if
        m.liveGuideHeader.text = "LIVE TV GUIDE   •   " + TriboonFormatText(headerLabel) + " (" + countText + ")"
    end if
    if m.liveGuideClock <> invalid
        m.liveGuideClock.text = formatLiveGuideClock() + "   •   * Fav / Search   •   OK Watch"
    end if

    guideRoot = CreateObject("roSGNode", "ContentNode")
    for i = 0 to limit - 1
        ch = chanList[m.liveGuidePageStart + i]
        node = guideRoot.createChild("ContentNode")
        rawName = "Channel"
        if ch.name <> invalid and ch.name.ToStr() <> "" then rawName = ch.name.ToStr()
        chIdx = Int(Val(ch.idx.ToStr()))
        chId = ""
        if ch.id <> invalid then chId = ch.id.ToStr()
        chGrp = headerLabel
        if ch.group <> invalid and ch.group.ToStr().Trim() <> "" then chGrp = ch.group.ToStr().Trim()
        node.title = TriboonFormatText(rawName)
        if ch.logo <> invalid and ch.logo.ToStr() <> ""
            node.HDPosterUrl = TriboonResolveUrl(m.serverUrl, ch.logo)
        end if

        nowTitle = ""
        nowTime = ""
        nowDesc = ""
        nowPct = 0.0
        nextTitle = ""
        rawNextTitle = ""
        nextTime = ""
        cacheKey = chIdx.ToStr()
        if m.liveGuideBatchCache.DoesExist(cacheKey) and isLiveGuideCacheFresh(m.liveGuideBatchCache[cacheKey])
            ep = m.liveGuideBatchCache[cacheKey]
            nowTitle = ep.nowTitle
            nowTime = ep.nowTime
            nowDesc = ep.nowDesc
            nowPct = ep.nowPct
            nextTitle = ep.nextTitle
            if ep.rawNextTitle <> invalid then rawNextTitle = ep.rawNextTitle
            nextTime = ep.nextTime
        end if

        node.addFields({
            itemKind: "livetv",
            rawName: rawName,
            groupName: TriboonFormatText(chGrp),
            channelIdx: chIdx,
            channelId: chId,
            isFav: (chId <> "" and m.liveFavIds.DoesExist(chId)),
            nowTitle: nowTitle,
            nowTime: nowTime,
            nowDesc: nowDesc,
            nowPct: nowPct,
            nextTitle: nextTitle,
            rawNextTitle: rawNextTitle,
            nextTime: nextTime,
            epgRev: 0
        })
    end for

    m.liveGuideLoadedBatches = {}
    if m.liveGuideList <> invalid
        m.liveGuideRendering = true
        m.liveGuideList.content = guideRoot
        if limit > 0 then m.liveGuideList.jumpToItem = localIdx
        if focusGuide and canFocusBrowseAfterLoad()
            m.liveGuideList.setFocus(true)
        end if
        m.liveGuideRendering = false
    end if

    if limit > 0
        syncLiveGuideFocusHeader(localIdx)
        prefetchLiveGuideRows(localIdx)
    else
        if m.liveGuideFocusTitle <> invalid then m.liveGuideFocusTitle.text = "No matching channels"
        if m.liveGuideFocusDesc <> invalid then m.liveGuideFocusDesc.text = "Press * (Options) to clear the channel search or pick another category."
    end if
end sub

' A floating-focus MarkupList handles ordinary arrows. At either boundary
' the key bubbles to the scene, which swaps one page and focuses its edge.
function moveLiveGuidePage(delta as Integer) as Boolean
    if m.liveGuideList.content = invalid then return false
    idx = m.liveGuideList.itemFocused
    if idx < 0 then return false
    if delta < 0 and idx <> 0 then return false
    if delta > 0 and idx <> m.liveGuideList.content.getChildCount() - 1 then return false
    target = m.liveGuidePageStart + idx + delta
    if target < 0 or target >= m.liveChannels.Count() then return false
    renderLiveGuidePage(target, true)
    return true
end function

sub selectLiveGuideCategory(catIdx as Integer, focusGuide as Boolean)
    if m.liveGroups = invalid or catIdx < 0 or catIdx >= m.liveGroups.Count() then return
    m.liveSearchQuery = ""
    if catIdx = m.liveSelectedCatIdx
        if focusGuide and m.liveGuideList <> invalid then m.liveGuideList.setFocus(true)
        return
    end if
    m.liveSelectedCatIdx = catIdx
    grp = m.liveGroups[catIdx]

    if m.liveCatList <> invalid and m.liveCatList.content <> invalid
        cc = m.liveCatList.content.getChildCount()
        for i = 0 to cc - 1
            cn = m.liveCatList.content.getChild(i)
            if cn <> invalid and cn.HasField("isSelected")
                cn.isSelected = (i = catIdx)
            end if
        end for
    end if

    populateLiveGuideRows(grp.name, grp.channels, focusGuide)
end sub

sub applyLiveChannelSearch(query as String)
    qClean = query.Trim()
    m.liveSearchQuery = qClean
    if qClean = ""
        m.liveSelectedCatIdx = -1
        selectLiveGuideCategory(0, true)
        return
    end if
    qLow = LCase(qClean)
    matches = []
    for each ch in m.liveAllChannels
        nm = ""
        gp = ""
        if ch.name <> invalid then nm = LCase(ch.name.ToStr())
        if ch.group <> invalid then gp = LCase(ch.group.ToStr())
        if Instr(1, nm, qLow) > 0 or Instr(1, gp, qLow) > 0
            matches.Push(ch)
        end if
    end for
    m.liveSelectedCatIdx = -1
    populateLiveGuideRows("Search: " + qClean, matches, true)
end sub

sub toggleLiveChannelFav(chId as String, chName as String)
    if chId = "" then return
    wasFav = m.liveFavIds.DoesExist(chId)
    nowFav = not wasFav
    if nowFav
        m.liveFavIds[chId] = true
    else
        m.liveFavIds.Delete(chId)
    end if
    for each ch in m.liveAllChannels
        if ch.id <> invalid and ch.id.ToStr() = chId
            ch.fav = nowFav
            exit for
        end if
    end for

    if m.liveGuideList <> invalid and m.liveGuideList.content <> invalid
        cnt = m.liveGuideList.content.getChildCount()
        for i = 0 to cnt - 1
            nd = m.liveGuideList.content.getChild(i)
            if nd <> invalid and nd.HasField("channelId") and nd.channelId = chId
                nd.isFav = nowFav
                nd.epgRev = nd.epgRev + 1
            end if
        end for
    end if

    favMsg = "Removed " + TriboonFormatText(chName) + " from Favorites"
    if nowFav then favMsg = "Added " + TriboonFormatText(chName) + " to Favorites"
    if m.activeView = "player"
        m.playerStatus.text = favMsg
        updatePlayerHudVisuals()
    else if m.liveGuideStatus <> invalid
        m.liveGuideStatus.text = favMsg
    end if

    ' Refresh Favorites category count without resetting active channel scroll
    favList = []
    for each ch in m.liveAllChannels
        cid = ""
        if ch.id <> invalid then cid = ch.id.ToStr()
        if cid <> "" and m.liveFavIds.DoesExist(cid) then favList.Push(ch)
    end for
    refreshLiveFavorites(favList, chId)
    apiRequest("iptv_fav", "POST", "/api/iptv/fav", { id: chId, on: nowFav }, true, 12)
end sub

sub refreshLiveFavorites(favList as Object, chId as String)
    if m.liveGroups.Count() = 0 then return
    hasFavGroup = (m.liveGroups.Count() > 1 and m.liveGroups[1].isFavorites = true)
    editingFavorites = (hasFavGroup and m.liveSelectedCatIdx = 1)
    if hasFavGroup and favList.Count() > 0
        m.liveGroups[1].channels = favList
        if m.liveCatList <> invalid and m.liveCatList.content <> invalid
            fNode = m.liveCatList.content.getChild(1)
            if fNode <> invalid then fNode.chCount = favList.Count()
        end if
    else if hasFavGroup
        m.liveGroups.Delete(1)
        if m.liveSelectedCatIdx > 0 then m.liveSelectedCatIdx = m.liveSelectedCatIdx - 1
        renderLiveCategories(m.liveSelectedCatIdx)
    else if favList.Count() > 0
        allGroup = m.liveGroups.Shift()
        m.liveGroups.Unshift({ name: "Favorites", channels: favList, isFavorites: true })
        m.liveGroups.Unshift(allGroup)
        if m.liveSelectedCatIdx > 0 then m.liveSelectedCatIdx = m.liveSelectedCatIdx + 1
        renderLiveCategories(m.liveSelectedCatIdx)
    end if

    ' Other groups and channel search already have the right row and focus.
    ' Removing a favorite inside Favorites selects its successor, or the
    ' same channel in All Channels when the final favorite disappears.
    if not editingFavorites then return
    target = findLiveChannelPos(m.liveChannels, chId, -1)
    if favList.Count() = 0
        target = findLiveChannelPos(m.liveAllChannels, chId, -1)
    else if target >= favList.Count()
        target = favList.Count() - 1
    end if
    grp = m.liveGroups[m.liveSelectedCatIdx]
    m.liveChannels = grp.channels
    m.liveGuideGroupTitle = grp.name
    if m.activeView = "player" then m.liveChannelPos = findLiveChannelPos(m.liveChannels, chId, -1)
    renderLiveGuidePage(target, true)
end sub

sub handleIptvFav(res as Object)
    if not res.ok or res.data = invalid then return
    if res.data.id <> invalid
        cid = res.data.id.ToStr()
        if res.data.on = true
            m.liveFavIds[cid] = true
        else
            m.liveFavIds.Delete(cid)
        end if
    end if
end sub

sub prefetchLiveGuideRows(idx as Integer)
    startOffset = Int(idx / 40) * 40
    fetchLiveGuideBatch(startOffset)
    if idx - startOffset >= 28 then fetchLiveGuideBatch(startOffset + 40)
    if idx - startOffset < 12 and startOffset > 0 then fetchLiveGuideBatch(startOffset - 40)
end sub

sub fetchLiveGuideBatch(startOffset as Integer)
    if m.liveGuideList = invalid or m.liveGuideList.content = invalid then return
    total = m.liveGuideList.content.getChildCount()
    if startOffset >= total then return
    if m.liveGuideLoadedBatches.DoesExist(startOffset.ToStr()) then return
    m.liveGuideLoadedBatches[startOffset.ToStr()] = true

    endIdx = startOffset + 39
    if endIdx >= total then endIdx = total - 1

    chs = []
    cids = []
    for i = startOffset to endIdx
        nd = m.liveGuideList.content.getChild(i)
        if nd = invalid then continue for
        k = nd.channelIdx.ToStr()
        if not (m.liveGuideBatchCache.DoesExist(k) and isLiveGuideCacheFresh(m.liveGuideBatchCache[k]))
            chs.Push(k)
            cids.Push(nd.channelId.EncodeUriComponent())
        end if
    end for
    if chs.Count() = 0
        if m.liveGuideStatus <> invalid then m.liveGuideStatus.text = ""
        return
    end if

    m.liveGuideBatchSeq = m.liveGuideBatchSeq + 1
    if m.liveGuideStatus <> invalid then m.liveGuideStatus.text = "Loading guide..."
    path = "/api/iptv/guide?chs=" + chs.Join(",") + "&cids=" + cids.Join(",") + iptvProfileParam()
    apiRequest("iptv_guide_" + m.liveGuideBatchSeq.ToStr(), "GET", path, invalid, true, 15)
end sub

sub handleIptvGuide(res as Object)
    if m.activeTab <> "livetv" then return
    if m.liveGuideStatus <> invalid then m.liveGuideStatus.text = ""
    if not res.ok or res.data = invalid or res.data.channels = invalid then return

    updatedByIdx = {}
    for each entry in res.data.channels
        if entry = invalid or entry.idx = invalid then continue for
        idxKey = Int(Val(entry.idx.ToStr())).ToStr()
        info = TriboonExtractGuideNowNext(entry.programmes)
        rec = {
            nowTitle: TriboonFormatText(info.nowTitle),
            nowTime: info.nowTime,
            nowDesc: info.nowDesc,
            nowPct: info.nowPct,
            nextTitle: TriboonFormatText(info.nextTitle),
            rawNextTitle: info.nextTitle,
            nextTime: info.nextTime
        }
        putLiveGuideCache(idxKey, rec)
        updatedByIdx[idxKey] = rec
    end for

    if m.liveGuideList <> invalid and m.liveGuideList.content <> invalid
        cnt = m.liveGuideList.content.getChildCount()
        for i = 0 to cnt - 1
            nd = m.liveGuideList.content.getChild(i)
            if nd = invalid then continue for
            k = nd.channelIdx.ToStr()
            if updatedByIdx.DoesExist(k)
                rec = updatedByIdx[k]
                nd.nowTitle = rec.nowTitle
                nd.nowTime = rec.nowTime
                nd.nowDesc = rec.nowDesc
                nd.nowPct = rec.nowPct
                nd.nextTitle = rec.nextTitle
                if nd.HasField("rawNextTitle") then nd.rawNextTitle = rec.rawNextTitle
                nd.nextTime = rec.nextTime
                nd.epgRev = nd.epgRev + 1
            end if
        end for
        syncLiveGuideFocusHeader(m.liveGuideList.itemFocused)
    end if
end sub

sub syncLiveGuideFocusHeader(rowIdx as Integer)
    if m.liveGuideList = invalid or m.liveGuideList.content = invalid then return
    if rowIdx < 0 or rowIdx >= m.liveGuideList.content.getChildCount() then return
    nd = m.liveGuideList.content.getChild(rowIdx)
    if nd = invalid then return

    titleStr = nd.title
    if nd.HasField("nowTitle") and nd.nowTitle <> invalid and nd.nowTitle.ToStr() <> ""
        titleStr = nd.title + "   •   " + nd.nowTitle.ToStr()
    end if
    if m.liveGuideFocusTitle <> invalid then m.liveGuideFocusTitle.text = titleStr

    descStr = ""
    if nd.HasField("nowDesc") and nd.nowDesc <> invalid and nd.nowDesc.ToStr().Trim() <> ""
        descStr = nd.nowDesc.ToStr().Trim()
    else if nd.HasField("nowTitle") and nd.nowTitle <> invalid and nd.nowTitle.ToStr() <> ""
        timePart = ""
        if nd.HasField("nowTime") and nd.nowTime <> invalid and nd.nowTime.ToStr() <> ""
            timePart = "On now (" + nd.nowTime.ToStr() + ")"
        else
            timePart = "On now"
        end if
        nextDisp = ""
        if nd.HasField("rawNextTitle") and nd.rawNextTitle <> invalid and nd.rawNextTitle.ToStr() <> ""
            nextDisp = nd.rawNextTitle.ToStr()
        else if nd.HasField("nextTitle") and nd.nextTitle <> invalid and nd.nextTitle.ToStr() <> ""
            nextDisp = nd.nextTitle.ToStr()
        end if
        if nextDisp <> ""
            descStr = timePart + "   •   Up next: " + nextDisp
        else
            descStr = timePart
        end if
    else
        descStr = "Press OK to watch live. Use UP/DOWN inside the player to surf channels."
    end if
    if m.liveGuideFocusDesc <> invalid
        setFormattedDescription(m.liveGuideFocusDesc, descStr, 96, 2)
    end if
end sub

sub onLiveCatFocused()
    if m.liveGuideRendering then return
    if m.liveCatList = invalid or not m.liveCatList.isInFocusChain() then return
    idx = m.liveCatList.itemFocused
    if idx >= 0 and idx < m.liveGroups.Count() and idx <> m.liveSelectedCatIdx
        selectLiveGuideCategory(idx, false)
    end if
end sub

sub onLiveCatSelected()
    if m.liveCatList = invalid then return
    idx = m.liveCatList.itemSelected
    if idx >= 0 and idx < m.liveGroups.Count()
        selectLiveGuideCategory(idx, true)
    end if
end sub

sub onLiveGuideRowFocused()
    if m.liveGuideRendering then return
    if m.liveGuideList = invalid or m.liveGuideList.content = invalid then return
    idx = m.liveGuideList.itemFocused
    if idx < 0 or idx >= m.liveGuideList.content.getChildCount() then return
    syncLiveGuideFocusHeader(idx)
    if m.liveGuideClock <> invalid
        m.liveGuideClock.text = formatLiveGuideClock() + "   •   * Fav / Search   •   OK Watch"
    end if
    prefetchLiveGuideRows(idx)
end sub

sub onLiveGuideRowSelected()
    if m.liveGuideList = invalid or m.liveGuideList.content = invalid then return
    idx = m.liveGuideList.itemSelected
    if idx < 0 or idx >= m.liveGuideList.content.getChildCount() then return
    nd = m.liveGuideList.content.getChild(idx)
    if nd = invalid then return
    markListSelectionGuard()
    rawTitle = nd.title
    if nd.HasField("rawName") and nd.rawName <> invalid and nd.rawName.ToStr() <> ""
        rawTitle = nd.rawName.ToStr()
    end if
    tuneLiveChannel(nd.channelIdx, nd.channelId, rawTitle)
end sub

sub handleSearchIptvChannels(res as Object)
    if res.ok and res.data <> invalid and res.data.channels <> invalid
        m.liveAllChannels = res.data.channels
        m.liveFavIds = {}
        for each ch in m.liveAllChannels
            if ch.fav = true and ch.id <> invalid and ch.id.ToStr() <> ""
                m.liveFavIds[ch.id.ToStr()] = true
            end if
        end for
    end if
    if m.activeTab = "search" and m.lastSearchQuery <> ""
        renderUnifiedSearchResults()
    end if
end sub

sub handleSearchTrending(res as Object)
    if res <> invalid and res.ok and res.data <> invalid and res.data.results <> invalid
        m.searchTrendingCache = res.data
    end if
    if m.activeTab = "search" and Len(m.searchDraft.Trim()) < 2
        renderSearchEmptyState()
    end if
end sub

sub renderSearchEmptyState()
    if m.activeTab <> "search" then return
    m.searchSuggestItems = []
    if m.searchSuggestList <> invalid then m.searchSuggestList.content = invalid
    if m.searchSuggestHeader <> invalid then m.searchSuggestHeader.text = "SUGGESTIONS"
    if m.searchSuggestEmpty <> invalid
        m.searchSuggestEmpty.text = "Matching movies, TV shows, local files & channels appear here as you type."
        m.searchSuggestEmpty.visible = true
    end if
    if m.searchStatus <> invalid
        m.searchStatus.text = "Type 2+ letters for live suggestions and results."
    end if
    if m.searchResultsHeader <> invalid then m.searchResultsHeader.text = "POPULAR & TRENDING"
    if m.searchResultsEmpty <> invalid then m.searchResultsEmpty.visible = false
    if m.searchResultsGrid <> invalid
        gRoot = CreateObject("roSGNode", "ContentNode")
        if m.searchTrendingCache <> invalid and m.searchTrendingCache.results <> invalid
            seenT = {}
            addedT = 0
            for each it in m.searchTrendingCache.results
                mt = ""
                if it <> invalid and it.media_type <> invalid then mt = LCase(it.media_type.ToStr())
                if mt <> "movie" and mt <> "tv" then continue for
                if appendTmdbItemToParent(gRoot, it, mt, "all", seenT)
                    addedT = addedT + 1
                    if addedT >= 18 then exit for
                end if
            end for
        end if
        m.searchResultsGrid.content = gRoot
    end if
end sub

sub onSearchKeyboardTextChanged()
    if m.searchKeyboard = invalid then return
    q = m.searchKeyboard.text.Trim()
    m.searchDraft = q
    if m.activeTab <> "search" then return
    if Len(q) < 2
        if m.searchDebounceTimer <> invalid then m.searchDebounceTimer.control = "stop"
        m.lastSearchQuery = ""
        m.searchReqQuery = ""
        m.searchCache = {}
        renderSearchEmptyState()
        return
    end if
    renderInstantSearchPreview(q)
    if m.searchDebounceTimer <> invalid
        m.searchDebounceTimer.control = "stop"
        m.searchDebounceTimer.control = "start"
    end if
end sub

sub onSearchDebounceTick()
    if m.activeTab <> "search" then return
    q = m.searchDraft.Trim()
    if Len(q) < 2 then return
    triggerLiveSearch(q)
end sub

sub triggerLiveSearch(q as String)
    m.lastSearchQuery = q
    m.searchReqQuery = q
    m.searchCache = {}
    if m.searchStatus <> invalid
        m.searchStatus.text = "Searching movies, shows, local files & channels for """ + TriboonFormatText(q) + """..."
    end if
    qEnc = q.EncodeUriComponent()
    apiRequest("search_local", "GET", "/api/libraries/search?q=" + qEnc, invalid, true, 12)
    apiRequest("search_multi", "GET", "/api/tmdb/search/multi?query=" + qEnc, invalid, true, 12)
    if m.liveAllChannels = invalid or m.liveAllChannels.Count() = 0
        apiRequest("iptv_channels_search", "GET", "/api/iptv/channels?lean=1" + iptvProfileParam(), invalid, true, 15)
    end if
end sub

sub renderInstantSearchPreview(q as String)
    if m.activeTab <> "search" or Len(q) < 2 then return
    qLow = LCase(q)
    tmpParent = CreateObject("roSGNode", "ContentNode")
    seenInst = {}
    entries = []
    if m.searchTrendingCache <> invalid and m.searchTrendingCache.results <> invalid
        for each it in m.searchTrendingCache.results
            if it = invalid then continue for
            mt = ""
            if it.media_type <> invalid then mt = LCase(it.media_type.ToStr())
            if mt <> "movie" and mt <> "tv" then continue for
            tRaw = ""
            if it.title <> invalid then tRaw = it.title.ToStr()
            if tRaw = "" and it.name <> invalid then tRaw = it.name.ToStr()
            if tRaw = "" or Instr(1, LCase(tRaw), qLow) = 0 then continue for
            beforeCnt = tmpParent.getChildCount()
            if appendTmdbItemToParent(tmpParent, it, mt, "all", seenInst) and tmpParent.getChildCount() > beforeCnt
                nd = tmpParent.getChild(beforeCnt)
                tagLbl = "Movie"
                if mt = "tv" then tagLbl = "TV"
                entries.Push({
                    node: nd,
                    rank: TriboonSearchMatchRank(tRaw, q),
                    title: TriboonFormatText(tRaw),
                    meta: TriboonFormatSuggestMeta(nd.year, tagLbl),
                    label: TriboonFormatSuggestLabel(tRaw, nd.year, tagLbl)
                })
                if entries.Count() >= 8 then exit for
            end if
        end for
    end if
    if entries.Count() > 0 and m.searchSuggestList <> invalid
        sortSearchEntriesDesc(entries)
        sRoot = CreateObject("roSGNode", "ContentNode")
        m.searchSuggestItems = []
        for each e in entries
            sNode = sRoot.createChild("ContentNode")
            sNode.title = e.title
            sNode.addFields({ subLabel: e.meta })
            m.searchSuggestItems.Push(e.node)
        end for
        m.searchSuggestList.content = sRoot
        if m.searchSuggestEmpty <> invalid then m.searchSuggestEmpty.visible = false
        if m.searchSuggestHeader <> invalid then m.searchSuggestHeader.text = "SUGGESTIONS (" + entries.Count().ToStr() + ")"
    end if
    if m.searchStatus <> invalid
        m.searchStatus.text = "Searching for """ + TriboonFormatText(q) + """..."
    end if
end sub

sub sortSearchEntriesDesc(entries as Object)
    n = entries.Count()
    if n < 2 then return
    for i = 1 to n - 1
        cur = entries[i]
        j = i - 1
        while j >= 0 and entries[j].rank < cur.rank
            entries[j + 1] = entries[j]
            j = j - 1
        end while
        entries[j + 1] = cur
    end for
end sub

sub handleSearchResults(tag as String, res as Object)
    if m.activeTab <> "search" or Len(m.searchDraft.Trim()) < 2 then return
    if m.searchReqQuery <> m.lastSearchQuery or m.searchReqQuery <> m.searchDraft.Trim() then return
    if res.ok and res.data <> invalid
        m.searchCache[tag] = res.data
    else
        m.searchCache[tag] = {}
    end if
    renderUnifiedSearchResults()
end sub

sub renderUnifiedSearchResults()
    if m.activeTab <> "search" then return
    if m.lastSearchQuery <> m.searchDraft.Trim() then return
    if Len(m.lastSearchQuery.Trim()) < 2
        renderSearchEmptyState()
        return
    end if

    q = m.lastSearchQuery.Trim()
    tmpParent = CreateObject("roSGNode", "ContentNode")
    entries = []
    seenTmdb = {}
    seenKey = {}

    ' 1. Local Libraries & Files (Persian movies/shows, local files)
    if m.searchCache.DoesExist("search_local") and m.searchCache["search_local"].items <> invalid and m.searchCache["search_local"].items.Count() > 0
        locMeta = { id: "", name: "Local Libraries & Files" }
        for each it in m.searchCache["search_local"].items
            if it = invalid then continue for
            beforeCnt = tmpParent.getChildCount()
            appendLocalItemToParent(tmpParent, locMeta, it, "Local Libraries & Files")
            if tmpParent.getChildCount() > beforeCnt
                nd = tmpParent.getChild(beforeCnt)
                rawT = nd.title
                if nd.HasField("rawTitle") and nd.rawTitle <> invalid and nd.rawTitle.ToStr() <> "" then rawT = nd.rawTitle.ToStr()
                ' Remakes and different libraries can share exactly the same title.
                dk = "local:" + nd.libId.ToStr() + ":" + nd.localIdx.ToStr()
                if not seenKey.DoesExist(dk)
                    seenKey[dk] = true
                    locTag = "Local"
                    if nd.HasField("localKind") and nd.localKind = "show" then locTag = "Local TV"
                    rk = TriboonSearchMatchRank(rawT, q) + 4
                    entries.Push({
                        node: nd,
                        rank: rk,
                        title: TriboonFormatText(rawT),
                        meta: TriboonFormatSuggestMeta(nd.year, locTag),
                        label: TriboonFormatSuggestLabel(rawT, nd.year, locTag)
                    })
                end if
            end if
        end for
    end if

    ' 2. TMDB multi-search (Movies + TV Shows)
    if m.searchCache.DoesExist("search_multi") and m.searchCache["search_multi"].results <> invalid
        for each item in m.searchCache["search_multi"].results
            if item = invalid then continue for
            mt = ""
            if item.media_type <> invalid then mt = LCase(item.media_type.ToStr())
            if mt <> "movie" and mt <> "tv" then continue for
            beforeCnt = tmpParent.getChildCount()
            if appendTmdbItemToParent(tmpParent, item, mt, "all", seenTmdb) and tmpParent.getChildCount() > beforeCnt
                nd = tmpParent.getChild(beforeCnt)
                rawT = nd.title
                if nd.HasField("rawTitle") and nd.rawTitle <> invalid and nd.rawTitle.ToStr() <> "" then rawT = nd.rawTitle.ToStr()
                tagLbl = "Movie"
                if mt = "tv" then tagLbl = "TV"
                rk = TriboonSearchMatchRank(rawT, q)
                entries.Push({
                    node: nd,
                    rank: rk,
                    title: TriboonFormatText(rawT),
                    meta: TriboonFormatSuggestMeta(nd.year, tagLbl),
                    label: TriboonFormatSuggestLabel(rawT, nd.year, tagLbl)
                })
            end if
        end for
    end if

    ' 3. Matching Live TV Channels across all channels
    if q <> "" and m.liveAllChannels <> invalid and m.liveAllChannels.Count() > 0
        qLow = LCase(q)
        liveAdded = 0
        for each ch in m.liveAllChannels
            nm = ""
            gp = ""
            if ch.name <> invalid then nm = LCase(ch.name.ToStr())
            if ch.group <> invalid then gp = LCase(ch.group.ToStr())
            if Instr(1, nm, qLow) > 0 or Instr(1, gp, qLow) > 0
                rawName = "Channel"
                if ch.name <> invalid and ch.name.ToStr() <> "" then rawName = ch.name.ToStr()
                dk = "live:" + LCase(rawName)
                if ch.id <> invalid and ch.id.ToStr() <> "" then dk = "live:" + ch.id.ToStr()
                if not seenKey.DoesExist(dk)
                    seenKey[dk] = true
                    nd = tmpParent.createChild("ContentNode")
                    nd.title = TriboonFormatText(rawName)
                    if ch.logo <> invalid and ch.logo.ToStr() <> ""
                        nd.HDPosterUrl = TriboonResolveUrl(m.serverUrl, ch.logo)
                    end if
                    grpLbl = "Live TV Channels"
                    if ch.group <> invalid and ch.group.ToStr().Trim() <> "" then grpLbl = ch.group.ToStr().Trim()
                    chIdx = 0
                    if ch.idx <> invalid then chIdx = Int(Val(ch.idx.ToStr()))
                    chId = ""
                    if ch.id <> invalid then chId = ch.id.ToStr()
                    nd.addFields({
                        itemKind: "livetv",
                        rawTitle: rawName,
                        groupName: grpLbl,
                        channelIdx: chIdx,
                        channelId: chId,
                        progress: 0.0
                    })
                    rk = TriboonSearchMatchRank(rawName, q) - 6
                    entries.Push({
                        node: nd,
                        rank: rk,
                        title: TriboonFormatText(rawName),
                        meta: TriboonFormatSuggestMeta(0, "Live TV"),
                        label: TriboonFormatSuggestLabel(rawName, 0, "Live TV")
                    })
                    liveAdded = liveAdded + 1
                    if liveAdded >= 12 then exit for
                end if
            end if
        end for
    end if

    sortSearchEntriesDesc(entries)

    sRoot = CreateObject("roSGNode", "ContentNode")
    gRoot = CreateObject("roSGNode", "ContentNode")
    m.searchSuggestItems = []
    sugCount = 0
    gridCount = 0
    for each e in entries
        if sugCount < 13
            sNode = sRoot.createChild("ContentNode")
            sNode.title = e.title
            sNode.addFields({ subLabel: e.meta })
            m.searchSuggestItems.Push(e.node)
            sugCount = sugCount + 1
        end if
        if gridCount < 36
            gRoot.appendChild(e.node)
            gridCount = gridCount + 1
        end if
    end for

    if m.searchSuggestList <> invalid then m.searchSuggestList.content = sRoot
    if m.searchResultsGrid <> invalid then m.searchResultsGrid.content = gRoot

    if entries.Count() = 0
        if m.searchSuggestHeader <> invalid then m.searchSuggestHeader.text = "SUGGESTIONS"
        if m.searchResultsHeader <> invalid then m.searchResultsHeader.text = "RESULTS"
        bothDone = m.searchCache.DoesExist("search_local") and m.searchCache.DoesExist("search_multi")
        if bothDone
            if m.searchSuggestEmpty <> invalid
                m.searchSuggestEmpty.text = "No suggestions for """ + TriboonFormatText(q) + """."
                m.searchSuggestEmpty.visible = true
            end if
            if m.searchResultsEmpty <> invalid
                m.searchResultsEmpty.text = "No matching movies, TV shows, local files, or channels found. Press * to clear."
                m.searchResultsEmpty.visible = true
            end if
            if m.searchStatus <> invalid
                m.searchStatus.text = "No matches for """ + TriboonFormatText(q) + """   •   Press * to clear"
            end if
        end if
    else
        if m.searchSuggestEmpty <> invalid then m.searchSuggestEmpty.visible = (sugCount = 0)
        if m.searchResultsEmpty <> invalid then m.searchResultsEmpty.visible = false
        if m.searchSuggestHeader <> invalid then m.searchSuggestHeader.text = "SUGGESTIONS (" + sugCount.ToStr() + ")"
        if m.searchResultsHeader <> invalid then m.searchResultsHeader.text = "RESULTS (" + gridCount.ToStr() + ")"
        if m.searchStatus <> invalid
            m.searchStatus.text = "Matches for """ + TriboonFormatText(q) + """ (" + entries.Count().ToStr() + ")   •   RIGHT to pick a suggestion or poster"
        end if
    end if
end sub

sub onSearchSuggestFocused()
    if m.searchSuggestList = invalid or m.searchSuggestItems = invalid then return
    idx = m.searchSuggestList.itemFocused
    if idx < 0 or idx >= m.searchSuggestItems.Count() then return
    m.searchLastFocusZone = "suggest"
    item = m.searchSuggestItems[idx]
    if item = invalid then return
    rawT = item.title
    if item.HasField("rawTitle") and item.rawTitle <> invalid and item.rawTitle.ToStr() <> "" then rawT = item.rawTitle.ToStr()
    kindStr = ""
    if item.HasField("itemKind") and item.itemKind = "tmdb" and item.HasField("mediaType")
        if item.mediaType = "tv" then kindStr = "TV Series" else kindStr = "Movie"
    else if item.HasField("itemKind") and item.itemKind = "local"
        kindStr = "Local Library"
    else if item.HasField("itemKind") and item.itemKind = "livetv"
        kindStr = "Live TV"
    end if
    yrStr = ""
    if item.HasField("year") and item.year <> invalid and Int(Val(item.year.ToStr())) > 1900
        yrStr = " (" + Int(Val(item.year.ToStr())).ToStr() + ")"
    end if
    if m.searchStatus <> invalid
        infoTxt = TriboonFormatText(rawT) + yrStr
        if kindStr <> "" then infoTxt = infoTxt + "  •  " + kindStr
        m.searchStatus.text = infoTxt + "   •   OK Open   •   RIGHT Posters"
    end if
end sub

sub onSearchSuggestSelected()
    if m.searchSuggestList = invalid or m.searchSuggestItems = invalid then return
    idx = m.searchSuggestList.itemSelected
    if idx < 0 or idx >= m.searchSuggestItems.Count() then return
    item = m.searchSuggestItems[idx]
    if item <> invalid
        m.searchLastFocusZone = "suggest"
        markListSelectionGuard()
        openBrowseItem(item)
    end if
end sub

sub onSearchResultFocused()
    if m.searchResultsGrid = invalid or m.searchResultsGrid.content = invalid then return
    idx = m.searchResultsGrid.itemFocused
    if idx < 0 or idx >= m.searchResultsGrid.content.getChildCount() then return
    m.searchLastFocusZone = "results"
    item = m.searchResultsGrid.content.getChild(idx)
    if item = invalid then return
    rawT = item.title
    if item.HasField("rawTitle") and item.rawTitle <> invalid and item.rawTitle.ToStr() <> "" then rawT = item.rawTitle.ToStr()
    yrStr = ""
    if item.HasField("year") and item.year <> invalid and Int(Val(item.year.ToStr())) > 1900
        yrStr = " (" + Int(Val(item.year.ToStr())).ToStr() + ")"
    end if
    if m.searchStatus <> invalid
        m.searchStatus.text = TriboonFormatText(rawT) + yrStr + "   •   OK Open   •   LEFT Suggestions"
    end if
end sub

sub onSearchResultSelected()
    if m.searchResultsGrid = invalid or m.searchResultsGrid.content = invalid then return
    idx = m.searchResultsGrid.itemSelected
    if idx < 0 or idx >= m.searchResultsGrid.content.getChildCount() then return
    item = m.searchResultsGrid.content.getChild(idx)
    if item <> invalid
        m.searchLastFocusZone = "results"
        markListSelectionGuard()
        openBrowseItem(item)
    end if
end sub

' =============================================================================
' SELECTION, DETAIL VIEW & PLAYBACK
' =============================================================================

sub syncBrowseHeroToFocused()
    if isGridTabKey(m.activeTab) and m.browseGrid <> invalid and m.browseGrid.visible
        if m.browseGrid.content = invalid or m.browseGrid.content.getChildCount() = 0 then return
        idx = m.browseGrid.itemFocused
        if idx < 0 or idx >= m.browseGrid.content.getChildCount() then idx = 0
        item = m.browseGrid.content.getChild(idx)
        if item <> invalid then applyBrowseHeroItem(item)
        return
    end if
    if m.browseRows = invalid or m.browseRows.content = invalid then return
    if m.browseRows.content.getChildCount() = 0 then return
    rowIdx = 0
    colIdx = 0
    foc = m.browseRows.rowItemFocused
    if foc <> invalid and foc.Count() >= 2
        if foc[0] >= 0 and foc[0] < m.browseRows.content.getChildCount()
            rowIdx = foc[0]
            colIdx = foc[1]
            if colIdx < 0 then colIdx = 0
        end if
    end if
    row = m.browseRows.content.getChild(rowIdx)
    if row = invalid or row.getChildCount() = 0 then return
    if colIdx >= row.getChildCount() then colIdx = 0
    item = row.getChild(colIdx)
    if item <> invalid then applyBrowseHeroItem(item)
end sub

sub onBrowseItemFocused()
    if m.browseRows = invalid or m.browseRows.content = invalid then return
    foc = m.browseRows.rowItemFocused
    if foc = invalid or foc.Count() < 2 then return
    row = m.browseRows.content.getChild(foc[0])
    if row = invalid then return
    item = row.getChild(foc[1])
    if item = invalid then return
    applyBrowseHeroItem(item)
end sub

sub onBrowseGridItemFocused()
    if m.browseGrid = invalid or m.browseGrid.content = invalid then return
    idx = m.browseGrid.itemFocused
    totalItems = m.browseGrid.content.getChildCount()
    if idx < 0 or idx >= totalItems then return
    item = m.browseGrid.content.getChild(idx)
    if item <> invalid then applyBrowseHeroItem(item)
    ' Prefetch within one screen of the end on the customizable tabs.
    nearEnd = (idx >= totalItems - m.browsePageSize)
    if m.activeTab = "watchlist"
        if nearEnd and m.watchlistCursor < m.watchlistView.Count()
            appendWatchlistBatch(m.browseGrid.content)
        end if
    else if Left(m.activeTab, 4) = "lib:" and m.libViewHasMore and not m.libViewLoading
        if nearEnd
            m.libViewEmptyPages = 0
            loadLibraryTabRows(m.activeTab, m.libViewNextOffset)
        end if
    else if isCatalogTabKey(m.activeTab) and m.discoverBaseQuery <> "" and not m.discoverDone and m.discoverInflight = 0
        if nearEnd
            fetchMoreDiscoverPages(2)
        end if
    end if
end sub

sub onHeroBackdropTick()
    if m.browseBackdrop = invalid or not m.browseBackdrop.visible then return
    bgUrl = m.pendingBackdropUrl
    if bgUrl <> m.lastBackdropUrl
        m.lastBackdropUrl = bgUrl
        m.browseBackdrop.uri = bgUrl
        if bgUrl <> "" and m.browseBackdrop.loadStatus = "ready" and m.backdropFadeAnim <> invalid
            m.backdropFadeAnim.control = "start"
        end if
    end if
end sub

sub onBrowseBackdropLoadStatus()
    if m.browseBackdrop = invalid or not m.browseBackdrop.visible or m.backdropFadeAnim = invalid then return
    if m.browseBackdrop.loadStatus = "ready" and m.browseBackdrop.uri <> ""
        m.backdropFadeAnim.control = "start"
    end if
end sub

sub applyBrowseHeroItem(item as Object)
    m.browseHeroTitle.text = item.title
    if m.browseHeroOverview.visible then updateBrowseHeroDetails(item)
    if m.browseBackdrop = invalid or not m.browseBackdrop.visible then return
    queueBrowseBackdrop(item)
end sub

sub updateBrowseHeroDetails(item as Object)
    kind = ""
    if item.HasField("itemKind") and item.itemKind <> invalid then kind = item.itemKind.ToStr()
    badgeParts = []
    if kind = "livetv"
        badgeParts.Push("LIVE")
        badgeParts.Push("HD")
    else if kind = "account_action"
        badgeParts.Push("ACCOUNT")
    else if item.HasField("voteAverage") and item.voteAverage <> invalid and item.voteAverage > 0
        badgeParts.Push(Left(item.voteAverage.ToStr(), 3) + " / 10")
    else if kind = "watch"
        badgeParts.Push("RESUME")
    else if kind = "local"
        badgeParts.Push("LIBRARY")
    end if
    if kind <> "livetv" and kind <> "account_action"
        if item.HasField("year") and item.year <> invalid and item.year.ToStr() <> "" and item.year.ToStr() <> "0"
            badgeParts.Push(item.year.ToStr())
        end if
        if kind = "local" and item.HasField("localKind")
            if item.localKind = "show"
                badgeParts.Push("SERIES")
            else
                badgeParts.Push("MOVIE")
            end if
        else if item.HasField("mediaType") and item.mediaType <> invalid and item.mediaType <> ""
            if LCase(item.mediaType.ToStr()) = "tv" or LCase(item.mediaType.ToStr()) = "episode"
                badgeParts.Push("TV SERIES")
            else
                badgeParts.Push("MOVIE")
            end if
        end if
    end if
    setBadges(m.heroBadgeGroups, m.heroBadgeLabels, badgeParts)

    ov = ""
    if item.HasField("overview") and item.overview <> invalid then ov = item.overview.ToStr().Trim()
    if ov = "" and kind = "local"
        libLbl = "Local Library"
        if item.HasField("libName") and item.libName <> invalid and item.libName.ToStr() <> "" then libLbl = item.libName.ToStr()
        if item.HasField("localKind") and item.localKind = "show"
            ov = libLbl + "  •  Press OK to browse seasons & episodes."
        else
            ov = libLbl + "  •  Press OK for details and playback."
        end if
    else if ov = "" and kind = "livetv"
        grpPrefix = ""
        if item.HasField("groupName") and item.groupName <> invalid and item.groupName.ToStr() <> ""
            grpPrefix = item.groupName.ToStr() + "  •  "
        end if
        ov = grpPrefix + "Press OK to watch live. Use UP or DOWN while watching to zap channels."
    end if

    if kind = "livetv" and item.HasField("channelIdx") and item.HasField("channelId")
        epgKey = item.channelIdx.ToStr() + ":" + item.channelId.ToStr()
        m.epgReqKey = epgKey
        if m.liveEpgCache.DoesExist(epgKey)
            cachedEpg = m.liveEpgCache[epgKey]
            if cachedEpg <> "" then ov = cachedEpg
        else
            apiRequest("iptv_epg_browse", "GET", "/api/iptv/epg/" + item.channelIdx.ToStr() + "?cid=" + item.channelId.ToStr().EncodeUriComponent(), invalid, true, 8)
        end if
    else
        m.epgReqKey = ""
    end if
    setFormattedDescription(m.browseHeroOverview, ov, 58, m.browseHeroOverview.maxLines)
end sub

sub queueBrowseBackdrop(item as Object)
    ' Debounce full-bleed backdrop image fetches by 140ms so rapid D-pad scrolling stays butter-smooth at 60fps
    bgUrl = ""
    if item.HasField("backdropUrl") and item.backdropUrl <> invalid and item.backdropUrl.ToStr() <> ""
        bgUrl = item.backdropUrl.ToStr()
    else if item.HasField("hdPosterUrl") and item.hdPosterUrl <> invalid and item.hdPosterUrl.ToStr() <> ""
        bgUrl = item.hdPosterUrl.ToStr()
    end if
    m.pendingBackdropUrl = bgUrl
    if m.heroBackdropTimer <> invalid
        if bgUrl <> m.lastBackdropUrl
            m.heroBackdropTimer.control = "stop"
            m.heroBackdropTimer.control = "start"
        end if
    else if m.browseBackdrop <> invalid and bgUrl <> m.lastBackdropUrl
        m.lastBackdropUrl = bgUrl
        m.browseBackdrop.uri = bgUrl
        if m.backdropFadeAnim <> invalid and bgUrl <> ""
            m.backdropFadeAnim.control = "start"
        end if
    end if
end sub

sub onBrowseItemSelected()
    sel = m.browseRows.rowItemSelected
    if sel = invalid or sel.Count() < 2 then return
    row = m.browseRows.content.getChild(sel[0])
    if row = invalid then return
    item = row.getChild(sel[1])
    if item <> invalid
        markListSelectionGuard()
        openBrowseItem(item)
    end if
end sub

sub onBrowseGridItemSelected()
    if m.browseGrid = invalid or m.browseGrid.content = invalid then return
    idx = m.browseGrid.itemSelected
    if idx < 0 or idx >= m.browseGrid.content.getChildCount() then return
    item = m.browseGrid.content.getChild(idx)
    if item <> invalid
        markListSelectionGuard()
        openBrowseItem(item)
    end if
end sub

sub openBrowseItem(item as Object)
    if item = invalid then return
    if m.pendingWatchResume <> invalid
        cancelApiTask("watch_local_lookup")
        m.pendingWatchResume = invalid
    end if

    kind = item.itemKind
    rawT = item.title
    if item.HasField("rawTitle") and item.rawTitle <> invalid and item.rawTitle.ToStr() <> ""
        rawT = item.rawTitle.ToStr()
    end if

    if kind = "account_action"
        if item.actionId = "customize_menu"
            openMenuEditor("account")
        else if item.actionId = "display"
            openMenuEditor("display")
        else if item.actionId = "catalog_language"
            openMenuEditor("catalog_language")
        else if item.actionId = "switch_profile"
            if m.currentUser <> invalid and m.currentUser.profiles <> invalid
                m.profileProof = ""
                m.pickedProfileThisSession = false
                openProfilePicker(m.currentUser.profiles)
            end if
        else if item.actionId = "toggle_coming_soon"
            toggleComingSoon()
        else if item.actionId = "toggle_skip_picker"
            canToggleSkip = true
            if m.currentUser <> invalid and m.currentUser.profiles <> invalid and type(m.currentUser.profiles) = "roArray"
                for each p in m.currentUser.profiles
                    if p <> invalid and p.id <> invalid and p.id.ToStr() = m.profileId
                        if p.level <> invalid and Int(Val(p.level.ToStr())) < 4 then canToggleSkip = false
                        exit for
                    end if
                end for
            end if
            if canToggleSkip
                m.skipProfilePicker = not m.skipProfilePicker
                if m.skipProfilePicker
                    TriboonRegWrite("skipProfilePicker", "1")
                else
                    TriboonRegWrite("skipProfilePicker", "0")
                end if
            end if
            renderAccountTab()
        else if item.actionId = "change_server"
            if m.pendingTasks <> invalid
                for each tagKey in m.pendingTasks
                    pt = m.pendingTasks[tagKey]
                    if pt <> invalid
                        pt.unobserveField("response")
                        pt.control = "STOP"
                    end if
                end for
            end if
            m.pendingTasks = {}
            m.authToken = ""
            m.profileProof = ""
            m.currentUser = invalid
            m.profileId = ""
            m.pickedProfileThisSession = false
            m.skipProfilePicker = false
            TriboonRegWrite("authToken", "")
            TriboonRegWrite("profileId", "")
            TriboonRegWrite("skipProfilePicker", "0")
            m.comingSoonUnsaved = {}
            clearUserSessionCaches()
            showView("connect")
        else if item.actionId = "sign_out"
            if m.pendingTasks <> invalid
                for each tagKey in m.pendingTasks
                    pt = m.pendingTasks[tagKey]
                    if pt <> invalid
                        pt.unobserveField("response")
                        pt.control = "STOP"
                    end if
                end for
            end if
            m.pendingTasks = {}
            m.authToken = ""
            m.profileProof = ""
            m.currentUser = invalid
            m.profileId = ""
            m.pickedProfileThisSession = false
            m.skipProfilePicker = false
            TriboonRegWrite("authToken", "")
            TriboonRegWrite("profileId", "")
            TriboonRegWrite("skipProfilePicker", "0")
            m.comingSoonUnsaved = {}
            clearUserSessionCaches()
            showView("login")
            startQuickConnect()
        end if
        return
    end if

    if kind = "livetv"
        tuneLiveChannel(item.channelIdx, item.channelId, rawT)
        return
    end if

    if kind = "watch"
        meta = ParseJson(item.metaJson)
        if meta = invalid then meta = {}
        wKey = ""
        if item.watchKey <> invalid then wKey = item.watchKey.ToStr()
        resumeSec = 0
        if item.resumePos <> invalid then resumeSec = Int(Val(item.resumePos.ToStr()))

        ' Case 1: Local library resume (meta.libId + meta.idx OR legacy "local:<libId>:<idx>" OR modern "local:<libId>:<12hex>")
        locLib = ""
        locIdx = -1
        if meta.libId <> invalid then locLib = meta.libId.ToStr()
        if meta.idx <> invalid and (meta.idx.ToStr() = "0" or Val(meta.idx.ToStr()) > 0)
            locIdx = Int(Val(meta.idx.ToStr()))
        end if
        if Left(LCase(wKey), 6) = "local:"
            parts = wKey.Split(":")
            if parts.Count() >= 3
                if locLib = "" then locLib = parts[1]
                if locIdx < 0 and isDigitsOnly(parts[2])
                    locIdx = Int(Val(parts[2]))
                end if
            end if
        end if
        if locLib <> "" and locIdx >= 0
            startLocalPlayback(locLib, locIdx, rawT, wKey, resumeSec, meta)
            if resumeSec <= 0 and item.traktPct <> invalid and Val(item.traktPct.ToStr()) > 1 and m.playContext <> invalid
                m.playContext.startFraction = Val(item.traktPct.ToStr()) / 100.0
            end if
            return
        end if
        if Left(LCase(wKey), 6) = "local:"
            m.browseStatus.text = "Locating library file..."
            m.pendingWatchResume = { wKey: wKey, resumeSec: resumeSec, title: rawT, meta: meta }
            apiRequest("watch_local_lookup", "GET", "/api/libraries/local-lookup?key=" + wKey.EncodeUriComponent(), invalid, true, 12)
            return
        end if

        ' Case 2: Catalog / TMDB resume (meta.tmdbId OR key "tmdb:movie:<id>" / "tmdb:tv:<id>:s<S>e<E>")
        mType = "movie"
        if meta.type <> invalid
            rawType = LCase(meta.type.ToStr())
            if rawType = "tv" or rawType = "episode" or rawType = "show" or rawType = "series" then mType = "tv"
        end if
        tmdbNum = 0
        if meta.tmdbId <> invalid then tmdbNum = Int(Val(meta.tmdbId.ToStr()))
        seaNum = invalid
        epNum = invalid
        if meta.season <> invalid then seaNum = Int(Val(meta.season.ToStr()))
        if meta.episode <> invalid then epNum = Int(Val(meta.episode.ToStr()))
        if Left(LCase(wKey), 5) = "tmdb:"
            parts = wKey.Split(":")
            if parts.Count() >= 3
                if LCase(parts[1]) = "tv" then mType = "tv"
                if tmdbNum <= 0 then tmdbNum = Int(Val(parts[2]))
            end if
            if parts.Count() >= 4
                se = LCase(parts[3])
                ePos = Instr(1, se, "e")
                if Left(se, 1) = "s" and ePos > 2
                    if seaNum = invalid then seaNum = Int(Val(Mid(se, 2, ePos - 2)))
                    if epNum = invalid then epNum = Int(Val(Mid(se, ePos + 1)))
                end if
            end if
        end if
        qTitle = rawT
        if meta.showTitle <> invalid and meta.showTitle.ToStr() <> ""
            qTitle = meta.showTitle.ToStr()
        else if meta.title <> invalid and meta.title.ToStr() <> ""
            qTitle = meta.title.ToStr()
        end if
        dashIdx = Instr(1, qTitle, " — S")
        if dashIdx > 1 then qTitle = Left(qTitle, dashIdx - 1)
        yearNum = invalid
        if meta.year <> invalid and Val(meta.year.ToStr()) > 0 then yearNum = Int(Val(meta.year.ToStr()))
        if tmdbNum > 0
            startCatalogPlayback(qTitle, mType, yearNum, tmdbNum, seaNum, epNum, wKey, resumeSec, meta)
            if resumeSec <= 0 and item.traktPct <> invalid and Val(item.traktPct.ToStr()) >= 2 and m.playContext <> invalid
                m.playContext.startFraction = Val(item.traktPct.ToStr()) / 100.0
            end if
        else
            m.browseStatus.text = "Open this item from its library to resume."
        end if
        return
    end if

    if kind = "local"
        if item.localKind = "show"
            openLocalShowDetail(item, rawT)
        else
            openLocalMovieDetail(item, rawT)
        end if
        return
    end if

    if kind = "tmdb"
        openTmdbDetail(item, rawT)
    end if
end sub

function isDigitsOnly(s as String) as Boolean
    if s = "" then return false
    for i = 1 to Len(s)
        c = Asc(Mid(s, i, 1))
        if c < 48 or c > 57 then return false
    end for
    return true
end function

sub handleWatchLocalLookup(res as Object)
    if m.pendingWatchResume = invalid then return
    req = m.pendingWatchResume
    m.pendingWatchResume = invalid
    if not res.ok or res.data = invalid or res.data.items = invalid
        m.browseStatus.text = "Open this item from its library to resume."
        return
    end if
    found = res.data.items[req.wKey]
    if found = invalid
        for each k in res.data.items
            found = res.data.items[k]
            exit for
        end for
    end if
    if found = invalid or found.idx = invalid
        m.browseStatus.text = "Open this item from its library to resume."
        return
    end if
    parts = req.wKey.Split(":")
    locLib = ""
    if parts.Count() >= 2 then locLib = parts[1]
    if found.libraryId <> invalid and found.libraryId.ToStr() <> "" then locLib = found.libraryId.ToStr()
    locIdx = Int(Val(found.idx.ToStr()))
    titleStr = req.title
    if found.title <> invalid and found.title.ToStr() <> "" then titleStr = found.title.ToStr()
    if locLib <> "" and locIdx >= 0
        startLocalPlayback(locLib, locIdx, titleStr, req.wKey, req.resumeSec, req.meta)
    else
        m.browseStatus.text = "Open this item from its library to resume."
    end if
end sub

sub clearDetailRequests()
    for each tag in ["tmdb_detail", "tmdb_season", "local_tmdb_detail", "local_show_eps", "sources_search"]
        cancelApiTask(tag)
    end for
    m.sourcePickCtx = invalid
    m.episodeRows.content = invalid
end sub

sub openTmdbDetail(item as Object, rawTitle as String)
    clearDetailRequests()
    m.detailContext = {
        kind: "tmdb",
        tmdbId: Int(Val(item.tmdbId.ToStr())),
        mediaType: item.mediaType,
        title: rawTitle,
        year: Int(Val(item.year.ToStr())),
        posterPath: item.posterPath,
        backdropPath: "",
        backdropUrl: item.backdropUrl,
        overview: item.overview,
        voteAverage: 0.0,
        isComingSoon: false,
        comingSoonLabel: "",
        trailer: invalid,
        activeSeason: 1,
        unreleasedKeys: {},
        seasons: []
    }
    if item.HasField("voteAverage") and item.voteAverage <> invalid
        m.detailContext.voteAverage = item.voteAverage
    end if
    m.detailTitle.text = TriboonFormatText(rawTitle)
    dBadges = []
    if m.detailContext.voteAverage > 0
        dBadges.Push(Left(m.detailContext.voteAverage.ToStr(), 3) + " / 10")
    else if item.mediaType = "tv"
        dBadges.Push("TV SERIES")
    else
        dBadges.Push("MOVIE")
    end if
    if item.year <> invalid and item.year > 0 then dBadges.Push(item.year.ToStr())
    if m.detailContext.voteAverage > 0
        if item.mediaType = "tv" then dBadges.Push("TV SERIES") else dBadges.Push("MOVIE")
    end if
    setBadges(m.detailBadgeGroups, m.detailBadgeLabels, dBadges)
    if item.overview <> invalid
        setFormattedDescription(m.detailOverview, item.overview.ToStr(), 50, 4)
    else
        setFormattedDescription(m.detailOverview, "", 50, 4)
    end if
    m.detailPoster.uri = item.HDPosterUrl
    m.detailBackdrop.uri = item.backdropUrl
    m.detailStatus.text = ""
    if m.seasonTabs <> invalid
        m.seasonTabs.visible = false
        m.seasonTabs.content = invalid
    end if
    m.episodeRows.visible = false
    if m.detailExtraRows <> invalid
        m.detailExtraRows.translation = [82, 492]
        m.detailExtraRows.visible = false
    end if
    m.detailHasExtras = false
    refreshDetailActionBar()
    if item.mediaType = "tv"
        m.detailStatus.text = "Loading seasons & episodes..."
    end if
    showView("detail")
    apiRequest("tmdb_detail", "GET", "/api/tmdb/" + item.mediaType + "/" + m.detailContext.tmdbId.ToStr() + "?append_to_response=credits,release_dates,recommendations,similar,videos", invalid, true, 12)
end sub

function detailWatchlistKey() as String
    if m.detailContext = invalid then return ""
    if m.detailContext.kind = "tmdb"
        return "tmdb:" + m.detailContext.mediaType + ":" + m.detailContext.tmdbId.ToStr()
    else if m.detailContext.kind = "local_movie"
        if m.detailContext.watchKey <> invalid and m.detailContext.watchKey <> "" then return m.detailContext.watchKey
        return "local:" + m.detailContext.libId + ":" + m.detailContext.localIdx.ToStr()
    else if m.detailContext.kind = "local_show"
        if m.detailContext.tmdbId <> invalid and m.detailContext.tmdbId > 0
            return "tmdb:tv:" + m.detailContext.tmdbId.ToStr()
        end if
        if m.detailContext.watchKey <> invalid and m.detailContext.watchKey <> "" then return m.detailContext.watchKey
        return "local:" + m.detailContext.libId + ":" + m.detailContext.showIdx.ToStr()
    end if
    return ""
end function

function isCurrentDetailWatched() as Boolean
    if m.detailContext = invalid then return false
    if m.detailContext.kind = "tmdb" and m.detailContext.mediaType = "movie"
        if m.detailContext.tmdbId <> invalid and m.detailContext.tmdbId > 0
            return m.watchedMap.DoesExist("tmdb:movie:" + m.detailContext.tmdbId.ToStr())
        end if
        return false
    else if m.detailContext.kind = "local_movie"
        wk = ""
        if m.detailContext.watchKey <> invalid then wk = m.detailContext.watchKey.ToStr()
        return (wk <> "" and m.watchedMap.DoesExist(wk))
    else if m.detailContext.kind = "tmdb" or m.detailContext.kind = "local_show"
        rowIdx = 0
        if m.detailContext.kind = "local_show" and m.detailContext.activeSeasonIdx <> invalid
            rowIdx = m.detailContext.activeSeasonIdx
        end if
        if m.episodeRows <> invalid and m.episodeRows.content <> invalid and rowIdx >= 0 and rowIdx < m.episodeRows.content.getChildCount()
            epRow = m.episodeRows.content.getChild(rowIdx)
            if epRow <> invalid and epRow.getChildCount() > 0
                allW = true
                for i = 0 to epRow.getChildCount() - 1
                    epNd = epRow.getChild(i)
                    epW = false
                    if epNd <> invalid and epNd.HasField("isWatched") and epNd.isWatched = true then epW = true
                    if not epW and epNd <> invalid and epNd.HasField("watchKey") and epNd.watchKey <> invalid and m.watchedMap.DoesExist(epNd.watchKey.ToStr()) then epW = true
                    if not epW
                        allW = false
                        exit for
                    end if
                end for
                return allW
            end if
        end if
        if m.detailContext.tmdbId <> invalid and m.detailContext.tmdbId > 0
            return m.watchedShowIds.DoesExist("tmdb:tv:" + m.detailContext.tmdbId.ToStr())
        end if
    end if
    return false
end function

' The watch key that Play on this title page starts.
function detailPlayKey() as String
    dc = m.detailContext
    if dc = invalid then return ""
    if dc.kind = "tmdb"
        if dc.mediaType <> "tv" then return "tmdb:" + dc.mediaType + ":" + dc.tmdbId.ToStr()
        sNum = 1
        if dc.activeSeason <> invalid and dc.activeSeason >= 1 then sNum = Int(Val(dc.activeSeason.ToStr()))
        return "tmdb:tv:" + dc.tmdbId.ToStr() + ":s" + sNum.ToStr() + "e1"
    else if dc.kind = "local_show"
        ep = dc.firstEp
        if ep = invalid then return ""
        if ep.watchKey <> invalid and ep.watchKey.ToStr() <> "" then return ep.watchKey.ToStr()
        if ep.idx <> invalid then return "local:" + dc.libId + ":" + Int(Val(ep.idx.ToStr())).ToStr()
    else if dc.kind = "local_movie"
        if dc.watchKey <> invalid and dc.watchKey.ToStr() <> "" then return dc.watchKey.ToStr()
        return "local:" + dc.libId + ":" + dc.localIdx.ToStr()
    end if
    return ""
end function

sub refreshDetailActionBar()
    if m.detailContext = invalid then return
    acts = []
    wlKey = detailWatchlistKey()
    inWl = (wlKey <> "" and m.watchlistMap.DoesExist(wlKey))
    wlHint = "Add to Watchlist"
    if inWl then wlHint = "In Watchlist  •  Press OK to remove"
    isWatched = isCurrentDetailWatched()
    qHint = "Quality: 1080p  •  Press OK for 4K"
    if m.qualityPref = 4 then qHint = "Quality: 4K UHD  •  Press OK for 1080p"

    if m.detailContext.kind = "tmdb"
        if m.detailContext.mediaType = "tv"
            sNum = m.detailContext.activeSeason
            if sNum = invalid or sNum < 1 then sNum = 1
            wHint = "Mark Season " + sNum.ToStr() + " as Watched"
            if isWatched then wHint = "Season " + sNum.ToStr() + " Watched  •  Press OK to unmark"
            acts.Push({ id: "play", kind: "play", label: "Play S" + sNum.ToStr() + " E1", hint: "Press OK to Play  •  * More Options", active: false })
            acts.Push({ id: "quality", kind: "quality", label: "", hint: qHint, active: false })
            acts.Push({ id: "sources", kind: "icon", icon: "pkg:/images/ui/ic-sources.png", hint: "Sources  •  Choose a specific release", active: false })
            acts.Push({ id: "watchlist", kind: "icon", icon: "pkg:/images/ui/ic-bookmark.png", hint: wlHint, active: inWl })
            acts.Push({ id: "watched", kind: "icon", icon: "pkg:/images/ui/ic-check.png", hint: wHint, active: isWatched })
            if m.detailContext.trailer <> invalid
                acts.Push({ id: "trailer", kind: "icon", icon: "pkg:/images/ui/ic-trailer.png", hint: "Watch Trailer", active: false })
            end if
        else
            wHint = "Mark as Watched"
            if isWatched then wHint = "Watched  •  Press OK to mark Unwatched"
            acts.Push({ id: "play", kind: "play", label: "Play", hint: "Press OK to Play  •  * More Options", active: false })
            acts.Push({ id: "quality", kind: "quality", label: "", hint: qHint, active: false })
            acts.Push({ id: "sources", kind: "icon", icon: "pkg:/images/ui/ic-sources.png", hint: "Sources  •  Choose a specific release", active: false })
            acts.Push({ id: "watchlist", kind: "icon", icon: "pkg:/images/ui/ic-bookmark.png", hint: wlHint, active: inWl })
            acts.Push({ id: "watched", kind: "icon", icon: "pkg:/images/ui/ic-check.png", hint: wHint, active: isWatched })
            if m.detailContext.trailer <> invalid
                acts.Push({ id: "trailer", kind: "icon", icon: "pkg:/images/ui/ic-trailer.png", hint: "Watch Trailer", active: false })
            end if
        end if
    else if m.detailContext.kind = "local_show"
        playLbl = "Play Ep 1"
        firstEp = m.detailContext.firstEp
        if firstEp <> invalid and firstEp.s <> invalid and firstEp.e <> invalid
            playLbl = "Play S" + Int(Val(firstEp.s.ToStr())).ToStr() + " E" + Int(Val(firstEp.e.ToStr())).ToStr()
        end if
        wHint = "Mark Season as Watched"
        if isWatched then wHint = "Season Watched  •  Press OK to unmark"
        acts.Push({ id: "play", kind: "play", label: playLbl, hint: "Press OK to Play  •  * More Options", active: false })
        acts.Push({ id: "watchlist", kind: "icon", icon: "pkg:/images/ui/ic-bookmark.png", hint: wlHint, active: inWl })
        acts.Push({ id: "watched", kind: "icon", icon: "pkg:/images/ui/ic-check.png", hint: wHint, active: isWatched })
    else if m.detailContext.kind = "local_movie"
        wHint = "Mark as Watched"
        if isWatched then wHint = "Watched  •  Press OK to mark Unwatched"
        acts.Push({ id: "play", kind: "play", label: "Play", hint: "Press OK to Play  •  * More Options", active: false })
        acts.Push({ id: "watchlist", kind: "icon", icon: "pkg:/images/ui/ic-bookmark.png", hint: wlHint, active: inWl })
        acts.Push({ id: "watched", kind: "icon", icon: "pkg:/images/ui/ic-check.png", hint: wHint, active: isWatched })
    end if
    placeSec = savedPlaceSec(detailPlayKey())
    if placeSec > 0 and acts.Count() > 0
        if Left(acts[0].label, 5) = "Play " then acts[0].label = "Resume" + Mid(acts[0].label, 5) else acts[0].label = "Resume"
        acts[0].hint = "Resume at " + formatClockSec(placeSec) + "  •  * Start from Beginning & More"
    end if
    if m.detailContext.kind = "tmdb"
        if detailIsUnreleased(detailPlayKey())
            acts[0].label = "Coming Soon"
            acts[0].hint = "Not available to stream yet."
        end if
    end if
    setDetailActions(acts)
end sub

sub buildDetailExtraRows(d as Object)
    if m.detailExtraRows = invalid or d = invalid then return
    root = CreateObject("roSGNode", "ContentNode")
    rowCount = 0

    ' Row 0: Cast (actor portraits + role subtitle on focus)
    if d.credits <> invalid and d.credits.cast <> invalid and type(d.credits.cast) = "roArray" and d.credits.cast.Count() > 0
        castRow = CreateObject("roSGNode", "ContentNode")
        castRow.title = "Cast"
        castAdded = 0
        for each c in d.credits.cast
            if c = invalid or c.name = invalid or c.name.ToStr().Trim() = "" then continue for
            cn = castRow.createChild("ContentNode")
            actorName = c.name.ToStr().Trim()
            personId = 0
            if c.id <> invalid then personId = Int(Val(c.id.ToStr()))
            charName = ""
            if c.character <> invalid then charName = c.character.ToStr().Trim()
            cn.title = TriboonFormatText(actorName)
            if c.profile_path <> invalid and c.profile_path.ToStr() <> ""
                cn.HDPosterUrl = TriboonTmdbImage(c.profile_path, "w342")
            end if
            cn.addFields({
                itemKind: "cast",
                personId: personId,
                actorName: actorName,
                characterName: charName,
                progress: 0.0
            })
            castAdded = castAdded + 1
            if castAdded >= 18 then exit for
        end for
        if castAdded > 0
            root.appendChild(castRow)
            rowCount = rowCount + 1
        end if
    end if

    ' Row 1: More Like This (recommendations preferred, fallback to similar)
    relList = invalid
    if d.recommendations <> invalid and d.recommendations.results <> invalid and type(d.recommendations.results) = "roArray" and d.recommendations.results.Count() > 0
        relList = d.recommendations.results
    else if d.similar <> invalid and d.similar.results <> invalid and type(d.similar.results) = "roArray" and d.similar.results.Count() > 0
        relList = d.similar.results
    end if
    if relList <> invalid
        relRow = CreateObject("roSGNode", "ContentNode")
        relRow.title = "More Like This"
        relAdded = 0
        for each r in relList
            if r = invalid or r.id = invalid then continue for
            mType = m.detailContext.mediaType
            if r.media_type <> invalid and (r.media_type = "movie" or r.media_type = "tv") then mType = r.media_type
            rawT = ""
            if r.title <> invalid then rawT = r.title.ToStr()
            if rawT = "" and r.name <> invalid then rawT = r.name.ToStr()
            if rawT = "" then continue for
            rn = relRow.createChild("ContentNode")
            rn.title = TriboonFormatText(rawT)
            pPath = ""
            if r.poster_path <> invalid then pPath = r.poster_path.ToStr()
            if pPath <> "" then rn.HDPosterUrl = TriboonTmdbImage(pPath, "w342")
            bUrl = ""
            if r.backdrop_path <> invalid and r.backdrop_path.ToStr() <> "" then bUrl = TriboonTmdbImage(r.backdrop_path, backdropImgSize())
            yr = 0
            dt = ""
            if r.release_date <> invalid then dt = r.release_date.ToStr()
            if dt = "" and r.first_air_date <> invalid then dt = r.first_air_date.ToStr()
            if Len(dt) >= 4 then yr = Int(Val(Left(dt, 4)))
            ov = ""
            if r.overview <> invalid then ov = r.overview.ToStr()
            va = 0.0
            if r.vote_average <> invalid then va = Val(r.vote_average.ToStr())
            rn.addFields({
                itemKind: "tmdb",
                rawTitle: rawT,
                tmdbId: Int(Val(r.id.ToStr())),
                mediaType: mType,
                year: yr,
                overview: ov,
                posterPath: pPath,
                backdropUrl: bUrl,
                voteAverage: va,
                progress: 0.0
            })
            relAdded = relAdded + 1
            if relAdded >= 18 then exit for
        end for
        if relAdded > 0
            root.appendChild(relRow)
            rowCount = rowCount + 1
        end if
    end if

    m.detailHasExtras = (rowCount > 0)
    if m.detailHasExtras
        m.detailExtraRows.content = root
        ' For movies (no episodes), show Cast & More Like This immediately below the hero buttons!
        if m.detailContext.mediaType = "movie" and not m.episodeRows.visible
            m.detailExtraRows.visible = true
        end if
    else
        m.detailExtraRows.visible = false
    end if
end sub

sub onDetailExtraFocused()
    if m.detailExtraRows = invalid or m.detailExtraRows.content = invalid then return
    foc = m.detailExtraRows.rowItemFocused
    if foc = invalid or foc.Count() < 2 then return
    row = m.detailExtraRows.content.getChild(foc[0])
    if row = invalid then return
    it = row.getChild(foc[1])
    if it = invalid then return
    if it.HasField("itemKind") and it.itemKind = "cast"
        line = it.actorName
        if it.HasField("characterName") and it.characterName <> invalid and it.characterName <> ""
            line = line + "  —  as " + it.characterName
        end if
        m.detailStatus.text = TriboonFormatText(line)
    else if it.HasField("rawTitle") and it.rawTitle <> invalid
        yrTxt = ""
        if it.HasField("year") and it.year > 0 then yrTxt = " (" + it.year.ToStr() + ")"
        m.detailStatus.text = TriboonFormatText(it.rawTitle.ToStr() + yrTxt) + "  •  Press OK to open"
    end if
end sub

sub onDetailExtraSelected()
    if m.activeView <> "detail" or m.personView.visible then return
    if m.detailExtraRows = invalid or m.detailExtraRows.content = invalid then return
    sel = m.detailExtraRows.rowItemSelected
    if sel = invalid or sel.Count() < 2 then return
    row = m.detailExtraRows.content.getChild(sel[0])
    if row = invalid then return
    it = row.getChild(sel[1])
    if it = invalid then return
    if it.HasField("itemKind") and it.itemKind = "cast"
        if it.personId > 0 then openPerson(it, sel)
    else if it.HasField("itemKind") and it.itemKind = "tmdb"
        markListSelectionGuard()
        rawT = it.title
        if it.HasField("rawTitle") and it.rawTitle <> invalid and it.rawTitle <> "" then rawT = it.rawTitle.ToStr()
        openTmdbDetail(it, rawT)
    end if
end sub

function personWorkDate(dt as Dynamic, iso as Object) as String
    unknown = "0000-00-00"
    if dt = invalid then return unknown
    stamp = dt.ToStr().Trim()
    if not iso.IsMatch(stamp) then return unknown
    yr = Int(Val(Left(stamp, 4)))
    if yr = 0 then return unknown
    if Len(stamp) = 4 then return stamp + "-00-00"
    if Len(stamp) = 7 then return stamp + "-00"
    mo = Int(Val(Mid(stamp, 6, 2)))
    days = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    if yr mod 4 = 0 and (yr mod 100 <> 0 or yr mod 400 = 0) then days[2] = 29
    if Int(Val(Right(stamp, 2))) > days[mo] then return unknown
    return stamp
end function

' Sort distinct ISO dates, not individual credits. Each bucket preserves TMDB's
' order for ties. The shared grid appender deduplicates by type and id afterwards.
function personWorksNewestFirst(credits as Object) as Object
    dates = []
    buckets = {}
    iso = CreateObject("roRegex", "^[0-9]{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12][0-9]|3[01]))?)?$", "")
    for each work in credits
        if type(work) <> "roAssociativeArray" then continue for
        if work.media_type <> "movie" and work.media_type <> "tv" then continue for
        if work.id = invalid or work.adult = true then continue for
        if (work.poster_path = invalid or work.poster_path = "") and (work.backdrop_path = invalid or work.backdrop_path = "") then continue for
        dt = work.release_date
        if work.media_type = "tv" then dt = work.first_air_date
        stamp = personWorkDate(dt, iso)
        ' Use the same date for the focused title and year as for ordering.
        work.release_date = stamp
        if not buckets.DoesExist(stamp)
            dates.Push(stamp)
            buckets[stamp] = []
        end if
        buckets[stamp].Push(work)
    end for
    dates.Sort()
    works = []
    for i = dates.Count() - 1 to 0 step -1
        works.Append(buckets[dates[i]])
    end for
    return works
end function

sub clearPerson()
    if m.person = invalid then return
    cancelApiTask("tmdb_person")
    m.person = invalid
    m.personView.visible = false
    m.personGrid.content = invalid
    m.personPhoto.uri = ""
end sub

sub openPerson(actor as Object, selection as Object)
    clearPerson()
    m.person = { id: actor.personId, selection: selection, origin: invalid, works: [], cursor: 0, seen: {} }
    m.top.findNode("personName").text = actor.title
    m.personPhoto.uri = actor.HDPosterUrl
    if m.personPhoto.uri = "" then m.personPhoto.uri = "pkg:/images/ui/triboon-mark.png"
    m.personStatus.text = "Loading titles..."
    m.personView.visible = true
    m.personView.setFocus(true)
    apiRequest("tmdb_person", "GET", "/api/tmdb/person/" + actor.personId.ToStr() + "?append_to_response=combined_credits", invalid, true, 12)
end sub

sub closePerson()
    selection = m.person.selection
    clearPerson()
    m.episodeRows.visible = false
    m.detailExtraRows.visible = true
    m.detailExtraRows.jumpToRowItem = selection
    m.detailExtraRows.setFocus(true)
    onDetailExtraFocused()
end sub

sub handleTmdbPerson(res as Object)
    if m.activeView <> "detail" or m.person = invalid or not m.personView.visible then return
    if not res.ok or res.data = invalid or res.data.id <> m.person.id
        m.personStatus.text = "Could not load titles. Press Back to return to the cast."
        return
    end if
    m.personStatus.text = "No titles available. Press Back to return to the cast."
    if res.data.combined_credits = invalid or type(res.data.combined_credits.cast) <> "roArray" then return
    m.person.works = personWorksNewestFirst(res.data.combined_credits.cast)
    grid = CreateObject("roSGNode", "ContentNode")
    appendPersonBatch(grid)
    if grid.getChildCount() = 0 then return
    m.personGrid.content = grid
    m.personGrid.jumpToItem = 0
    m.personGrid.setFocus(true)
    onPersonWorkFocused()
end sub

' Avoid creating hundreds of SceneGraph nodes up front for prolific actors.
sub appendPersonBatch(grid as Object)
    target = grid.getChildCount() + 56
    while m.person.cursor < m.person.works.Count() and grid.getChildCount() < target
        idx = m.person.cursor
        work = m.person.works[idx]
        m.person.works[idx] = invalid
        m.person.cursor = idx + 1
        if work.poster_path = invalid or work.poster_path = "" then work.poster_path = work.backdrop_path
        appendTmdbItemToParent(grid, work, "", "all", m.person.seen)
    end while
end sub

sub onPersonWorkFocused()
    if m.person = invalid or not m.personView.visible or m.personGrid.content = invalid then return
    idx = m.personGrid.itemFocused
    grid = m.personGrid.content
    if idx < 0 or idx >= grid.getChildCount() then return
    work = grid.getChild(idx)
    info = "Movie"
    if work.mediaType = "tv" then info = "TV series"
    if work.year > 0 then info = info + "   •   " + work.year.ToStr()
    m.personStatus.text = info + "   •   " + work.title
    if idx + 14 >= grid.getChildCount() and m.person.cursor < m.person.works.Count() then appendPersonBatch(grid)
end sub

sub onPersonWorkSelected()
    if m.activeView <> "detail" or m.person = invalid or not m.personView.visible or m.personGrid.content = invalid then return
    idx = m.personGrid.itemSelected
    work = m.personGrid.content.getChild(idx)
    if work = invalid then return
    ' Retain one origin only. Exploring another actor replaces it instead of
    ' growing an unbounded chain of detail, season and cast nodes.
    m.person.origin = {
        context: m.detailContext, poster: m.detailPoster.uri, extras: m.detailExtraRows.content,
        seasons: m.seasonTabs.content, episodes: m.episodeRows.content, workIndex: idx,
        badges: [m.detailBadgeLabels[0].text, m.detailBadgeLabels[1].text, m.detailBadgeLabels[2].text]
    }
    m.personView.visible = false
    markListSelectionGuard()
    openTmdbDetail(work, work.rawTitle)
end sub

sub returnToPerson()
    clearDetailRequests()
    saved = m.person.origin
    m.person.origin = invalid
    m.detailContext = saved.context
    m.detailTitle.text = TriboonFormatText(saved.context.title)
    m.detailPoster.uri = saved.poster
    m.detailBackdrop.uri = saved.context.backdropUrl
    setBadges(m.detailBadgeGroups, m.detailBadgeLabels, saved.badges)
    setFormattedDescription(m.detailOverview, saved.context.overview, 50, 4)
    m.seasonTabs.content = saved.seasons
    m.seasonTabs.visible = (saved.seasons <> invalid)
    m.episodeRows.content = saved.episodes
    m.episodeRows.visible = false
    m.detailHasExtras = true
    m.detailExtraRows.content = saved.extras
    m.detailExtraRows.translation = [82, 492]
    if saved.seasons <> invalid
        m.seasonTabs.jumpToRowItem = [0, saved.context.activeSeasonIdx]
        m.detailExtraRows.translation = [82, 562]
    end if
    refreshDetailActionBar()
    m.personView.visible = true
    m.personGrid.jumpToItem = saved.workIndex
    m.personGrid.setFocus(true)
    onPersonWorkFocused()
end sub

sub toggleDetailWatchlist()
    wk = detailWatchlistKey()
    if wk = "" or m.detailContext = invalid then return
    wantOn = not m.watchlistMap.DoesExist(wk)
    meta = { title: m.detailContext.title, year: m.detailContext.year, overview: m.detailContext.overview }
    if m.detailContext.kind = "tmdb"
        meta.type = m.detailContext.mediaType
        meta.tmdbId = m.detailContext.tmdbId
        meta.poster = m.detailContext.posterPath
        meta.backdrop = m.detailContext.backdropUrl
        if m.detailContext.backdropPath <> invalid and m.detailContext.backdropPath <> "" then meta.backdrop = m.detailContext.backdropPath
    else if m.detailContext.kind = "local_movie"
        meta.type = "movie"
        meta.libId = m.detailContext.libId
        meta.idx = m.detailContext.localIdx
        meta.poster = m.detailContext.posterUrl
        meta.backdrop = m.detailContext.backdropUrl
    else if m.detailContext.kind = "local_show"
        meta.type = "tv"
        meta.libId = m.detailContext.libId
        meta.idx = m.detailContext.showIdx
        meta.poster = m.detailContext.posterUrl
        meta.backdrop = m.detailContext.backdropUrl
    end if
    apiRequest("watchlist_toggle", "POST", "/api/watchlist", { key: wk, on: wantOn, meta: meta }, true, 10)
end sub

sub startTrailerPlayback()
    if m.detailContext = invalid or m.detailContext.trailer = invalid then return
    tr = m.detailContext.trailer
    m.playSeq = m.playSeq + 1
    m.activePlaySeq = m.playSeq
    m.detailStatus.text = "Loading trailer..."
    m.playContext = { kind: "trailer", title: m.detailContext.title + " — Trailer", watchKey: "", startSec: 0, hlsOffsetSec: 0, originView: "detail", playSeq: m.playSeq }
    if tr.site = "vimeo"
        apiRequest("trailer_resolve_" + m.activePlaySeq.ToStr(), "GET", "/api/trailer/vimeo/" + tr.key.EncodeUriComponent(), invalid, true, 15)
    else
        apiRequest("trailer_resolve_" + m.activePlaySeq.ToStr(), "GET", "/api/trailer/" + tr.key.EncodeUriComponent(), invalid, true, 15)
    end if
end sub

sub handleTrailerResolve(tag as String, res as Object)
    if tag <> "trailer_resolve" and tag <> ("trailer_resolve_" + m.activePlaySeq.ToStr()) then return
    if m.playContext = invalid or m.playContext.kind <> "trailer" or m.playContext.playSeq <> m.activePlaySeq then return
    if not res.ok or res.data = invalid or res.data.streamUrl = invalid or res.data.streamUrl.ToStr() = ""
        m.detailStatus.text = "Trailer unavailable right now."
        return
    end if
    m.detailStatus.text = ""
    tUrl = TriboonResolveUrl(m.serverUrl, res.data.streamUrl)
    startNativeVideo(tUrl, "mp4", m.playContext.title, false, 0)
end sub

sub handleTmdbDetail(res as Object)
    if (m.activeView <> "detail" and m.activeView <> "player") or m.detailContext = invalid or m.detailContext.kind <> "tmdb" or not res.ok or res.data = invalid then return
    d = res.data
    if d.id <> invalid and m.detailContext.tmdbId <> invalid and Int(Val(d.id.ToStr())) <> m.detailContext.tmdbId then return
    if d.overview <> invalid and d.overview.ToStr() <> ""
        m.detailContext.overview = d.overview.ToStr()
        setFormattedDescription(m.detailOverview, d.overview.ToStr(), 50, 4)
    end if
    if d.backdrop_path <> invalid and d.backdrop_path.ToStr() <> ""
        m.detailContext.backdropPath = d.backdrop_path.ToStr()
        if m.detailContext.backdropUrl = invalid or m.detailContext.backdropUrl = ""
            m.detailContext.backdropUrl = TriboonTmdbImage(d.backdrop_path, backdropImgSize())
            m.detailBackdrop.uri = m.detailContext.backdropUrl
        end if
    end if
    m.detailContext.trailer = TriboonPickBestTrailer(d.videos)
    buildDetailExtraRows(d)
    if m.detailContext.mediaType = "movie"
        cs = TriboonMovieComingSoonInfo(d)
        if cs.comingSoon
            m.detailContext.isComingSoon = true
            m.detailContext.comingSoonLabel = cs.label
            csBadges = ["COMING SOON"]
            if m.detailContext.year > 0 then csBadges.Push(m.detailContext.year.ToStr())
            csBadges.Push("MOVIE")
            setBadges(m.detailBadgeGroups, m.detailBadgeLabels, csBadges)
            m.detailStatus.text = cs.label + " — not yet available to stream."
        end if
        refreshDetailActionBar()
    else if m.detailContext.mediaType = "tv" and d.seasons <> invalid and type(d.seasons) = "roArray"
        validSeasons = []
        seasonLabels = []
        seasonEpCounts = []
        for each s in d.seasons
            if s.season_number <> invalid and Int(Val(s.season_number.ToStr())) >= 1
                sn = Int(Val(s.season_number.ToStr()))
                validSeasons.Push(sn)
                seasonLabels.Push("Season " + sn.ToStr())
                epCnt = 0
                if s.episode_count <> invalid then epCnt = Int(Val(s.episode_count.ToStr()))
                seasonEpCounts.Push(epCnt)
            end if
        end for
        if validSeasons.Count() = 0
            validSeasons.Push(1)
            seasonLabels.Push("Season 1")
            seasonEpCounts.Push(0)
        end if
        m.detailContext.seasons = validSeasons
        m.detailContext.seasonEpCounts = seasonEpCounts
        firstSeason = validSeasons[0]
        m.detailContext.activeSeason = firstSeason
        m.detailContext.activeSeasonIdx = 0
        populateSeasonTabs(seasonLabels, 0, seasonEpCounts)
        updateTmdbTvButtons()
        apiRequest("tmdb_season", "GET", "/api/tmdb/tv/" + m.detailContext.tmdbId.ToStr() + "/season/" + firstSeason.ToStr(), invalid, true, 12)
    else
        refreshDetailActionBar()
    end if
end sub

sub populateSeasonTabs(labels as Object, activeIdx as Integer, epCounts = invalid as Dynamic)
    if m.seasonTabs = invalid then return
    if labels = invalid or labels.Count() = 0
        m.seasonTabs.visible = false
        m.seasonTabs.content = invalid
        if m.detailExtraRows <> invalid then m.detailExtraRows.translation = [82, 492]
        return
    end if
    root = CreateObject("roSGNode", "ContentNode")
    row = root.createChild("ContentNode")
    for i = 0 to labels.Count() - 1
        nd = row.createChild("ContentNode")
        nd.title = TriboonFormatText(labels[i])
        ec = 0
        if epCounts <> invalid and i < epCounts.Count() then ec = epCounts[i]
        nd.addFields({
            seasonIdx: i,
            epCount: ec,
            isSelected: (i = activeIdx)
        })
    end for
    m.seasonTabs.content = root
    m.seasonTabs.visible = true
    m.seasonTabs.jumpToRowItem = [0, activeIdx]
    if m.detailExtraRows <> invalid then m.detailExtraRows.translation = [82, 562]
end sub

sub syncSeasonTabSelection(activeIdx as Integer)
    if m.seasonTabs = invalid or m.seasonTabs.content = invalid or m.seasonTabs.content.getChildCount() = 0 then return
    row = m.seasonTabs.content.getChild(0)
    if row = invalid then return
    for i = 0 to row.getChildCount() - 1
        nd = row.getChild(i)
        if nd <> invalid and nd.HasField("isSelected")
            nd.isSelected = (i = activeIdx)
        end if
    end for
end sub

sub selectSeasonByIndex(idx as Integer)
    if m.detailContext = invalid or m.detailContext.seasons = invalid then return
    if idx < 0 or idx >= m.detailContext.seasons.Count() then return
    if m.detailContext.kind = "local_show"
        m.detailContext.activeSeasonIdx = idx
        if m.detailContext.seasonFirstEps <> invalid and idx < m.detailContext.seasonFirstEps.Count()
            m.detailContext.firstEp = m.detailContext.seasonFirstEps[idx]
        end if
        syncSeasonTabSelection(idx)
        updateLocalShowButtons()
        if m.episodeRows <> invalid
            m.episodeRows.visible = true
            if m.detailExtraRows <> invalid then m.detailExtraRows.visible = false
            m.episodeRows.jumpToRowItem = [idx, 0]
        end if
        return
    end if
    picked = m.detailContext.seasons[idx]
    prevSeason = m.detailContext.activeSeason
    m.detailContext.activeSeason = picked
    m.detailContext.activeSeasonIdx = idx
    syncSeasonTabSelection(idx)
    if m.detailExtraRows <> invalid then m.detailExtraRows.visible = false
    if prevSeason <> picked or m.episodeRows.content = invalid or m.episodeRows.content.getChildCount() = 0
        m.detailContext.focusSeasonEpisodes = m.seasonTabs <> invalid and m.seasonTabs.isInFocusChain()
        if prevSeason = picked and m.pendingTasks.DoesExist("tmdb_season") then return
        cancelApiTask("sources_search")
        m.sourcePickCtx = invalid
        m.episodeRows.content = invalid
        m.episodeRows.visible = false
        m.detailStatus.text = "Loading Season " + picked.ToStr() + "..."
        apiRequest("tmdb_season", "GET", "/api/tmdb/tv/" + m.detailContext.tmdbId.ToStr() + "/season/" + picked.ToStr(), invalid, true, 12)
    else
        m.episodeRows.visible = true
    end if
    updateTmdbTvButtons()
end sub

sub onSeasonTabFocused()
    if m.seasonTabs = invalid or m.seasonTabs.content = invalid or m.seasonTabs.content.getChildCount() = 0 then return
    foc = m.seasonTabs.rowItemFocused
    if foc = invalid or foc.Count() < 2 then return
    col = foc[1]
    row = m.seasonTabs.content.getChild(0)
    if row = invalid or col < 0 or col >= row.getChildCount() then return
    nd = row.getChild(col)
    if nd = invalid then return
    lbl = nd.title
    if nd.HasField("epCount") and nd.epCount <> invalid and nd.epCount > 0
        lbl = lbl + " (" + nd.epCount.ToStr() + " Episodes)"
    end if
    m.detailStatus.text = lbl + "   •   Press OK or DOWN to browse episodes"
    if m.detailContext <> invalid and m.detailContext.kind = "local_show" and m.detailContext.activeSeasonIdx <> col
        selectSeasonByIndex(col)
    end if
end sub

sub onSeasonTabSelected()
    if m.seasonTabs = invalid then return
    sel = m.seasonTabs.rowItemSelected
    if sel = invalid or sel.Count() < 2 then return
    markListSelectionGuard()
    selectSeasonByIndex(sel[1])
    if m.episodeRows <> invalid and m.episodeRows.visible
        m.episodeRows.setFocus(true)
    end if
end sub

sub updateTmdbTvButtons()
    refreshDetailActionBar()
end sub

sub openSeasonPickerDialog()
    if m.detailContext = invalid or m.detailContext.seasons = invalid or m.detailContext.seasons.Count() < 2 then return
    dlg = CreateObject("roSGNode", "StandardMessageDialog")
    dlg.title = "Select Season"
    dlg.message = ["Choose a season for " + TriboonFormatText(m.detailContext.title)]
    btns = []
    for each sVal in m.detailContext.seasons
        if type(sVal) = "roString" or type(sVal) = "String"
            btns.Push(sVal)
        else
            btns.Push("Season " + sVal.ToStr())
        end if
    end for
    dlg.buttons = btns
    dlg.observeField("buttonSelected", "onSeasonDialogButton")
    m.top.dialog = dlg
end sub

sub onSeasonDialogButton()
    dlg = m.top.dialog
    if dlg = invalid then return
    idx = dlg.buttonSelected
    m.top.dialog = invalid
    if m.detailContext = invalid or m.detailContext.seasons = invalid then return
    if idx >= 0 and idx < m.detailContext.seasons.Count()
        selectSeasonByIndex(idx)
        if m.seasonTabs <> invalid and m.seasonTabs.visible
            m.seasonTabs.jumpToRowItem = [0, idx]
        end if
    end if
end sub

sub updateLocalShowButtons()
    refreshDetailActionBar()
end sub

sub handleTmdbSeason(res as Object)
    if (m.activeView <> "detail" and m.activeView <> "player") or m.detailContext = invalid or m.detailContext.kind <> "tmdb" or m.detailContext.mediaType <> "tv" then return
    if not res.ok or res.data = invalid or res.data.episodes = invalid
        m.detailStatus.text = "Unable to load episodes. Select the season to retry."
        return
    end if
    seaNum = 1
    if m.detailContext.activeSeason <> invalid then seaNum = Int(Val(m.detailContext.activeSeason.ToStr()))
    if res.data.season_number <> invalid and Int(Val(res.data.season_number.ToStr())) <> seaNum then return
    root = CreateObject("roSGNode", "ContentNode")
    row = root.createChild("ContentNode")
    row.title = "Season " + seaNum.ToStr() + " (" + res.data.episodes.Count().ToStr() + " Episodes)"
    ' Episode cards are 16:9. A portrait cover loses the faces and title.
    fbPoster = ""
    if m.detailContext.backdropUrl <> invalid and m.detailContext.backdropUrl <> ""
        fbPoster = m.detailContext.backdropUrl
    else if m.detailContext.posterPath <> invalid and m.detailContext.posterPath.ToStr() <> ""
        fbPoster = TriboonTmdbImage(m.detailContext.posterPath, "w342")
    end if
    for each ep in res.data.episodes
        if ep = invalid or ep.episode_number = invalid then continue for
        if ep.season_number <> invalid and Int(Val(ep.season_number.ToStr())) <> seaNum then continue for
        n = row.createChild("ContentNode")
        epNum = Int(Val(ep.episode_number.ToStr()))
        epRaw = "Episode " + epNum.ToStr()
        if ep.name <> invalid and ep.name.ToStr() <> "" then epRaw = "E" + epNum.ToStr() + " • " + ep.name.ToStr()
        n.title = TriboonFormatParagraph(epRaw, 30, 2)
        if ep.still_path <> invalid and ep.still_path.ToStr() <> ""
            n.HDPosterUrl = TriboonTmdbImage(ep.still_path, "w500")
        else if fbPoster <> ""
            n.HDPosterUrl = fbPoster
        end if
        epOv = ""
        if ep.overview <> invalid then epOv = ep.overview.ToStr()
        epKey = "tmdb:tv:" + m.detailContext.tmdbId.ToStr() + ":s" + seaNum.ToStr() + "e" + epNum.ToStr()
        n.addFields({
            epKind: "tmdb_ep",
            rawTitle: epRaw,
            seasonNum: seaNum,
            episodeNum: epNum,
            epTitle: ep.name,
            epOverview: epOv,
            watchKey: epKey,
            isWatched: m.watchedMap.DoesExist(epKey),
            fallbackPosterUrl: fbPoster,
            progress: 0.0
        })
    end for
    if row.getChildCount() = 0
        m.detailStatus.text = "No episodes listed for this season."
        return
    end if
    m.episodeRows.content = root
    m.episodeRows.visible = true
    refreshDetailActionBar()
    m.detailStatus.text = "Press DOWN to choose an episode"
    if m.detailContext.focusSeasonEpisodes = true and m.activeView = "detail" and m.seasonTabs <> invalid and m.seasonTabs.isInFocusChain()
        foc = m.seasonTabs.rowItemFocused
        if foc <> invalid and foc.Count() > 1 and foc[1] = m.detailContext.activeSeasonIdx then m.episodeRows.setFocus(true)
    end if
end sub

sub openLocalMovieDetail(item as Object, rawTitle as String)
    clearDetailRequests()
    wk = ""
    if item.HasField("watchKey") and item.watchKey <> invalid then wk = item.watchKey.ToStr()
    locTmdb = 0
    if item.HasField("tmdbId") and item.tmdbId <> invalid then locTmdb = Int(Val(item.tmdbId.ToStr()))
    locLibName = "Library"
    if item.HasField("libName") and item.libName <> invalid and item.libName.ToStr() <> "" then locLibName = item.libName.ToStr()
    locOv = ""
    if item.HasField("overview") and item.overview <> invalid then locOv = item.overview.ToStr().Trim()
    m.detailContext = {
        kind: "local_movie",
        libId: item.libId,
        libName: locLibName,
        localIdx: Int(Val(item.localIdx.ToStr())),
        tmdbId: locTmdb,
        watchKey: wk,
        title: rawTitle,
        year: Int(Val(item.year.ToStr())),
        overview: locOv,
        posterUrl: item.HDPosterUrl,
        backdropUrl: item.backdropUrl
    }
    m.detailTitle.text = TriboonFormatText(rawTitle)
    lmBadges = ["LIBRARY"]
    if item.year <> invalid and item.year > 0 then lmBadges.Push(item.year.ToStr())
    lmBadges.Push("MOVIE")
    setBadges(m.detailBadgeGroups, m.detailBadgeLabels, lmBadges)
    if locOv <> ""
        setFormattedDescription(m.detailOverview, locOv, 50, 4)
    else
        setFormattedDescription(m.detailOverview, locLibName + "  •  Ready to play from your local library.", 50, 4)
    end if
    m.detailPoster.uri = item.HDPosterUrl
    m.detailBackdrop.uri = item.backdropUrl
    m.detailStatus.text = ""
    if m.seasonTabs <> invalid
        m.seasonTabs.visible = false
        m.seasonTabs.content = invalid
    end if
    m.episodeRows.visible = false
    if m.detailExtraRows <> invalid
        m.detailExtraRows.translation = [82, 492]
        m.detailExtraRows.visible = false
    end if
    m.detailHasExtras = false
    refreshDetailActionBar()
    showView("detail")
    if locTmdb > 0 and (locOv = "" or item.backdropUrl = invalid or item.backdropUrl = "")
        apiRequest("local_tmdb_detail", "GET", "/api/tmdb/movie/" + locTmdb.ToStr(), invalid, true, 10)
    end if
end sub

sub openLocalShowDetail(item as Object, rawTitle as String)
    clearDetailRequests()
    locTmdb = 0
    if item.HasField("tmdbId") and item.tmdbId <> invalid then locTmdb = Int(Val(item.tmdbId.ToStr()))
    locLibName = "Library"
    if item.HasField("libName") and item.libName <> invalid and item.libName.ToStr() <> "" then locLibName = item.libName.ToStr()
    locOv = ""
    if item.HasField("overview") and item.overview <> invalid then locOv = item.overview.ToStr().Trim()
    m.detailContext = {
        kind: "local_show",
        libId: item.libId,
        libName: locLibName,
        showIdx: Int(Val(item.localIdx.ToStr())),
        episodeOffset: 0,
        episodeItems: [],
        tmdbId: locTmdb,
        title: rawTitle,
        year: Int(Val(item.year.ToStr())),
        overview: locOv,
        posterUrl: item.HDPosterUrl,
        backdropUrl: item.backdropUrl,
        firstEp: invalid
    }
    m.detailTitle.text = TriboonFormatText(rawTitle)
    lsBadges = ["LIBRARY"]
    if item.year <> invalid and item.year > 0 then lsBadges.Push(item.year.ToStr())
    lsBadges.Push("SERIES")
    setBadges(m.detailBadgeGroups, m.detailBadgeLabels, lsBadges)
    if locOv <> ""
        setFormattedDescription(m.detailOverview, locOv, 50, 4)
    else
        setFormattedDescription(m.detailOverview, locLibName + "  •  Choose an episode below to play.", 50, 4)
    end if
    m.detailPoster.uri = item.HDPosterUrl
    m.detailBackdrop.uri = item.backdropUrl
    m.detailStatus.text = "Loading episodes..."
    if m.seasonTabs <> invalid
        m.seasonTabs.visible = false
        m.seasonTabs.content = invalid
    end if
    m.episodeRows.visible = false
    if m.detailExtraRows <> invalid
        m.detailExtraRows.translation = [82, 492]
        m.detailExtraRows.visible = false
    end if
    m.detailHasExtras = false
    refreshDetailActionBar()
    showView("detail")
    requestLocalEpisodePage()
    if locTmdb > 0 and (locOv = "" or item.backdropUrl = invalid or item.backdropUrl = "")
        apiRequest("local_tmdb_detail", "GET", "/api/tmdb/tv/" + locTmdb.ToStr(), invalid, true, 10)
    end if
end sub

sub handleLocalTmdbDetail(res as Object)
    if (m.activeView <> "detail" and m.activeView <> "player") or m.detailContext = invalid or not res.ok or res.data = invalid then return
    if m.detailContext.kind <> "local_movie" and m.detailContext.kind <> "local_show" then return
    d = res.data
    if d.overview <> invalid and d.overview.ToStr().Trim() <> ""
        m.detailContext.overview = d.overview.ToStr().Trim()
        setFormattedDescription(m.detailOverview, m.detailContext.overview, 50, 4)
    end if
    if d.backdrop_path <> invalid and d.backdrop_path.ToStr() <> ""
        if m.detailContext.backdropUrl = invalid or m.detailContext.backdropUrl = ""
            m.detailContext.backdropUrl = TriboonTmdbImage(d.backdrop_path, backdropImgSize())
            m.detailBackdrop.uri = m.detailContext.backdropUrl
        end if
    end if
    if d.vote_average <> invalid and Val(d.vote_average.ToStr()) > 0
        b = [Left(Val(d.vote_average.ToStr()).ToStr(), 3) + " / 10"]
        if m.detailContext.year > 0 then b.Push(m.detailContext.year.ToStr())
        if m.detailContext.kind = "local_show" then b.Push("SERIES") else b.Push("MOVIE")
        setBadges(m.detailBadgeGroups, m.detailBadgeLabels, b)
    end if
end sub

sub requestLocalEpisodePage()
    path = "/api/libraries/" + m.detailContext.libId + "/items?showIdx=" + m.detailContext.showIdx.ToStr()
    apiRequest("local_show_eps", "GET", path + "&limit=200&offset=" + m.detailContext.episodeOffset.ToStr(), invalid, true, 15)
end sub

sub handleLocalShowEpisodes(res as Object)
    if (m.activeView <> "detail" and m.activeView <> "player") or m.detailContext = invalid or m.detailContext.kind <> "local_show" then return
    if not res.ok or res.data = invalid or res.data.items = invalid
        m.detailContext.episodeItems = invalid
        m.detailStatus.text = "Unable to load episodes. Reopen this series to try again."
        return
    end if
    pageStart = 0
    if res.data.offset <> invalid then pageStart = Int(Val(res.data.offset.ToStr()))
    if pageStart <> m.detailContext.episodeOffset or m.detailContext.episodeItems = invalid then return
    if res.data.show <> invalid
        sh = res.data.show
        if sh.overview <> invalid and sh.overview.ToStr().Trim() <> "" and (m.detailContext.overview = invalid or m.detailContext.overview = "")
            m.detailContext.overview = sh.overview.ToStr().Trim()
            setFormattedDescription(m.detailOverview, m.detailContext.overview, 50, 4)
        end if
        if sh.backdrop <> invalid and sh.backdrop.ToStr() <> "" and (m.detailContext.backdropUrl = invalid or m.detailContext.backdropUrl = "")
            m.detailContext.backdropUrl = TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(sh.backdrop, backdropImgSize()))
            m.detailBackdrop.uri = m.detailContext.backdropUrl
        end if
    end if
    m.detailContext.episodeItems.Append(res.data.items)
    ' A profile can hide entries on a page. Use the server's page width,
    ' including for an empty filtered page, rather than the visible count.
    pageWidth = 200
    if res.data.limit <> invalid then pageWidth = Int(Val(res.data.limit.ToStr()))
    if res.data.hasMore = true and pageWidth > 0 and pageWidth <= 200
        m.detailContext.episodeOffset = pageStart + pageWidth
        requestLocalEpisodePage()
        return
    end if
    items = m.detailContext.episodeItems
    m.detailContext.episodeItems = invalid
    if items.Count() = 0
        m.detailStatus.text = "No playable episodes found for this series."
        return
    end if

    ' Group episodes by season number when present
    seasonBuckets = {}
    seasonOrder = []
    firstEp = invalid
    for each ep in items
        if firstEp = invalid then firstEp = ep
        sKey = "Episodes"
        if ep.s <> invalid and Int(Val(ep.s.ToStr())) > 0
            sKey = "Season " + Int(Val(ep.s.ToStr())).ToStr()
        end if
        if not seasonBuckets.DoesExist(sKey)
            seasonBuckets[sKey] = []
            seasonOrder.Push(sKey)
        end if
        seasonBuckets[sKey].Push(ep)
    end for

    seasonFirstEps = []
    seasonCounts = []
    for each sKey in seasonOrder
        bList = seasonBuckets[sKey]
        seasonCounts.Push(bList.Count())
        if bList.Count() > 0 then seasonFirstEps.Push(bList[0]) else seasonFirstEps.Push(firstEp)
    end for

    m.detailContext.firstEp = firstEp
    m.detailContext.seasons = seasonOrder
    m.detailContext.seasonFirstEps = seasonFirstEps
    m.detailContext.activeSeasonIdx = 0
    populateSeasonTabs(seasonOrder, 0, seasonCounts)
    wideFallback = ""
    if m.detailContext.backdropUrl <> invalid then wideFallback = m.detailContext.backdropUrl
    if firstEp <> invalid and (m.detailContext.backdropUrl = invalid or m.detailContext.backdropUrl = "")
        firstStill = localEpisodeStillFor(firstEp)
        if firstStill <> ""
            m.detailContext.backdropUrl = firstStill
            m.detailBackdrop.uri = firstStill
        end if
    end if
    updateLocalShowButtons()

    root = CreateObject("roSGNode", "ContentNode")
    for each sKey in seasonOrder
        row = root.createChild("ContentNode")
        epList = seasonBuckets[sKey]
        row.title = sKey + " (" + epList.Count().ToStr() + ")"
        for each ep in epList
            n = row.createChild("ContentNode")
            epTitleRaw = TriboonCleanLocalEpisodeTitle(ep.title, m.detailContext.title, ep.e)
            lbl = "Episode"
            if ep.s <> invalid and ep.e <> invalid
                seTag = "S" + Int(Val(ep.s.ToStr())).ToStr() + "E" + Int(Val(ep.e.ToStr())).ToStr()
                if epTitleRaw <> ""
                    lbl = seTag + " • " + epTitleRaw
                else
                    lbl = seTag + " • Episode " + Int(Val(ep.e.ToStr())).ToStr()
                end if
            else if epTitleRaw <> ""
                lbl = epTitleRaw
            end if
            n.title = TriboonFormatParagraph(lbl, 30, 2)
            epImg = localEpisodeStillFor(ep, wideFallback)
            fbShowPoster = ""
            if m.detailContext.posterUrl <> invalid then fbShowPoster = m.detailContext.posterUrl
            if wideFallback <> "" then fbShowPoster = wideFallback
            if epImg = "" then epImg = fbShowPoster
            n.HDPosterUrl = epImg
            epWk = ""
            if ep.watchKey <> invalid and ep.watchKey.ToStr() <> ""
                epWk = ep.watchKey.ToStr()
            else
                epWk = "local:" + m.detailContext.libId + ":" + Int(Val(ep.idx.ToStr())).ToStr()
            end if
            epOv = ""
            if ep.overview <> invalid and ep.overview.ToStr() <> ""
                epOv = ep.overview.ToStr()
            else if ep.description <> invalid and ep.description.ToStr() <> ""
                epOv = ep.description.ToStr()
            end if
            n.addFields({
                epKind: "local_ep",
                rawTitle: lbl,
                libId: m.detailContext.libId,
                localIdx: Int(Val(ep.idx.ToStr())),
                watchKey: epWk,
                isWatched: (epWk <> "" and m.watchedMap.DoesExist(epWk)),
                epOverview: epOv,
                fallbackPosterUrl: fbShowPoster,
                progress: 0.0
            })
        end for
    end for
    m.episodeRows.content = root
    m.episodeRows.visible = true
    m.detailStatus.text = items.Count().ToStr() + " episodes — press DOWN to browse"
end sub

sub onEpisodeItemFocused()
    if m.episodeRows = invalid or m.episodeRows.content = invalid then return
    foc = m.episodeRows.rowItemFocused
    if foc = invalid or foc.Count() < 2 then return
    row = m.episodeRows.content.getChild(foc[0])
    if row = invalid then return
    ep = row.getChild(foc[1])
    if ep = invalid then return
    if m.detailContext <> invalid and m.detailContext.kind = "local_show" and m.detailContext.seasons <> invalid and foc[0] >= 0 and foc[0] < m.detailContext.seasons.Count()
        if m.detailContext.activeSeasonIdx <> foc[0]
            m.detailContext.activeSeasonIdx = foc[0]
            if m.detailContext.seasonFirstEps <> invalid and foc[0] < m.detailContext.seasonFirstEps.Count()
                m.detailContext.firstEp = m.detailContext.seasonFirstEps[foc[0]]
            end if
            syncSeasonTabSelection(foc[0])
            if m.seasonTabs <> invalid and m.seasonTabs.visible
                m.seasonTabs.jumpToRowItem = [0, foc[0]]
            end if
            updateLocalShowButtons()
        end if
    end if
    if ep.HasField("rawTitle") and ep.rawTitle <> invalid and ep.rawTitle.ToStr() <> ""
        m.detailStatus.text = TriboonFormatText(ep.rawTitle.ToStr())
    else
        m.detailStatus.text = ep.title
    end if
    if ep.HasField("watchKey") and detailIsUnreleased(ep.watchKey) then m.detailStatus.text = "Coming Soon — " + m.detailStatus.text
    if ep.HasField("epOverview") and ep.epOverview <> invalid and ep.epOverview.ToStr().Trim() <> ""
        setFormattedDescription(m.detailOverview, ep.epOverview.ToStr(), 50, 4)
    else if m.detailContext <> invalid and m.detailContext.overview <> invalid and m.detailContext.overview <> ""
        setFormattedDescription(m.detailOverview, m.detailContext.overview.ToStr(), 50, 4)
    end if
end sub

sub onDetailButtonIdx(idx as Integer)
    if m.detailContext = invalid then return
    actId = "play"
    if m.detailActions <> invalid and idx >= 0 and idx < m.detailActions.Count()
        actId = m.detailActions[idx].id
    end if

    if actId = "back"
        showView("browse")
        return
    else if actId = "season"
        openSeasonPickerDialog()
        return
    else if actId = "sources"
        openSourcesPicker()
        return
    else if actId = "watchlist"
        toggleDetailWatchlist()
        return
    else if actId = "watched"
        newW = not isCurrentDetailWatched()
        if m.detailContext.kind = "tmdb" and m.detailContext.mediaType = "movie" and m.detailContext.tmdbId <> invalid
            toggleWatchedDetail("tmdb:movie:" + m.detailContext.tmdbId.ToStr(), newW)
        else if m.detailContext.kind = "local_movie" and m.detailContext.watchKey <> invalid
            toggleWatchedDetail(m.detailContext.watchKey.ToStr(), newW)
        else
            rowIdx = 0
            if m.detailContext.kind = "local_show" and m.detailContext.activeSeasonIdx <> invalid
                rowIdx = m.detailContext.activeSeasonIdx
            end if
            toggleSeasonWatched(rowIdx, newW)
        end if
        return
    else if actId = "trailer"
        startTrailerPlayback()
        return
    else if actId = "quality"
        if m.qualityPref = 4
            m.qualityPref = 3
            TriboonRegWrite("quality_pref", "3")
            m.detailStatus.text = "Quality set to 1080p"
        else if m.rokuSupports4k
            m.qualityPref = 4
            TriboonRegWrite("quality_pref", "4")
            m.detailStatus.text = "Quality set to 4K UHD"
        else
            m.qualityPref = 3
            m.detailStatus.text = "This Roku display supports up to 1080p"
        end if
        refreshDetailActionBar()
        return
    end if

    if m.detailContext.kind = "local_show"
        ep = m.detailContext.firstEp
        if ep = invalid
            m.detailStatus.text = "Still loading episodes..."
            return
        end if
        epIdx = Int(Val(ep.idx.ToStr()))
        key = "local:" + m.detailContext.libId + ":" + epIdx.ToStr()
        if ep.watchKey <> invalid and ep.watchKey.ToStr() <> "" then key = ep.watchKey.ToStr()
        epTitle = m.detailContext.title
        if ep.title <> invalid and ep.title.ToStr() <> "" then epTitle = ep.title.ToStr()
        meta = {
            title: epTitle,
            showTitle: m.detailContext.title,
            type: "tv",
            libId: m.detailContext.libId,
            idx: epIdx,
            year: m.detailContext.year,
            poster: m.detailContext.posterUrl,
            backdrop: m.detailContext.backdropUrl,
            overview: m.detailContext.overview
        }
        if ep.s <> invalid then meta.season = Int(Val(ep.s.ToStr()))
        if ep.e <> invalid then meta.episode = Int(Val(ep.e.ToStr()))
        startLocalPlayback(m.detailContext.libId, epIdx, epTitle, key, titleStartSec(key), meta)
        if m.playContext <> invalid then m.playContext.episodeIndex = 0
        return
    end if

    if m.detailContext.kind = "local_movie"
        key = "local:" + m.detailContext.libId + ":" + m.detailContext.localIdx.ToStr()
        if m.detailContext.watchKey <> invalid and m.detailContext.watchKey <> "" then key = m.detailContext.watchKey
        meta = {
            title: m.detailContext.title,
            type: "movie",
            libId: m.detailContext.libId,
            idx: m.detailContext.localIdx,
            year: m.detailContext.year,
            poster: m.detailContext.posterUrl,
            backdrop: m.detailContext.backdropUrl,
            overview: m.detailContext.overview
        }
        startLocalPlayback(m.detailContext.libId, m.detailContext.localIdx, m.detailContext.title, key, titleStartSec(key), meta)
        return
    end if

    if m.detailContext.kind = "tmdb"
        seasonNum = invalid
        episodeNum = invalid
        key = "tmdb:" + m.detailContext.mediaType + ":" + m.detailContext.tmdbId.ToStr()
        if m.detailContext.mediaType = "tv"
            seasonNum = 1
            if m.detailContext.activeSeason <> invalid and m.detailContext.activeSeason >= 1
                seasonNum = Int(Val(m.detailContext.activeSeason.ToStr()))
            end if
            episodeNum = 1
            key = key + ":s" + seasonNum.ToStr() + "e1"
        end if
        meta = {
            title: m.detailContext.title,
            type: m.detailContext.mediaType,
            tmdbId: m.detailContext.tmdbId,
            year: m.detailContext.year,
            poster: m.detailContext.posterPath,
            backdrop: m.detailContext.backdropUrl,
            overview: m.detailContext.overview
        }
        if m.detailContext.backdropPath <> invalid and m.detailContext.backdropPath <> ""
            meta.backdrop = m.detailContext.backdropPath
        end if
        if seasonNum <> invalid then meta.season = seasonNum
        if episodeNum <> invalid then meta.episode = episodeNum
        startCatalogPlayback(m.detailContext.title, m.detailContext.mediaType, m.detailContext.year, m.detailContext.tmdbId, seasonNum, episodeNum, key, titleStartSec(key), meta)
        if m.detailContext.mediaType = "tv" and m.playContext <> invalid then m.playContext.episodeIndex = 0
    end if
end sub

sub playEpisodeNodeAt(rowIdx as Integer, epIdx as Integer)
    if m.episodeRows = invalid or m.episodeRows.content = invalid or rowIdx < 0 or rowIdx >= m.episodeRows.content.getChildCount() then return
    row = m.episodeRows.content.getChild(rowIdx)
    if row = invalid or epIdx < 0 or epIdx >= row.getChildCount() then return
    ep = row.getChild(epIdx)
    if ep = invalid then return

    rawEpTitle = ep.title
    if ep.HasField("rawTitle") and ep.rawTitle <> invalid and ep.rawTitle.ToStr() <> ""
        rawEpTitle = ep.rawTitle.ToStr()
    end if

    if ep.epKind = "local_ep"
        key = "local:" + ep.libId + ":" + ep.localIdx.ToStr()
        if ep.HasField("watchKey") and ep.watchKey <> invalid and ep.watchKey.ToStr() <> "" then key = ep.watchKey.ToStr()
        meta = {
            title: rawEpTitle,
            showTitle: m.detailContext.title,
            type: "tv",
            libId: ep.libId,
            idx: ep.localIdx,
            year: m.detailContext.year,
            poster: m.detailContext.posterUrl,
            backdrop: ep.HDPosterUrl,
            overview: m.detailContext.overview
        }
        startLocalPlayback(ep.libId, ep.localIdx, rawEpTitle, key, titleStartSec(key), meta)
        if m.playContext <> invalid
            m.playContext.episodeRowIndex = rowIdx
            m.playContext.episodeIndex = epIdx
        end if
    else if ep.epKind = "tmdb_ep"
        seaNum = Int(Val(ep.seasonNum.ToStr()))
        epNum = Int(Val(ep.episodeNum.ToStr()))
        key = "tmdb:tv:" + m.detailContext.tmdbId.ToStr() + ":s" + seaNum.ToStr() + "e" + epNum.ToStr()
        meta = {
            title: m.detailContext.title,
            episodeTitle: ep.epTitle,
            type: "tv",
            tmdbId: m.detailContext.tmdbId,
            year: m.detailContext.year,
            season: seaNum,
            episode: epNum,
            poster: m.detailContext.posterPath,
            backdrop: m.detailContext.backdropUrl,
            overview: m.detailContext.overview
        }
        if m.detailContext.backdropPath <> invalid and m.detailContext.backdropPath <> ""
            meta.backdrop = m.detailContext.backdropPath
        end if
        dispTitle = m.detailContext.title + " S" + seaNum.ToStr() + "E" + epNum.ToStr()
        startCatalogPlayback(m.detailContext.title, "tv", m.detailContext.year, m.detailContext.tmdbId, seaNum, epNum, key, titleStartSec(key), meta, dispTitle)
        if m.playContext <> invalid
            m.playContext.episodeRowIndex = rowIdx
            m.playContext.episodeIndex = epIdx
        end if
    end if
end sub

function getNextEpisodeNode() as Dynamic
    if m.playContext = invalid or m.playContext.kind <> "vod" then return invalid
    if m.playContext.episodeIndex = invalid then return invalid
    if m.episodeRows = invalid or m.episodeRows.content = invalid or m.episodeRows.content.getChildCount() = 0 then return invalid
    rIdx = 0
    if m.playContext.episodeRowIndex <> invalid then rIdx = m.playContext.episodeRowIndex
    if rIdx < 0 or rIdx >= m.episodeRows.content.getChildCount() then return invalid
    row = m.episodeRows.content.getChild(rIdx)
    if row = invalid then return invalid
    nxtIdx = m.playContext.episodeIndex + 1
    if nxtIdx < 0 or nxtIdx >= row.getChildCount() then return invalid
    nxt = row.getChild(nxtIdx)
    if nxt <> invalid and nxt.HasField("watchKey") and detailIsUnreleased(nxt.watchKey) then return invalid
    return nxt
end function

sub playNextEpisode()
    nxt = getNextEpisodeNode()
    if nxt = invalid
        m.playerStatus.text = "No next episode in this season"
        showPlayerHud()
        return
    end if
    rIdx = 0
    if m.playContext.episodeRowIndex <> invalid then rIdx = m.playContext.episodeRowIndex
    nxtIdx = m.playContext.episodeIndex + 1
    nxtTitle = nxt.title
    if nxt.HasField("rawTitle") and nxt.rawTitle <> invalid and nxt.rawTitle.ToStr() <> ""
        nxtTitle = nxt.rawTitle.ToStr()
    end if
    showPlaybackLoadingScreen(nxtTitle, "Loading next episode...", false)
    playEpisodeNodeAt(rIdx, nxtIdx)
end sub

sub onEpisodeItemSelected()
    sel = m.episodeRows.rowItemSelected
    if sel = invalid or sel.Count() < 2 then return
    markListSelectionGuard()
    playEpisodeNodeAt(sel[0], sel[1])
end sub

function resolveBackdropForPlayback(meta as Dynamic) as String
    if meta <> invalid
        if meta.backdrop <> invalid and meta.backdrop.ToStr() <> ""
            b = meta.backdrop.ToStr()
            if Left(b, 5) = "/api/" or Left(LCase(b), 4) = "http" then return TriboonResolveUrl(m.serverUrl, b)
            return TriboonResolveUrl(m.serverUrl, TriboonTmdbImage(b, backdropImgSize()))
        end if
        if meta.backdropUrl <> invalid and meta.backdropUrl.ToStr() <> ""
            return TriboonResolveUrl(m.serverUrl, meta.backdropUrl.ToStr())
        end if
        if meta.thumbUrl <> invalid and meta.thumbUrl.ToStr() <> ""
            return TriboonResolveUrl(m.serverUrl, meta.thumbUrl.ToStr())
        end if
    end if
    if m.detailContext <> invalid and m.detailContext.backdropUrl <> invalid and m.detailContext.backdropUrl.ToStr() <> ""
        return m.detailContext.backdropUrl.ToStr()
    end if
    if m.lastBackdropUrl <> invalid and m.lastBackdropUrl <> ""
        return m.lastBackdropUrl
    end if
    return ""
end function

sub showPlaybackSpinner(title as String, statusMsg as String, fullScreen as Boolean, backdropUrl = "" as String)
    if m.playerLoading = invalid then return
    if fullScreen
        if m.playerLoadingBg <> invalid
            if backdropUrl <> ""
                m.playerLoadingBg.uri = backdropUrl
                m.playerLoadingBg.visible = true
            else
                m.playerLoadingBg.uri = ""
                m.playerLoadingBg.visible = false
            end if
        end if
        if m.playerLoadingScrim <> invalid then m.playerLoadingScrim.visible = true
        if m.playerLoadingTitle <> invalid
            m.playerLoadingTitle.text = TriboonFormatText(title)
            m.playerLoadingTitle.visible = true
        end if
        if m.playerLoadingStatus <> invalid
            m.playerLoadingStatus.text = statusMsg
            m.playerLoadingStatus.visible = true
        end if
    else
        if m.playerLoadingBg <> invalid then m.playerLoadingBg.visible = false
        if m.playerLoadingScrim <> invalid then m.playerLoadingScrim.visible = false
        if m.playerLoadingTitle <> invalid then m.playerLoadingTitle.visible = false
        if m.playerLoadingStatus <> invalid then m.playerLoadingStatus.visible = false
    end if
    m.playerLoading.visible = true
    if m.playerSpinnerAnim <> invalid then m.playerSpinnerAnim.control = "start"
end sub

sub hidePlaybackSpinner()
    if m.playerSpinnerAnim <> invalid then m.playerSpinnerAnim.control = "stop"
    if m.playerLoadingBg <> invalid
        m.playerLoadingBg.uri = ""
        m.playerLoadingBg.visible = false
    end if
    if m.playerLoading <> invalid then m.playerLoading.visible = false
end sub

sub showPlaybackLoadingScreen(title as String, statusMsg as String, isLive as Boolean, backdropUrl = "" as String)
    cancelLiveBackup()
    cancelVodRecovery()
    releasePlaySession()
    m.videoHasPlayed = false
    m.videoSwitching = true
    m.videoPlayer.control = "stop"
    m.videoPlayer.content = invalid
    m.playerTitle.text = TriboonFormatText(title)
    m.playerStatus.text = statusMsg
    if m.playerLiveBadge <> invalid then m.playerLiveBadge.visible = isLive
    if m.playerEpgLine <> invalid then m.playerEpgLine.visible = isLive
    if m.playerScrubGroup <> invalid then m.playerScrubGroup.visible = not isLive
    if m.playerBarFill <> invalid then m.playerBarFill.width = 0
    if m.playerTimeElapsed <> invalid then m.playerTimeElapsed.text = "0:00"
    if m.playerTimeTotal <> invalid then m.playerTimeTotal.text = "0:00"
    m.hudBtnIdx = 2
    hidePlayerHud()
    showPlaybackSpinner(title, statusMsg, true, backdropUrl)
    showView("player")
end sub

function detailIsUnreleased(key as String) as Boolean
    if m.detailContext = invalid or m.detailContext.kind <> "tmdb" or m.detailContext.unreleasedKeys = invalid then return false
    return m.detailContext.unreleasedKeys.DoesExist(key)
end function

sub startCatalogPlayback(title as String, mType as String, yearVal as Dynamic, tmdbId as Integer, seasonVal as Dynamic, epVal as Dynamic, watchKey as String, startSec as Integer, meta as Object, displayTitle = "" as String, pickKey = "" as String)
    if m.activeView = "detail" and detailIsUnreleased(watchKey)
        m.detailStatus.text = "Coming Soon — not available to stream yet."
        return
    end if
    m.playSeq = m.playSeq + 1
    m.activePlaySeq = m.playSeq
    originView = m.activeView
    shownTitle = title
    if displayTitle <> "" then shownTitle = displayTitle
    m.detailStatus.text = "Finding best healthy stream..."
    if originView = "browse" then m.detailContext = invalid
    if originView = "browse" then m.browseStatus.text = "Finding best healthy stream..."
    loadMsg = "Finding best healthy stream..."
    if startSec > 15 then loadMsg = "Resuming at " + formatClockSec(startSec) + "..."
    showPlaybackLoadingScreen(shownTitle, loadMsg, false, resolveBackdropForPlayback(meta))
    m.playContext = { kind: "vod", title: shownTitle, watchKey: watchKey, startSec: startSec, hlsOffsetSec: 0, meta: meta, originView: originView, playSeq: m.playSeq, episodeIndex: invalid }
    body = {
        q: title,
        mediaType: mType,
        tmdbId: tmdbId,
        profileId: m.profileId,
        client: "roku",
        preferResolutionRank: m.qualityPref,
        maxResolutionRank: m.qualityPref,
        caps: TriboonRokuCaps()
    }
    if pickKey <> "" then body.pickKey = pickKey
    if yearVal <> invalid and Int(Val(yearVal.ToStr())) > 0 then body.year = Int(Val(yearVal.ToStr()))
    if seasonVal <> invalid then body.season = Int(Val(seasonVal.ToStr()))
    if epVal <> invalid then body.ep = Int(Val(epVal.ToStr()))
    apiRequest("play_vod_" + m.activePlaySeq.ToStr(), "POST", "/api/play", body, true, 60)
end sub

sub startLocalPlayback(libId as String, localIdx as Integer, title as String, watchKey as String, startSec as Integer, meta as Object)
    m.playSeq = m.playSeq + 1
    m.activePlaySeq = m.playSeq
    originView = m.activeView
    m.detailStatus.text = "Starting playback..."
    if originView = "browse"
        m.detailContext = invalid
        m.browseStatus.text = "Starting playback..."
    end if
    loadMsg = "Starting playback..."
    if startSec > 15 then loadMsg = "Resuming at " + formatClockSec(startSec) + "..."
    showPlaybackLoadingScreen(title, loadMsg, false, resolveBackdropForPlayback(meta))
    m.playContext = { kind: "vod", title: title, watchKey: watchKey, startSec: startSec, hlsOffsetSec: 0, meta: meta, originView: originView, playSeq: m.playSeq }
    body = { profileId: m.profileId, client: "roku", caps: TriboonRokuCaps() }
    apiRequest("play_vod_" + m.activePlaySeq.ToStr(), "POST", "/api/local/" + libId + "/" + localIdx.ToStr() + "/play", body, true, 30)
end sub

function friendlyRokuError(raw as Dynamic, fallback as String) as String
    isComingSoon = (m.detailContext <> invalid and m.detailContext.isComingSoon = true)
    csLabel = "Coming Soon"
    if m.detailContext <> invalid and m.detailContext.comingSoonLabel <> invalid and m.detailContext.comingSoonLabel <> ""
        csLabel = m.detailContext.comingSoonLabel
    end if
    if raw = invalid
        if isComingSoon then return csLabel + " — not available to stream yet."
        return fallback
    end if
    s = raw.ToStr().Trim()
    if s = ""
        if isComingSoon then return csLabel + " — not available to stream yet."
        return fallback
    end if
    lower = LCase(s)
    if Instr(1, lower, "all candidates failed") > 0 or Instr(1, lower, "no playable") > 0 or Instr(1, lower, "no healthy") > 0 or Instr(1, lower, "no results") > 0 or Instr(1, lower, "cinema copies") > 0 or Instr(1, lower, "coming soon") > 0
        if isComingSoon then return csLabel + " — not available to stream yet."
        return "Not available to stream right now."
    end if
    if Instr(1, lower, "timed out") > 0 or Instr(1, lower, "timeout") > 0 or Instr(1, lower, "could not connect") > 0 or Instr(1, lower, "network") > 0
        return "Could not reach the server. Check your connection."
    end if
    if Instr(1, lower, "http 502") > 0 or Instr(1, lower, "http 503") > 0 or Instr(1, lower, "http 504") > 0
        return "Server is temporarily unavailable. Try again."
    end if
    if Instr(1, lower, "http 401") > 0 or Instr(1, lower, "unauthorized") > 0
        return "Session expired. Please sign in again."
    end if
    if Len(s) > 120 then s = Left(s, 117) + "..."
    return s
end function

function currentVodCandidateLabel() as String
    if m.vodCandidates = invalid or m.vodCandidates.Count() = 0 then return "none"
    idx = m.vodCandidateIdx
    if idx < 0 or idx >= m.vodCandidates.Count() then idx = m.vodCandidates.Count() - 1
    cand = m.vodCandidates[idx]
    lbl = "stream"
    if cand <> invalid then lbl = TriboonVodCandidateLabel(cand.url, cand.streamFormat)
    return lbl + " (" + (idx + 1).ToStr() + "/" + m.vodCandidates.Count().ToStr() + ")"
end function

sub reportRokuPlaybackIssue(kind as String, detail as String)
    if m.serverUrl = "" or m.authToken = "" then return
    payload = {
        kind: kind,
        client: "roku",
        detail: detail
    }
    if m.playContext <> invalid
        if m.playContext.title <> invalid and m.playContext.title <> "" then payload.title = m.playContext.title
        if m.playContext.fileName <> invalid and m.playContext.fileName <> "" then payload.file = m.playContext.fileName
        if m.playContext.sessionId <> invalid and m.playContext.sessionId <> "" then payload.sessionId = m.playContext.sessionId
    end if
    if m.videoPlayer <> invalid and m.playContext <> invalid and m.playContext.kind = "vod"
        offSec = 0
        if m.playContext.hlsOffsetSec <> invalid then offSec = m.playContext.hlsOffsetSec
        curSec = Int(m.videoPlayer.position) + offSec
        if curSec > 0 then payload.at = formatClockSec(curSec)
    end if
    m.issueSeq = (m.issueSeq + 1) mod 8
    apiRequest("roku_issue_" + m.issueSeq.ToStr(), "POST", "/api/playback-issue", payload, true, 8)
end sub

sub handlePlayVodResponse(tag as String, res as Object)
    tagMatches = (tag = "play_vod" or tag = ("play_vod_" + m.activePlaySeq.ToStr()))
    if not tagMatches or m.playContext = invalid or m.playContext.kind <> "vod" or m.playContext.playSeq <> m.activePlaySeq
        if res.ok and res.data <> invalid and res.data.sessionId <> invalid and res.data.sessionId.ToStr() <> ""
            m.playStopSeq = (m.playStopSeq + 1) mod 16
            apiRequest("play_stop_" + m.playStopSeq.ToStr(), "POST", "/api/play/stop", { sessionId: res.data.sessionId.ToStr(), client: "roku" }, true, 8)
        end if
        return
    end if
    if not res.ok or res.data = invalid
        if res.status <> 401
            reportRokuPlaybackIssue("source", "api/play failed status=" + res.status.ToStr() + " err=" + res.error)
        end if
        errMsg = friendlyRokuError(res.error, "Playback could not start.")
        if m.activeView = "player"
            stopPlayerAndReturn()
        end if
        m.detailStatus.text = errMsg
        if m.activeView = "browse" then m.browseStatus.text = errMsg
        return
    end if
    if res.data.sessionId <> invalid and res.data.sessionId.ToStr() <> ""
        m.playContext.sessionId = res.data.sessionId.ToStr()
    end if
    if res.data.duration <> invalid and Val(res.data.duration.ToStr()) > 30
        m.playContext.durationSec = Val(res.data.duration.ToStr())
    end if
    if res.data.name <> invalid and res.data.name.ToStr() <> ""
        m.playContext.fileName = res.data.name.ToStr()
    else if res.data.candidate <> invalid and res.data.candidate.name <> invalid
        m.playContext.fileName = res.data.candidate.name.ToStr()
    end if
    startSec = 0
    if m.playContext <> invalid then startSec = m.playContext.startSec
    ' Only a fresh play of a shared episode file can use its chapter boundary.
    if startSec <= 0 and (m.playContext.startFraction = invalid or m.playContext.startFraction <= 0)
        if type(res.data.episodePart) = "roAssociativeArray" then m.playContext.episodePart = res.data.episodePart
    end if
    if startSec <= 0 and m.playContext <> invalid and m.playContext.startFraction <> invalid and m.playContext.startFraction > 0
        if res.data.duration <> invalid and Val(res.data.duration.ToStr()) > 30
            startSec = Int(Val(res.data.duration.ToStr()) * m.playContext.startFraction)
            m.playContext.startSec = startSec
            m.playContext.startFraction = 0.0
        end if
    end if
    allowHlsTs = true
    if m.serverSupportsHlsTs = false then allowHlsTs = false
    m.vodCandidates = TriboonOrderedVodStreams(m.serverUrl, res.data, startSec, allowHlsTs)
    m.vodCandidateIdx = 0
    if m.vodCandidates.Count() = 0
        reportRokuPlaybackIssue("source", "api/play returned no playable stream candidates")
        errMsg = friendlyRokuError("no playable", "This title isn't playable right now.")
        if m.activeView = "player"
            stopPlayerAndReturn()
        end if
        m.detailStatus.text = errMsg
        if m.activeView = "browse" then m.browseStatus.text = errMsg
        return
    end if
    m.detailStatus.text = ""
    m.browseStatus.text = ""
    m.playContext.subTracks = TriboonBuildSubtitleTracks(m.serverUrl, res.data, m.playContext.meta)
    m.playContext.mountId = ""
    if res.data.id <> invalid then m.playContext.mountId = res.data.id.ToStr()
    m.playContext.streamToken = ""
    if res.data.streamToken <> invalid then m.playContext.streamToken = res.data.streamToken.ToStr()
    m.playContext.subtitleBase = ""
    if res.data.subtitleBase <> invalid then m.playContext.subtitleBase = res.data.subtitleBase.ToStr()
    ' Defer /api/tracks (ffprobe) until playback starts so it does not compete with /api/hls (ffmpeg)
    ' for initial Usenet/disk reads during startup.
    m.playContext.tracksUrl = ""
    m.playContext.tracksFetched = false
    if res.data.tracksUrl <> invalid and res.data.tracksUrl.ToStr() <> ""
        m.playContext.tracksUrl = res.data.tracksUrl.ToStr()
    end if
    cand = m.vodCandidates[0]
    startNativeVideo(cand.url, cand.streamFormat, m.playContext.title, false, startSec)
end sub

sub handlePlayTracks(tag as String, res as Object)
    if m.playContext = invalid or not res.ok or res.data = invalid then return
    if tag <> "play_tracks" and tag <> ("play_tracks_" + m.activePlaySeq.ToStr()) then return
    if res.data.audio <> invalid and type(res.data.audio) = "roArray"
        aList = []
        aRel = 0
        for each tr in res.data.audio
            if tr <> invalid
                lbl = "Audio " + (aRel + 1).ToStr()
                if tr.label <> invalid and tr.label.ToStr() <> ""
                    lbl = tr.label.ToStr()
                else if tr.lang <> invalid and tr.lang.ToStr() <> ""
                    lbl = UCase(tr.lang.ToStr())
                    if tr.codec <> invalid and tr.codec.ToStr() <> "" then lbl = lbl + " (" + UCase(tr.codec.ToStr()) + ")"
                end if
                aList.Push({ rel: aRel, label: lbl })
                aRel = aRel + 1
            end if
        end for
        m.playContext.audioTracks = aList
    end if
    if res.data.duration <> invalid and Val(res.data.duration.ToStr()) > 30
        m.playContext.durationSec = Val(res.data.duration.ToStr())
    end if
    if res.data.skipSegments <> invalid and type(res.data.skipSegments) = "roArray"
        segs = []
        for each sg in res.data.skipSegments
            if sg <> invalid and sg.startSec <> invalid and sg.endSec <> invalid
                stVal = Val(sg.startSec.ToStr())
                enVal = Val(sg.endSec.ToStr())
                if stVal >= 0 and enVal > stVal
                    kStr = "intro"
                    if sg.kind <> invalid and sg.kind.ToStr() <> "" then kStr = LCase(sg.kind.ToStr())
                    segs.Push({ kind: kStr, startSec: stVal, endSec: enVal })
                    if segs.Count() >= 12 then exit for
                end if
            end if
        end for
        m.playerSkipSegments = segs
        m.playerSkipUsed = {}
        updatePlayerSkipPill()
    end if
    if m.playContext.subtitleBase <> invalid and m.playContext.subtitleBase <> "" and m.playContext.streamToken <> invalid and m.playContext.streamToken <> "" and res.data.subs <> invalid and type(res.data.subs) = "roArray"
        existing = m.playContext.subTracks
        if existing = invalid then existing = []
        seenBase = {}
        for each ex in existing
            if ex <> invalid
                exBase = ""
                if ex.TrackBaseUrl <> invalid and ex.TrackBaseUrl.ToStr() <> ""
                    exBase = ex.TrackBaseUrl.ToStr()
                else if ex.TrackName <> invalid
                    exBase = ex.TrackName.ToStr()
                end if
                if exBase <> "" then seenBase[exBase] = true
            end if
        end for
        tokEnc = m.playContext.streamToken.EncodeUriComponent()
        added = false
        for each s in res.data.subs
            if s <> invalid
                rawSubIdx = invalid
                if s.rel <> invalid
                    rawSubIdx = s.rel
                else if s.index <> invalid
                    rawSubIdx = s.index
                end if
                if rawSubIdx = invalid then continue for
                if s.text <> invalid and s.text = false then continue for
                codec = ""
                if s.codec <> invalid then codec = LCase(s.codec.ToStr())
                ' Skip bitmap PGS/VobSub/DVB tracks that cannot become SRT text captions
                if codec = "hdmv_pgs_subtitle" or codec = "dvd_subtitle" or codec = "pgssub" or codec = "dvb_subtitle" or codec = "xsub" then continue for
                subIdx = Int(Val(rawSubIdx.ToStr()))
                if subIdx < 0 then continue for
                langCode = "eng"
                lbl = "Embedded Subtitle"
                if s.lang <> invalid and s.lang.ToStr() <> ""
                    langCode = LCase(Left(s.lang.ToStr(), 3))
                    lbl = UCase(s.lang.ToStr()) + " (Embedded)"
                end if
                if s.title <> invalid and s.title.ToStr() <> "" then lbl = s.title.ToStr() + " (Embedded)"
                u = TriboonResolveUrl(m.serverUrl, m.playContext.subtitleBase + "/" + subIdx.ToStr() + "?t=" + tokEnc + "&format=srt")
                if not seenBase.DoesExist(u)
                    seenBase[u] = true
                    existing.Push({ Language: langCode, Description: lbl, TrackName: u, TrackBaseUrl: u })
                    added = true
                end if
            end if
        end for
        if added
            subOff = 0.0
            if m.playContext.hlsClockZeroBased = true and m.playContext.hlsOffsetSec <> invalid and m.playContext.hlsOffsetSec > 0
                subOff = m.playContext.hlsOffsetSec * 1.0
            end if
            rebasedSubs = applyRokuSubtitleOffsetSec(existing, subOff)
            m.playContext.subTracks = rebasedSubs
            ' Changing SubtitleTracks on the active ContentNode can close Roku's
            ' decoder while state still says playing. Offer late tracks in our
            ' picker and attach them only when binding a new stream.
        end if
    end if
    ' Perform percent-resume restart AFTER populating subTracks & skipSegments so neither is dropped.
    if m.playContext.startFraction <> invalid and m.playContext.startFraction > 0 and m.playContext.startSec <= 0
        if res.data.duration <> invalid and Val(res.data.duration.ToStr()) > 30
            targetSec = Int(Val(res.data.duration.ToStr()) * m.playContext.startFraction)
            m.playContext.startFraction = 0.0
            if targetSec > 15 and m.vodCandidates <> invalid and m.vodCandidateIdx >= 0 and m.vodCandidateIdx < m.vodCandidates.Count()
                savedSkips = m.playerSkipSegments
                m.playContext.startSec = targetSec
                cand = m.vodCandidates[m.vodCandidateIdx]
                candUrl = cand.url
                if Instr(1, candUrl, "/api/hls/") > 0 or Instr(1, candUrl, "/api/remux/") > 0 or Instr(1, candUrl, "/api/transcode/") > 0
                    candUrl = rewriteRokuUrlParam(candUrl, "start", targetSec.ToStr())
                end if
                startNativeVideo(candUrl, cand.streamFormat, m.playContext.title, false, targetSec, true)
                if savedSkips <> invalid and savedSkips.Count() > 0
                    m.playerSkipSegments = savedSkips
                    updatePlayerSkipPill()
                end if
                return
            end if
        end if
    end if
end sub

' Like the web player, follow a chapter near this part's share of the file, never a guessed timestamp.
' Wait for playback and the normal track probe first. A growing HLS playlist is not a full duration.
sub requestEpisodePartChapters()
    p = m.playContext
    if p = invalid or p.kind <> "vod" or p.playSeq <> m.activePlaySeq or m.activeView <> "player" then return
    if p.episodePart = invalid or p.partRequested = true or p.startSec > 0 then return
    if p.startFraction <> invalid and p.startFraction > 0 then return
    part = p.episodePart
    if part.index = invalid or part["of"] = invalid then return
    partIndex = Val(part.index.ToStr())
    partCount = Val(part["of"].ToStr())
    if partIndex <= 1 or partCount < partIndex or partCount > 6 or partIndex <> Int(partIndex) or partCount <> Int(partCount) then return
    p.partRequested = true
    if p.mountId = invalid or p.mountId = "" or p.durationSec = invalid or p.durationSec <= 0
        handleEpisodePartChapters("part_chapters_" + m.activePlaySeq.ToStr(), invalid)
        return
    end if
    apiRequest("part_chapters_" + m.activePlaySeq.ToStr(), "GET", "/api/audiobook/chapters/" + p.mountId.EncodeUriComponent(), invalid, true, 12)
end sub

function episodePartChapterSec(chapters as Dynamic, duration as Double, partIndex as Integer, partCount as Integer) as Integer
    if type(chapters) <> "roArray" or duration <= 0 or partIndex <= 1 or partCount < partIndex then return 0
    want = duration * (partIndex - 1) / partCount
    nearest = 0
    bestGap = duration
    for each chapter in chapters
        if type(chapter) <> "roAssociativeArray" or chapter.startMs = invalid then continue for
        sec = Val(chapter.startMs.ToStr()) / 1000.0
        gap = Abs(sec - want)
        if sec > 0 and sec < duration and gap <= duration * 0.15 and gap < bestGap
            nearest = Int(sec)
            bestGap = gap
        end if
    end for
    return nearest
end function

sub handleEpisodePartChapters(tag as String, res as Dynamic)
    p = m.playContext
    if tag <> ("part_chapters_" + m.activePlaySeq.ToStr()) or p = invalid or p.playSeq <> m.activePlaySeq then return
    if m.activeView <> "player" or p.kind <> "vod" or p.episodePart = invalid or p.startSec > 0 then return
    if p.startFraction <> invalid and p.startFraction > 0 then return
    part = p.episodePart
    p.episodePart = invalid
    if m.videoPlayer.state <> "playing" or m.vodCandidateIdx < 0 or m.vodCandidateIdx >= m.vodCandidates.Count() then return
    partIndex = Int(Val(part.index.ToStr()))
    partCount = Int(Val(part["of"].ToStr()))
    targetSec = 0
    if res <> invalid and res.ok and res.data <> invalid and p.durationSec <> invalid
        targetSec = episodePartChapterSec(res.data.chapters, p.durationSec, partIndex, partCount)
    end if
    if targetSec <= 0
        m.playerStatus.text = "This file holds Parts 1 to " + partCount.ToStr() + " together. Part " + partIndex.ToStr() + " starts later in the file."
        showPlayerHud()
        return
    end if
    p.startSec = targetSec
    p.partNotice = "Part " + partIndex.ToStr() + " of " + partCount.ToStr() + " starts at " + formatClockSec(targetSec)
    cand = m.vodCandidates[m.vodCandidateIdx]
    if Instr(1, cand.url, "/api/hls/") > 0 or Instr(1, cand.url, "/api/remux/") > 0 or Instr(1, cand.url, "/api/transcode/") > 0
        url = rewriteRokuUrlParam(cand.url, "start", targetSec.ToStr())
        startNativeVideo(url, cand.streamFormat, p.title, false, targetSec, true)
    else
        if m.rtlTrack <> invalid then m.rtlTrack.replayUntil = invalid
        m.videoPlayer.seek = targetSec
    end if
end sub

sub handleIptvEpg(tag as String, res as Object)
    if not res.ok or res.data = invalid then return
    if tag <> "iptv_epg_browse" and Left(tag, 9) = "iptv_epg_" and m.playContext <> invalid and m.playContext.kind = "livetv" and m.playContext.channelIdx <> invalid
        if Mid(tag, 10) <> m.playContext.channelIdx.ToStr() then return
    end if
    nowT = ""
    nowTm = ""
    nowD = ""
    nxtT = ""
    rawNxtT = ""
    nxtTm = ""
    if res.data.now <> invalid and type(res.data.now) = "roAssociativeArray" and res.data.now.title <> invalid
        nowT = TriboonFormatText(res.data.now.title.ToStr().Trim())
        if res.data.now.desc <> invalid then nowD = res.data.now.desc.ToStr().Trim()
        if res.data.now.start <> invalid and res.data.now.stop <> invalid
            nowTm = TriboonFormatClockMs(res.data.now.start) + " – " + TriboonFormatClockMs(res.data.now.stop)
        end if
    end if
    if res.data.next <> invalid and type(res.data.next) = "roAssociativeArray" and res.data.next.title <> invalid
        rawNxtT = res.data.next.title.ToStr().Trim()
        nxtT = TriboonFormatText(rawNxtT)
        if res.data.next.start <> invalid then nxtTm = "Up next • " + TriboonFormatClockMs(res.data.next.start)
    end if
    if tag = "iptv_epg_browse"
        if m.epgReqKey <> invalid and m.epgReqKey <> ""
            epgSummary = ""
            if nowT <> ""
                epgSummary = "Now: " + nowT
                if nowTm <> "" then epgSummary = epgSummary + " (" + nowTm + ")"
                if nxtT <> "" then epgSummary = epgSummary + "  •  Next: " + nxtT
            else if nxtT <> ""
                epgSummary = "Next: " + nxtT
            end if
            m.liveEpgCache[m.epgReqKey] = epgSummary
            if epgSummary <> "" and m.activeView <> "player" and m.browseHeroOverview <> invalid
                setFormattedDescription(m.browseHeroOverview, epgSummary, 58, 2)
            end if
        end if
        return
    end if
    if m.playContext <> invalid and m.playContext.kind = "livetv" and m.playContext.channelIdx <> invalid
        k = m.playContext.channelIdx.ToStr()
        if nowT <> "" or nxtT <> ""
            putLiveGuideCache(k, {
                nowTitle: nowT, nowTime: nowTm, nowDesc: nowD, nowPct: 0.0,
                nextTitle: nxtT, rawNextTitle: rawNxtT, nextTime: nxtTm
            })
            updateLivePlayerEpgLine()
        end if
    end if
end sub

sub handleIptvPlay(tag as String, res as Object)
    if tag <> "iptv_play" and tag <> ("iptv_play_" + m.activePlaySeq.ToStr()) then return
    if m.playContext = invalid or m.playContext.kind <> "livetv" or m.playContext.playSeq <> m.activePlaySeq then return
    if not res.ok or res.data = invalid
        errMsg = friendlyRokuError(res.error, "Live TV channel is unavailable.")
        if m.activeView = "player" then stopPlayerAndReturn()
        m.browseStatus.text = errMsg
        if m.liveGuideStatus <> invalid then m.liveGuideStatus.text = errMsg
        return
    end if
    m.liveCandidates = TriboonOrderedLiveStreams(m.serverUrl, res.data)
    m.liveCandidateIdx = 0
    if m.liveCandidates.Count() = 0
        if m.activeView = "player" then stopPlayerAndReturn()
        m.browseStatus.text = "Live TV channel is unavailable right now."
        if m.liveGuideStatus <> invalid then m.liveGuideStatus.text = "Channel unavailable right now."
        return
    end if
    m.browseStatus.text = ""
    if m.liveGuideStatus <> invalid then m.liveGuideStatus.text = ""
    cand = m.liveCandidates[0]
    startNativeVideo(cand.url, cand.streamFormat, m.playContext.title, true, 0)
end sub

sub recordLiveRecentChannel(chIdx as Integer, chId as String, chTitle as String, chPos as Integer)
    entry = { idx: chIdx, id: chId, title: chTitle, chPos: chPos }
    nextList = [entry]
    if m.liveRecentChannels <> invalid
        for each existing in m.liveRecentChannels
            if existing <> invalid and nextList.Count() < 5
                sameEntry = false
                if chId <> "" and existing.id <> invalid and existing.id <> ""
                    sameEntry = (existing.id = chId)
                else
                    sameEntry = (existing.idx = chIdx)
                end if
                if not sameEntry then nextList.Push(existing)
            end if
        end for
    end if
    m.liveRecentChannels = nextList
    m.lastLiveChannel = entry
    if m.profileId <> invalid and m.profileId <> ""
        compact = []
        for each item in nextList
            if item <> invalid
                compact.Push({ idx: item.idx, chid: item.id, name: item.title })
            end if
        end for
        apiRequest("save_profile_prefs_live_recent", "POST", "/api/me/prefs", { profile: m.profileId, prefs: { liveRecent: FormatJson(compact) }, writerId: m.prefWriterId + "_recent", seq: nextRecentPrefWriteSeq() }, true, 10)
    end if
end sub

function findLiveChannelPos(list as Object, chId as String, chIdx as Integer) as Integer
    if list = invalid or list.Count() = 0 then return -1
    if chId <> ""
        sawId = false
        for i = 0 to list.Count() - 1
            ch = list[i]
            if ch <> invalid and ch.id <> invalid and ch.id.ToStr() <> ""
                sawId = true
                if ch.id.ToStr() = chId then return i
            end if
        end for
        if sawId then return -1
    end if
    if chIdx >= 0
        for i = 0 to list.Count() - 1
            ch = list[i]
            if ch <> invalid and ch.idx <> invalid and Int(Val(ch.idx.ToStr())) = chIdx
                return i
            end if
        end for
    end if
    return -1
end function

sub commitLiveDwellIfReady()
    if m.playContext = invalid or m.playContext.kind <> "livetv" or m.playContext.channelIdx = invalid then return
    if m.liveDwellSpan = invalid and m.liveDwellIntentional <> true then return
    elapsedMs = 0
    if m.liveDwellSpan <> invalid then elapsedMs = m.liveDwellSpan.TotalMilliseconds()
    if m.liveDwellIntentional = true or elapsedMs >= 3000
        resolvedPos = findLiveChannelPos(m.liveChannels, m.playContext.channelId, m.playContext.channelIdx)
        if resolvedPos < 0 then resolvedPos = m.liveChannelPos
        recordLiveRecentChannel(m.playContext.channelIdx, m.playContext.channelId, m.playContext.title, resolvedPos)
    end if
    m.liveDwellSpan = invalid
    m.liveDwellIntentional = false
end sub

sub tuneLiveChannel(channelIdx as Integer, channelId as String, title as String)
    fromZap = (m.nextTuneFromZap = true)
    fromFailover = (m.nextTuneFromFailover = true)
    m.nextTuneFromZap = false
    m.nextTuneFromFailover = false
    if not fromFailover
        m.liveFailoverTried = {}
        m.liveFailoverHops = 0
    end if
    if m.playContext <> invalid and m.playContext.kind = "livetv" and m.playContext.channelIdx <> invalid
        if m.playContext.channelIdx <> channelIdx
            commitLiveDwellIfReady()
        end if
    end if
    m.liveDwellSpan = CreateObject("roTimespan")
    m.liveDwellIntentional = not fromZap
    m.playSeq = m.playSeq + 1
    m.activePlaySeq = m.playSeq
    fmtTitle = TriboonFormatText(title)
    m.browseStatus.text = "Tuning " + fmtTitle + "..."
    m.playContext = { kind: "livetv", title: title, channelIdx: channelIdx, channelId: channelId, watchKey: "", startSec: 0, hlsOffsetSec: 0, playSeq: m.playSeq }
    m.liveChannelPos = findLiveChannelPos(m.liveChannels, channelId, channelIdx)
    showPlaybackLoadingScreen(title, "Tuning channel...", true)
    updateLivePlayerEpgLine()
    cid = channelId.EncodeUriComponent()
    apiRequest("iptv_play_" + m.activePlaySeq.ToStr(), "GET", "/api/iptv/play/" + channelIdx.ToStr() + "?cid=" + cid + iptvProfileParam(), invalid, true, 15)
    if not (m.liveGuideBatchCache.DoesExist(channelIdx.ToStr()) and isLiveGuideCacheFresh(m.liveGuideBatchCache[channelIdx.ToStr()]))
        m.epgReqKey = channelIdx.ToStr() + ":" + channelId
        apiRequest("iptv_epg_" + channelIdx.ToStr(), "GET", "/api/iptv/epg/" + channelIdx.ToStr() + "?cid=" + cid + iptvProfileParam(), invalid, true, 10)
    end if
end sub

function normalizeLiveChannelKeyRoku(rawName as String) as String
    if m.liveKeyPatterns = invalid
        m.liveKeyPatterns = {
            bracket: CreateObject("roRegex", "\[[^\]]*\]|\([^)]*\)", "i")
            prefix: CreateObject("roRegex", "^(us|uk|ca|au|de|fr|es|it|nl|ir|ar|tr)\s*[:|/-]\s*", "i")
            quality: CreateObject("roRegex", "\b(4k|uhd|fhd|hd|sd|hevc|h265|60fps|50fps|raw|vip|backup|alt|east|west|tv)\b", "i")
            nonAlpha: CreateObject("roRegex", "[^a-z0-9]+", "i")
        }
    end if
    re = m.liveKeyPatterns
    clean = re.bracket.ReplaceAll(LCase(rawName), " ")
    clean = re.prefix.ReplaceAll(clean, "")
    clean = re.quality.ReplaceAll(clean, " ")
    return re.nonAlpha.ReplaceAll(clean, "")
end function

sub cancelLiveBackup()
    if m.liveBackupScan = invalid then return
    m.liveBackupTimer.control = "stop"
    m.liveBackupScan = invalid
end sub

function tryRokuLiveDuplicateFailover() as Boolean
    if m.playContext = invalid or m.playContext.kind <> "livetv" or m.playContext.channelIdx = invalid then return false
    if m.liveBackupScan <> invalid then return true
    if m.liveFailoverHops = invalid then m.liveFailoverHops = 0
    if m.liveFailoverHops >= 2 then return false
    if m.liveFailoverTried = invalid then m.liveFailoverTried = {}
    curIdxStr = m.playContext.channelIdx.ToStr()
    m.liveFailoverTried[curIdxStr] = true
    curTitle = ""
    if m.playContext.title <> invalid then curTitle = m.playContext.title
    curKey = normalizeLiveChannelKeyRoku(curTitle)
    if curKey.Len() < 3 then return false
    pool = m.liveAllChannels
    if pool = invalid or pool.Count() < 2 then pool = m.liveChannels
    if pool = invalid or pool.Count() < 2 then return false
    ' A full provider lineup can exceed Roku's render-thread timeout. Keep
    ' one reference to the existing list and yield between small batches.
    m.liveBackupScan = {pool: pool, pos: 0, key: curKey, seq: m.activePlaySeq}
    m.playerStatus.text = "Looking for a backup channel..."
    if m.playerLoading.visible then m.playerLoadingStatus.text = m.playerStatus.text
    m.liveBackupTimer.control = "start"
    return true
end function

sub onLiveBackupTick()
    scan = m.liveBackupScan
    if scan = invalid then return
    if scan.seq <> m.activePlaySeq or m.activeView <> "player" or m.playContext = invalid or m.playContext.kind <> "livetv"
        cancelLiveBackup()
        return
    end if
    elapsed = CreateObject("roTimespan")
    limit = scan.pos + 384
    while scan.pos < scan.pool.Count() and scan.pos < limit
        if (scan.pos mod 16) = 0 and elapsed.TotalMilliseconds() >= 5 then return
        candCh = scan.pool[scan.pos]
        scan.pos = scan.pos + 1
        if candCh <> invalid and candCh.idx <> invalid
            candKeyStr = candCh.idx.ToStr()
            if not m.liveFailoverTried.DoesExist(candKeyStr)
                candName = ""
                if candCh.name <> invalid then candName = candCh.name
                if candName = "" and candCh.title <> invalid then candName = candCh.title
                if normalizeLiveChannelKeyRoku(candName) = scan.key
                    cancelLiveBackup()
                    m.liveFailoverHops = m.liveFailoverHops + 1
                    m.liveFailoverTried[candKeyStr] = true
                    m.nextTuneFromFailover = true
                    candId = ""
                    if candCh.id <> invalid then candId = candCh.id
                    m.playerStatus.text = "Switched to backup: " + candName
                    tuneLiveChannel(candCh.idx, candId, candName)
                    return
                end if
            end if
        end if
    end while
    if scan.pos < scan.pool.Count() then return
    cancelLiveBackup()
    hidePlaybackSpinner()
    m.playerStatus.text = "Live channel unavailable. Press Back to return."
    m.playerOverlay.visible = true
end sub

sub updateLivePlayerEpgLine()
    if m.playerEpgLine <> invalid
        m.playerEpgLine.visible = false
        m.playerEpgLine.text = ""
    end if
    if m.playerEpgCards = invalid then return
    if m.playContext = invalid or m.playContext.kind <> "livetv" or m.playContext.channelIdx = invalid
        m.playerEpgCards.visible = false
        return
    end if
    k = m.playContext.channelIdx.ToStr()
    if m.liveGuideBatchCache.DoesExist(k) and isLiveGuideCacheFresh(m.liveGuideBatchCache[k])
        ep = m.liveGuideBatchCache[k]
        if ep.nowTitle <> ""
            nowWhen = "Now"
            if ep.nowTime <> "" then nowWhen = "Now  ·  " + ep.nowTime
            if m.playerEpgNowWhen <> invalid then m.playerEpgNowWhen.text = nowWhen
            if m.playerEpgNowTitle <> invalid then m.playerEpgNowTitle.text = ep.nowTitle
            hasNext = (ep.nextTitle <> "")
            if m.playerEpgNextCard <> invalid then m.playerEpgNextCard.visible = hasNext
            if hasNext and m.playerEpgNextTitle <> invalid then m.playerEpgNextTitle.text = ep.nextTitle
            m.playerEpgCards.visible = true
            return
        end if
    end if
    m.playerEpgCards.visible = false
end sub

function getLiveRecentChoices() as Object
    curIdx = -1
    curId = ""
    if m.playContext <> invalid and m.playContext.kind = "livetv"
        if m.playContext.channelIdx <> invalid then curIdx = m.playContext.channelIdx
        if m.playContext.channelId <> invalid then curId = m.playContext.channelId
    end if
    pool = m.liveAllChannels
    hasPool = (pool <> invalid and pool.Count() > 0)
    out = []
    if m.liveRecentChannels <> invalid
        for each item in m.liveRecentChannels
            if item <> invalid and out.Count() < 4
                itemId = ""
                if item.id <> invalid then itemId = item.id
                isCur = false
                if curId <> "" and itemId <> ""
                    isCur = (itemId = curId)
                else
                    isCur = (item.idx = curIdx)
                end if
                if not isCur
                    resolved = item
                    if hasPool and itemId <> ""
                        matched = invalid
                        for pIdx = 0 to pool.Count() - 1
                            cand = pool[pIdx]
                            if cand <> invalid and cand.id <> invalid and cand.id = itemId
                                matched = cand
                                exit for
                            end if
                        end for
                        if matched = invalid
                            resolved = invalid
                        else
                            rTitle = item.title
                            if matched.name <> invalid and matched.name <> "" then rTitle = matched.name
                            rIdx = Int(Val(matched.idx.ToStr()))
                            rPos = findLiveChannelPos(m.liveChannels, itemId, rIdx)
                            resolved = { idx: rIdx, id: itemId, title: rTitle, chPos: rPos }
                        end if
                    else
                        rPos = findLiveChannelPos(m.liveChannels, itemId, item.idx)
                        if rPos >= 0
                            resolved = { idx: item.idx, id: itemId, title: item.title, chPos: rPos }
                        end if
                    end if
                    if resolved <> invalid then out.Push(resolved)
                end if
            end if
        end for
    end if
    return out
end function

sub openLiveRecentPicker()
    choices = getLiveRecentChoices()
    if choices.Count() = 0
        m.playerStatus.text = "No recent channels yet"
        showPlayerHud()
        return
    end if
    m.recentPickerItems = choices
    dlg = CreateObject("roSGNode", "StandardMessageDialog")
    dlg.title = "Recent Channels"
    dlg.message = ["Pick one of your last channels"]
    btns = []
    for i = 0 to choices.Count() - 1
        ch = choices[i]
        btns.Push(TriboonFormatText(ch.title))
    end for
    dlg.buttons = btns
    dlg.observeField("buttonSelected", "onLiveRecentDialogSelected")
    m.top.dialog = dlg
end sub

sub onLiveRecentDialogSelected()
    dlg = m.top.dialog
    if dlg = invalid then return
    pickIdx = dlg.buttonSelected
    m.top.dialog = invalid
    if pickIdx >= 0 and m.recentPickerItems <> invalid and pickIdx < m.recentPickerItems.Count()
        ch = m.recentPickerItems[pickIdx]
        tuneLiveChannel(ch.idx, ch.id, ch.title)
    end if
end sub

sub onLiveRightHoldFired()
    if m.liveRightDown <> true then return
    m.liveRightHeld = true
    if m.activeView = "player" and m.playContext <> invalid and m.playContext.kind = "livetv" and not m.hudVisible
        openLiveRecentPicker()
    end if
end sub

sub recallLastLiveChannel()
    choices = getLiveRecentChoices()
    if choices.Count() = 0
        m.playerStatus.text = "No previous channel yet"
        showPlayerHud()
        return
    end if
    prev = choices[0]
    tuneLiveChannel(prev.idx, prev.id, prev.title)
end sub

sub reloadOrSwitchLiveStream()
    cancelLiveBackup()
    if m.playContext = invalid or m.playContext.kind <> "livetv" then return
    if m.liveCandidates <> invalid and m.liveCandidates.Count() > 1
        m.liveCandidateIdx = (m.liveCandidateIdx + 1) mod m.liveCandidates.Count()
        cand = m.liveCandidates[m.liveCandidateIdx]
        m.playerStatus.text = "Switching stream (" + (m.liveCandidateIdx + 1).ToStr() + "/" + m.liveCandidates.Count().ToStr() + ")..."
        startNativeVideo(cand.url, cand.streamFormat, m.playContext.title, true, 0)
    else if m.liveCandidates <> invalid and m.liveCandidates.Count() = 1
        cand = m.liveCandidates[0]
        m.playerStatus.text = "Reloading live stream..."
        startNativeVideo(cand.url, cand.streamFormat, m.playContext.title, true, 0)
    else if m.playContext.channelIdx <> invalid
        tuneLiveChannel(m.playContext.channelIdx, m.playContext.channelId, m.playContext.title)
    end if
end sub

sub stepLiveChannel(delta as Integer)
    curId = ""
    curIdx = -1
    if m.playContext <> invalid and m.playContext.kind = "livetv"
        if m.playContext.channelId <> invalid then curId = m.playContext.channelId.ToStr()
        if m.playContext.channelIdx <> invalid then curIdx = Int(Val(m.playContext.channelIdx.ToStr()))
    end if
    list = m.liveChannels
    curPos = -1
    if list <> invalid and list.Count() >= 2
        curPos = findLiveChannelPos(list, curId, curIdx)
    end if
    if curPos < 0 and m.liveAllChannels <> invalid and m.liveAllChannels.Count() >= 2
        allPos = findLiveChannelPos(m.liveAllChannels, curId, curIdx)
        if allPos >= 0
            list = m.liveAllChannels
            curPos = allPos
        end if
    end if
    if list = invalid or list.Count() < 2
        list = m.liveAllChannels
        if list = invalid or list.Count() < 2 then return
    end if
    n = list.Count()
    if curPos < 0
        if m.liveChannelPos >= 0 and m.liveChannelPos < n
            curPos = m.liveChannelPos
        else
            curPos = 0
        end if
    end if
    nextPos = (curPos + delta + n) mod n
    ch = list[nextPos]
    if ch = invalid or ch.idx = invalid then return
    cid = ""
    if ch.id <> invalid then cid = ch.id.ToStr()
    chName = "Channel"
    if ch.name <> invalid and ch.name.ToStr() <> "" then chName = ch.name.ToStr()
    m.nextTuneFromZap = true
    tuneLiveChannel(Int(Val(ch.idx.ToStr())), cid, chName)
end sub

function rewriteRokuUrlParam(url as String, paramName as String, paramVal as String) as String
    if url = "" or paramName = "" then return url
    qPos = Instr(1, url, "?")
    if qPos = 0 then return url + "?" + paramName + "=" + paramVal
    baseUrl = Left(url, qPos - 1)
    query = Mid(url, qPos + 1)
    parts = query.Split("&")
    outQ = ""
    prefix = LCase(paramName) + "="
    for each p in parts
        if p <> "" and Left(LCase(p), Len(prefix)) <> prefix
            if outQ <> "" then outQ = outQ + "&"
            outQ = outQ + p
        end if
    end for
    if outQ <> "" then outQ = outQ + "&"
    outQ = outQ + paramName + "=" + paramVal
    return baseUrl + "?" + outQ
end function

function applyRokuSubtitleOffset(tracks as Dynamic, offsetSec as Integer) as Object
    return applyRokuSubtitleOffsetSec(tracks, offsetSec * 1.0)
end function

function applyRokuSubtitleOffsetSec(tracks as Dynamic, offsetSec as Double) as Object
    outTracks = []
    if tracks = invalid or type(tracks) <> "roArray" then return outTracks
    offMs = Int(offsetSec * 1000.0 + 0.5)
    offStr = ""
    if offMs > 0 then offStr = Str(offMs / 1000.0).Trim()
    for each trItem in tracks
        if trItem <> invalid
            baseUrl = ""
            if trItem.TrackBaseUrl <> invalid and trItem.TrackBaseUrl.ToStr() <> ""
                baseUrl = trItem.TrackBaseUrl.ToStr()
            else if trItem.TrackName <> invalid
                baseUrl = trItem.TrackName.ToStr()
            end if
            effUrl = baseUrl
            if offStr <> "" and baseUrl <> ""
                if Instr(1, baseUrl, "/api/subtitle/") > 0 or Instr(1, baseUrl, "/api/releasesub/") > 0 or Instr(1, baseUrl, "/api/ossubs/") > 0
                    effUrl = rewriteRokuUrlParam(baseUrl, "offset", offStr)
                end if
            end if
            langVal = "eng"
            if trItem.Language <> invalid and trItem.Language.ToStr() <> "" then langVal = trItem.Language.ToStr()
            descVal = "Subtitle"
            if trItem.Description <> invalid and trItem.Description.ToStr() <> "" then descVal = trItem.Description.ToStr()
            outTracks.Push({ Language: langVal, Description: descVal, TrackName: effUrl, TrackBaseUrl: baseUrl })
        end if
    end for
    return outTracks
end function

sub handleHlsKeyframe(tag as String, res as Object)
    pending = m.pendingHlsStart
    if pending = invalid then return
    if m.activeView <> "player" or pending.seq <> m.activePlaySeq or tag <> ("hls_kf_" + pending.seq.ToStr()) then return
    m.pendingHlsStart = invalid
    useUrl = pending.url
    useStart = pending.startSec
    exactOffset = pending.startSec * 1.0
    rawKf = invalid
    if res <> invalid and res.ok and res.data <> invalid
        if res.data.k <> invalid
            rawKf = res.data.k
        else if res.data.keyframe <> invalid
            rawKf = res.data.keyframe
        end if
    end if
    if rawKf <> invalid
        kfVal = Val(rawKf.ToStr())
        isExact = (res.data.exact = invalid or res.data.exact = true)
        if kfVal >= 0 and (isExact or kfVal <= (pending.startSec + 0.05))
            exactOffset = kfVal
            useStart = Int(kfVal)
            kfStr = Str(Int(kfVal * 1000.0 + 0.5) / 1000.0).Trim()
            useUrl = rewriteRokuUrlParam(useUrl, "start", kfStr)
        end if
    end if
    startNativeVideo(useUrl, pending.streamFormat, pending.title, false, useStart, pending.preserveSkips, true, exactOffset)
end sub

sub startNativeVideo(url as String, streamFormat as String, title as String, isLive as Boolean, startSec as Integer, preserveSkips = false as Boolean, snappedKf = false as Boolean, exactOffsetSec = -1.0 as Double)
    cancelVodRecovery()
    if not preserveSkips then resetPlayerSkipState()
    ' A failed player can retain its errorCode and post a delayed finished
    ' after the replacement has started. Disconnect callbacks from it.
    if m.videoSwitching and m.videoPlayer.content <> invalid and m.playContext <> invalid and m.playContext.kind = "vod"
        oldPlayer = m.videoPlayer
        oldPlayer.unobserveField("state")
        oldPlayer.unobserveField("position")
        oldPlayer.control = "stop"
        oldPlayer.content = invalid
        fresh = CreateObject("roSGNode", "Video")
        fresh.id = "videoPlayer"
        fresh.width = 1920
        fresh.height = 1080
        fresh.enableUI = false
        m.playerView.replaceChild(fresh, 0)
        m.videoPlayer = fresh
        fresh.observeField("state", "onVideoStateChanged")
        fresh.observeField("position", "onVideoPositionChanged")
    end if
    m.videoHasPlayed = false
    if m.bufWatchdogTimer <> invalid then m.bufWatchdogTimer.control = "stop"
    m.videoSwitching = true
    m.videoPlayer.control = "stop"
    m.videoSwitching = false
    if not isLive and not snappedKf and startSec > 0 and Instr(1, url, "/api/hls/") > 0 and Instr(1, url, "fmt=ts") > 0 and Instr(1, url, "transcode=1") = 0
        if m.playContext <> invalid and m.playContext.mountId <> invalid and m.playContext.mountId <> "" and m.playContext.streamToken <> invalid and m.playContext.streamToken <> ""
            m.pendingHlsStart = { seq: m.activePlaySeq, url: url, streamFormat: streamFormat, title: title, startSec: startSec, preserveSkips: preserveSkips }
            kfPath = "/api/keyframe/" + m.playContext.mountId + "?at=" + startSec.ToStr() + "&before=1&t=" + TriboonUrlEncode(m.playContext.streamToken)
            m.playerStatus.text = "Resuming at " + formatClockSec(startSec) + "..."
            apiRequest("hls_kf_" + m.activePlaySeq.ToStr(), "GET", kfPath, invalid, false, 3)
            return
        end if
    end if
    m.pendingHlsStart = invalid
    effOffset = startSec * 1.0
    if exactOffsetSec >= 0 then effOffset = exactOffsetSec
    content = CreateObject("roSGNode", "ContentNode")
    content.url = url
    content.streamFormat = streamFormat
    content.title = TriboonFormatText(title)
    content.live = isLive
    content.HttpCertificatesFile = "common:/certs/ca-bundle.crt"
    if m.playContext <> invalid
        m.playContext.boundSubCount = 0
        m.playContext.attemptStart = startSec
        m.playContext.hlsClockZeroBased = false
        ' The server can send an EVENT playlist even for a fresh start
        ' with no start parameter. Clock origin and duration are independent.
        m.playContext.serverHlsVod = (not isLive and Instr(1, url, "/api/hls/") > 0)
    end if
    hasStartParam = (Instr(1, url, "&start=") > 0 or Instr(1, url, "?start=") > 0)
    if not isLive and effOffset > 0 and Instr(1, url, "fmt=ts") > 0 and hasStartParam
        ' MPEG-TS VOD HLS starts segment 0 at the snapped keyframe origin without fMP4 pad.m4s clock padding
        if m.playContext <> invalid
            m.playContext.hlsOffsetSec = effOffset
            m.playContext.hlsClockZeroBased = (m.serverSupportsHlsTs = true)
        end if
    else if not isLive and effOffset = 0 and Instr(1, url, "fmt=ts") > 0 and hasStartParam
        ' Keyframe snapped to 0s: stream starts at movie origin 0 without artificial offset
        if m.playContext <> invalid
            m.playContext.hlsOffsetSec = 0.0
            m.playContext.hlsClockZeroBased = (m.serverSupportsHlsTs = true)
        end if
    else if not isLive and startSec > 1 and Instr(1, url, "vod=1") > 0
        ' Full-timeline fMP4 vod=1 HLS embeds the absolute movie clock and starts at startSec automatically
        if m.playContext <> invalid then m.playContext.hlsOffsetSec = 0.0
    else if not isLive and effOffset > 0 and hasStartParam
        if m.playContext <> invalid
            m.playContext.hlsOffsetSec = effOffset
            if Instr(1, url, "/api/remux/") > 0 or Instr(1, url, "/api/transcode/") > 0
                m.playContext.hlsClockZeroBased = true
            end if
        end if
    else if not isLive and startSec > 1 and (streamFormat = "mp4" or streamFormat = "mkv")
        content.playStart = startSec
        if m.playContext <> invalid then m.playContext.hlsOffsetSec = 0.0
    else
        if m.playContext <> invalid then m.playContext.hlsOffsetSec = 0.0
    end if
    restoredSubTrack = ""
    if not isLive and m.playContext <> invalid and m.playContext.subTracks <> invalid and type(m.playContext.subTracks) = "roArray" and m.playContext.subTracks.Count() > 0
        subOff = 0.0
        if m.playContext.hlsClockZeroBased = true and m.playContext.hlsOffsetSec <> invalid and m.playContext.hlsOffsetSec > 0
            subOff = m.playContext.hlsOffsetSec * 1.0
        end if
        rebasedSubs = applyRokuSubtitleOffsetSec(m.playContext.subTracks, subOff)
        m.playContext.subTracks = rebasedSubs
        content.SubtitleTracks = rebasedSubs
        m.playContext.boundSubCount = rebasedSubs.Count()
        if m.playContext.selectedSubBase <> invalid and m.playContext.selectedSubBase <> ""
            for each trItem in rebasedSubs
                if trItem.TrackBaseUrl = m.playContext.selectedSubBase
                    restoredSubTrack = trItem.TrackName
                    exit for
                end if
            end for
        end if
    end if

    m.playerTitle.text = TriboonFormatText(title)
    bufMsg = "Buffering..."
    if not isLive and startSec > 15 then bufMsg = "Resuming at " + formatClockSec(startSec) + "..."
    m.playerStatus.text = bufMsg
    if m.playerLiveBadge <> invalid then m.playerLiveBadge.visible = isLive
    if m.playerEpgLine <> invalid then m.playerEpgLine.visible = isLive
    if isLive then updateLivePlayerEpgLine()
    if m.playerScrubGroup <> invalid then m.playerScrubGroup.visible = not isLive
    m.hudBtnIdx = 2
    hidePlayerHud()
    bgMeta = invalid
    if m.playContext <> invalid and m.playContext.meta <> invalid then bgMeta = m.playContext.meta
    if isLive then bgUrl = "" else bgUrl = resolveBackdropForPlayback(bgMeta)
    showPlaybackSpinner(title, bufMsg, true, bgUrl)
    showView("player")

    m.videoPlayer.content = content
    if m.rtlTrack <> invalid
        m.rtlCaption.visible = false
        m.rtlTrack.current = -1
        m.rtlTrack.replayUntil = invalid
        m.videoPlayer.suppressCaptions = true
        m.videoPlayer.notificationInterval = 0.125
    else if restoredSubTrack <> ""
        m.videoPlayer.subtitleTrack = restoredSubTrack
    end if
    if m.playContext <> invalid and m.playContext.kind = "vod"
        m.vodLastPosition = 0
        m.vodStillTicks = 0
        m.vodProgressTimer.control = "start"
    end if
    m.videoPlayer.control = "play"
    if not isLive then m.watchSaveTimer.control = "start"
end sub

function formatClockSec(secVal as Dynamic) as String
    if secVal = invalid then return "0:00"
    total = Int(Val(secVal.ToStr()))
    if total < 0 then total = 0
    hrs = Int(total / 3600)
    mins = Int((total mod 3600) / 60)
    secs = total mod 60
    sStr = secs.ToStr()
    if secs < 10 then sStr = "0" + sStr
    if hrs > 0
        mStr = mins.ToStr()
        if mins < 10 then mStr = "0" + mStr
        return hrs.ToStr() + ":" + mStr + ":" + sStr
    end if
    return mins.ToStr() + ":" + sStr
end function

sub showPlayerHud()
    m.hudVisible = true
    positionRtlCaption()
    m.hudIdleTicks = 0
    if m.playerOverlay <> invalid then m.playerOverlay.visible = true
    updatePlayerHudVisuals()
    updatePlayerHudProgress()
    updatePlayerSkipPill()
    if m.hudTickTimer <> invalid then m.hudTickTimer.control = "start"
end sub

sub hidePlayerHud()
    m.hudVisible = false
    positionRtlCaption()
    m.hudIdleTicks = 0
    if m.playerOverlay <> invalid then m.playerOverlay.visible = false
    updatePlayerSkipPill()
    if m.hudTickTimer <> invalid then m.hudTickTimer.control = "stop"
end sub

sub resetPlayerSkipState()
    m.playerSkipSegments = []
    m.playerSkipUsed = {}
    m.activeSkipSegment = invalid
    m.playerSkipFocusIdx = 0
    if m.playerSkipPill <> invalid then m.playerSkipPill.visible = false
end sub

sub updatePlayerSkipFocusVisual()
    if m.playerSkipBg = invalid or m.playerSkipCloseBg = invalid then return
    if m.playerSkipFocusIdx = 1
        m.playerSkipBg.color = "0x1A1D24EB"
        if m.playerSkipLabel <> invalid then m.playerSkipLabel.color = "0xEDEFF3FF"
        m.playerSkipCloseBg.color = "0xFFFFFFFF"
        if m.playerSkipCloseLabel <> invalid then m.playerSkipCloseLabel.color = "0x0A0A0CFF"
    else
        m.playerSkipBg.color = "0xFFFFFFFF"
        if m.playerSkipLabel <> invalid then m.playerSkipLabel.color = "0x0A0A0CFF"
        m.playerSkipCloseBg.color = "0x12141AE6"
        if m.playerSkipCloseLabel <> invalid then m.playerSkipCloseLabel.color = "0xEDEFF3CC"
    end if
end sub

sub dismissPlayerSkipSegment()
    sg = m.activeSkipSegment
    if sg <> invalid
        segKey = sg.kind + ":" + Int(sg.startSec).ToStr() + ":" + Int(sg.endSec).ToStr()
        m.playerSkipUsed[segKey] = true
    end if
    m.activeSkipSegment = invalid
    m.playerSkipFocusIdx = 0
    if m.playerSkipPill <> invalid then m.playerSkipPill.visible = false
end sub

sub onVideoPositionChanged()
    updatePlayerSkipPill()
    if m.rtlTrack <> invalid then updateRtlCaption()
end sub

sub updatePlayerSkipPill()
    if m.playerSkipPill = invalid then return
    if m.activeView <> "player" or m.playContext = invalid or m.playContext.kind = "livetv" or m.videoPlayer = invalid or not m.videoHasPlayed or m.playerSkipSegments = invalid or m.playerSkipSegments.Count() = 0
        m.activeSkipSegment = invalid
        m.playerSkipPill.visible = false
        return
    end if
    hlsOff = 0
    if m.playContext.hlsOffsetSec <> invalid then hlsOff = Int(Val(m.playContext.hlsOffsetSec.ToStr()))
    playPos = m.videoPlayer.position + hlsOff
    found = invalid
    for each sg in m.playerSkipSegments
        segKey = sg.kind + ":" + Int(sg.startSec).ToStr() + ":" + Int(sg.endSec).ToStr()
        if not m.playerSkipUsed.DoesExist(segKey) and playPos >= sg.startSec and playPos < (sg.endSec - 1)
            found = sg
            exit for
        end if
    end for
    m.activeSkipSegment = found
    if found = invalid
        if m.playerSkipPill.visible then m.playerSkipPill.visible = false
        return
    end if
    lbl = "Skip Intro"
    if found.kind = "recap"
        lbl = "Skip Recap"
    else if found.kind = "credits"
        lbl = "Skip Credits"
    end if
    if m.playerSkipLabel <> invalid and m.playerSkipLabel.text <> lbl then m.playerSkipLabel.text = lbl
    wantY = 944
    if m.hudVisible then wantY = 790
    if m.playerSkipPill.translation[1] <> wantY then m.playerSkipPill.translation = [1440, wantY]
    if not m.playerSkipPill.visible
        m.playerSkipFocusIdx = 0
        updatePlayerSkipFocusVisual()
        m.playerSkipPill.visible = true
        positionRtlCaption()
    end if
end sub

sub triggerPlayerSkipSegment()
    sg = m.activeSkipSegment
    if sg = invalid or m.videoPlayer = invalid then return
    segKey = sg.kind + ":" + Int(sg.startSec).ToStr() + ":" + Int(sg.endSec).ToStr()
    m.playerSkipUsed[segKey] = true
    m.activeSkipSegment = invalid
    if m.playerSkipPill <> invalid then m.playerSkipPill.visible = false
    if sg.kind = "credits" and getNextEpisodeNode() <> invalid
        playNextEpisode()
        return
    end if
    hlsOff = 0
    if m.playContext <> invalid and m.playContext.hlsOffsetSec <> invalid then hlsOff = Int(Val(m.playContext.hlsOffsetSec.ToStr()))
    targetLocal = Int(sg.endSec) - hlsOff
    if targetLocal < 0 then targetLocal = 0
    dur = m.videoPlayer.duration
    if dur > 2 and targetLocal > (dur - 2) then targetLocal = Int(dur - 2)
    if m.playContext <> invalid then m.playContext.episodePart = invalid
    if m.rtlTrack <> invalid then m.rtlTrack.replayUntil = invalid
    m.videoPlayer.seek = targetLocal
end sub

function formatLocalClock12(offsetSec as Integer) as String
    dt = CreateObject("roDateTime")
    if offsetSec > 0
        dt.FromSeconds(dt.AsSeconds() + offsetSec)
    end if
    dt.ToLocalTime()
    hr24 = dt.GetHours()
    mn = dt.GetMinutes()
    ampm = "AM"
    if hr24 >= 12 then ampm = "PM"
    hr12 = hr24 mod 12
    if hr12 = 0 then hr12 = 12
    mnTxt = mn.ToStr()
    if mn < 10 then mnTxt = "0" + mnTxt
    return hr12.ToStr() + ":" + mnTxt + " " + ampm
end function

function isPlayerHudSlotEnabled(slotIdx as Integer, isLive as Boolean, nxtEp as Dynamic) as Boolean
    if not isLive and slotIdx = 4 and nxtEp = invalid then return false
    return true
end function

sub updatePlayerHudVisuals()
    isLive = (m.playContext <> invalid and m.playContext.kind = "livetv")
    isPaused = (m.videoPlayer <> invalid and m.videoPlayer.state = "paused")
    if m.playerScrubGroup <> invalid then m.playerScrubGroup.visible = not isLive
    if m.playerLiveBadge <> invalid then m.playerLiveBadge.visible = isLive
    if m.playerTitle <> invalid
        if isLive
            m.playerTitle.translation = [174, 32]
            m.playerTitle.width = 1174
        else
            m.playerTitle.translation = [68, 32]
            m.playerTitle.width = 1280
        end if
    end if
    if m.playerClock <> invalid then m.playerClock.text = formatLocalClock12(0)
    if isLive
        updateLivePlayerEpgLine()
        if m.playerEndsAt <> invalid then m.playerEndsAt.text = ""
    else
        if m.playerEpgCards <> invalid then m.playerEpgCards.visible = false
    end if

    nxtEp = getNextEpisodeNode()
    if not isPlayerHudSlotEnabled(m.hudBtnIdx, isLive, nxtEp) then m.hudBtnIdx = 2

    if m.hudIcons <> invalid and m.hudIcons.Count() >= 7
        if isLive
            m.hudIcons[0].uri = "pkg:/images/ui/ic-guide.png"
            m.hudIcons[1].uri = "pkg:/images/ui/ic-ch-prev.png"
            m.hudIcons[3].uri = "pkg:/images/ui/ic-ch-next.png"
            m.hudIcons[4].uri = "pkg:/images/ui/ic-live.png"
            m.hudIcons[5].uri = "pkg:/images/ui/ic-star.png"
            m.hudIcons[6].uri = "pkg:/images/ui/ic-audio.png"
        else
            m.hudIcons[0].uri = "pkg:/images/ui/ic-back.png"
            m.hudIcons[1].uri = "pkg:/images/ui/ic-rew.png"
            m.hudIcons[3].uri = "pkg:/images/ui/ic-fwd.png"
            m.hudIcons[4].uri = "pkg:/images/ui/ic-next.png"
            m.hudIcons[5].uri = "pkg:/images/ui/ic-cc.png"
            m.hudIcons[6].uri = "pkg:/images/ui/ic-audio.png"
        end if
        if isPaused
            m.hudIcons[2].uri = "pkg:/images/ui/ic-play.png"
        else
            m.hudIcons[2].uri = "pkg:/images/ui/ic-pause.png"
        end if
    end if

    for i = 0 to 6
        slotVis = isPlayerHudSlotEnabled(i, isLive, nxtEp)
        if m.hudBtns <> invalid and i < m.hudBtns.Count() and m.hudBtns[i] <> invalid
            m.hudBtns[i].visible = slotVis
        end if
        foc = (i = m.hudBtnIdx and slotVis)
        if m.hudBtnFocus[i] <> invalid then m.hudBtnFocus[i].visible = foc
        if m.hudBtnIdle[i] <> invalid then m.hudBtnIdle[i].visible = false
        if m.hudIcons[i] <> invalid
            if foc
                m.hudIcons[i].blendColor = "0x14161AFF"
            else
                m.hudIcons[i].blendColor = "0xEDEFF3FF"
            end if
        end if
    end for
    if m.playerBtnHint <> invalid
        m.playerBtnHint.text = ""
        m.playerBtnHint.visible = false
    end if
end sub

sub updatePlayerHudProgress()
    if m.videoPlayer = invalid or m.playContext = invalid then return
    if m.playerClock <> invalid then m.playerClock.text = formatLocalClock12(0)
    if m.playContext.kind = "livetv"
        if m.playerEndsAt <> invalid then m.playerEndsAt.text = ""
        return
    end if
    offsetSec = 0
    if m.playContext.hlsOffsetSec <> invalid then offsetSec = m.playContext.hlsOffsetSec
    rawPos = m.videoPlayer.position
    rawDur = m.videoPlayer.duration
    if offsetSec > 0 and m.playContext.hlsClockZeroBased <> true and rawPos >= (offsetSec - 10) and rawDur >= (offsetSec + 30) then offsetSec = 0
    effPos = rawPos + offsetSec
    effDur = rawDur
    if m.playContext.serverHlsVod = true
        ' The playlist window grows and resets on a track change. The
        ' probed runtime already includes everything before the seek.
        effDur = 0
        if m.playContext.durationSec <> invalid and m.playContext.durationSec > 0 then effDur = m.playContext.durationSec
    else if offsetSec > 0 and effDur > 0
        effDur = effDur + offsetSec
    end if
    if effPos < 0 then effPos = 0
    if effDur < 0 then effDur = 0
    if m.playerTimeElapsed <> invalid then m.playerTimeElapsed.text = formatClockSec(effPos)
    if m.playerTimeTotal <> invalid
        if effDur > 0
            m.playerTimeTotal.text = formatClockSec(effDur)
        else
            m.playerTimeTotal.text = "--:--"
        end if
    end if
    if m.playerEndsAt <> invalid
        if effDur > effPos + 5
            remSec = Int(effDur - effPos)
            m.playerEndsAt.text = "Ends at " + formatLocalClock12(remSec)
        else
            m.playerEndsAt.text = ""
        end if
    end if
    if m.playerBarFill <> invalid
        pct = 0.0
        if effDur > 1
            pct = effPos / effDur
            if pct < 0.0 then pct = 0.0
            if pct > 1.0 then pct = 1.0
        end if
        fillW = Int(1568 * pct)
        m.playerBarFill.width = fillW
        if m.playerBarKnob <> invalid then m.playerBarKnob.translation = [108 + fillW - 8, -1]
    end if
end sub

sub onHudTick()
    if m.activeView <> "player" or not m.hudVisible then return
    updatePlayerHudProgress()
    updatePlayerHudVisuals()
    st = ""
    if m.videoPlayer <> invalid then st = m.videoPlayer.state
    if st = "playing"
        m.hudIdleTicks = m.hudIdleTicks + 1
        if m.hudIdleTicks >= 5
            hidePlayerHud()
        end if
    else
        m.hudIdleTicks = 0
    end if
end sub

sub togglePlayerPause()
    if m.videoPlayer = invalid then return
    if m.videoPlayer.state = "paused"
        m.videoPlayer.control = "resume"
        m.playerStatus.text = ""
    else
        m.videoPlayer.control = "pause"
        m.playerStatus.text = "Paused"
    end if
    showPlayerHud()
end sub

sub seekPlayerRelative(deltaSec as Integer)
    if m.videoPlayer = invalid or m.playContext = invalid then return
    m.playContext.episodePart = invalid
    if m.playContext.kind = "livetv"
        if deltaSec < 0 then stepLiveChannel(-1) else stepLiveChannel(1)
        return
    end if
    cur = m.videoPlayer.position
    dur = m.videoPlayer.duration
    target = cur + deltaSec
    if target < 0 then target = 0
    if dur > 2 and target > (dur - 2) then target = dur - 2
    m.videoPlayer.seek = target
    showPlayerHud()
end sub

sub openPlayerTrackPicker(trackMode as String)
    if m.videoPlayer = invalid then return
    dlg = CreateObject("roSGNode", "StandardMessageDialog")
    btns = []
    ids = []
    if trackMode = "caption_mode"
        dlg.title = "Captions mode"
        dlg.message = ["Current: " + m.videoPlayer.globalCaptionMode]
        btns = ["On", "Off", "On instant replay"]
        ids = ["On", "Off", "Instant replay"]
        if CreateObject("roDeviceInfo").GetModelType() = "TV"
            btns.Push("On mute")
            ids.Push("When mute")
        end if
    else if trackMode = "cc"
        dlg.title = "Subtitles & Captions"
        btns.Push("Off")
        ids.Push("__off__")
        seen = {}
        ' Roku can prefix TrackName when echoing supplied tracks. Keep
        ' their original URL and language and list each supplied track once.
        supplied = {}
        if m.playContext <> invalid and type(m.playContext.subTracks) = "roArray"
            for each item in m.playContext.subTracks
                if item.Description <> invalid then supplied[item.Description] = true
            end for
        end if
        tracks = m.videoPlayer.availableSubtitleTracks
        if tracks <> invalid and type(tracks) = "roArray"
            for each tr in tracks
                lbl = "Track"
                if tr.Description <> invalid and tr.Description.ToStr() <> ""
                    lbl = tr.Description.ToStr()
                    if supplied.DoesExist(lbl) then continue for
                else if tr.Language <> invalid and tr.Language.ToStr() <> ""
                    lbl = UCase(tr.Language.ToStr())
                end if
                tid = ""
                if tr.TrackName <> invalid then tid = tr.TrackName.ToStr()
                if tid <> "" and not seen.DoesExist(tid)
                    seen[tid] = true
                    btns.Push(TriboonFormatText(lbl))
                    ids.Push(tid)
                end if
            end for
        end if
        if m.playContext <> invalid and m.playContext.subTracks <> invalid and type(m.playContext.subTracks) = "roArray"
            for each tr in m.playContext.subTracks
                tid = ""
                if tr.TrackName <> invalid then tid = tr.TrackName.ToStr()
                if tid <> "" and not seen.DoesExist(tid)
                    seen[tid] = true
                    lbl = "Subtitle"
                    if tr.Description <> invalid and tr.Description.ToStr() <> "" then lbl = tr.Description.ToStr()
                    btns.Push(TriboonFormatText(lbl))
                    ids.Push(tid)
                end if
            end for
        end if
        if btns.Count() = 1
            btns.Push("On (Closed Captions)")
            ids.Push("__cc_on__")
        end if
        dlg.message = ["Choose a subtitle track (Wyzie / Embedded / CC)"]
    else
        dlg.title = "Audio Track"
        tracks = m.videoPlayer.availableAudioTracks
        serverAudio = invalid
        if m.playContext <> invalid and m.playContext.audioTracks <> invalid and type(m.playContext.audioTracks) = "roArray"
            serverAudio = m.playContext.audioTracks
        end if
        if serverAudio <> invalid and serverAudio.Count() > 1 and (tracks = invalid or tracks.Count() <= 1)
            for each tr in serverAudio
                btns.Push(tr.label)
                ids.Push("__hls_audio__:" + tr.rel.ToStr())
            end for
            dlg.message = ["Select an audio stream"]
        else if tracks <> invalid and type(tracks) = "roArray" and tracks.Count() > 0
            idxNum = 1
            for each tr in tracks
                lbl = "Audio " + idxNum.ToStr()
                if tr.Language <> invalid and tr.Language.ToStr() <> "" then lbl = UCase(tr.Language.ToStr())
                if tr.Codec <> invalid and tr.Codec.ToStr() <> "" then lbl = lbl + " (" + UCase(tr.Codec.ToStr()) + ")"
                tid = ""
                if tr.Track <> invalid then tid = tr.Track.ToStr()
                if tid = "" and tr.Name <> invalid then tid = tr.Name.ToStr()
                btns.Push(lbl)
                ids.Push(tid)
                idxNum = idxNum + 1
            end for
            dlg.message = ["Select an audio stream"]
        else
            btns.Push("OK")
            ids.Push("__noop__")
            if m.serverSupportsHlsTs = false
                verLbl = "older than v3.6.11"
                if m.serverVersion <> invalid and m.serverVersion <> "" then verLbl = "v" + m.serverVersion
                dlg.message = ["Triboon Server (" + verLbl + ") predates Roku MPEG-TS audio HLS (v3.6.11+). Update your server for stereo AAC audio on all titles."]
            else
                dlg.message = ["Using default stereo audio track."]
            end if
        end if
    end if
    m.hudTrackMode = trackMode
    m.hudTrackIds = ids
    dlg.buttons = btns
    dlg.observeField("buttonSelected", "onPlayerTrackSelected")
    m.top.dialog = dlg
end sub

sub onPlayerTrackSelected()
    dlg = m.top.dialog
    if dlg = invalid then return
    idx = dlg.buttonSelected
    m.top.dialog = invalid
    if idx < 0 or idx >= m.hudTrackIds.Count() then return
    picked = m.hudTrackIds[idx]
    if m.hudTrackMode = "caption_mode"
        ' Changing visibility must keep the selected language and stream.
        m.videoPlayer.globalCaptionMode = picked
        if m.rtlTrack <> invalid
            m.rtlTrack.replayUntil = invalid
            updateRtlCaption()
        end if
        return
    end if
    if m.hudTrackMode = "cc"
        clearRtlCaptions()
        if picked = "__off__"
            m.videoPlayer.globalCaptionMode = "Off"
            if m.playContext <> invalid then m.playContext.selectedSubBase = ""
            m.playerStatus.text = "Subtitles: Off"
        else if picked = "__cc_on__"
            m.videoPlayer.globalCaptionMode = "On"
            m.playerStatus.text = "Captions: On"
        else
            m.videoPlayer.globalCaptionMode = "On"
            if m.playContext <> invalid
                m.playContext.selectedSubBase = picked
                if m.playContext.subTracks <> invalid and type(m.playContext.subTracks) = "roArray"
                    trackIndex = 0
                    for each trItem in m.playContext.subTracks
                        if trItem <> invalid and trItem.TrackName = picked and trItem.TrackBaseUrl <> invalid and trItem.TrackBaseUrl <> ""
                            m.playContext.selectedSubBase = trItem.TrackBaseUrl
                            if m.playContext.kind = "vod" and needsRtlCaptions(trItem)
                                startRtlCaptions(trItem)
                                return
                            end if
                            if m.playContext.kind = "vod" and m.playContext.boundSubCount <> invalid and trackIndex >= m.playContext.boundSubCount
                                restartVodAt(m.vodCandidateIdx, vodResumePosition())
                                return
                            end if
                            exit for
                        end if
                        trackIndex = trackIndex + 1
                    end for
                end if
            end if
            m.videoPlayer.subtitleTrack = picked
            m.playerStatus.text = "Subtitles updated"
        end if
    else if m.hudTrackMode = "audio" and picked <> "__noop__" and picked <> ""
        if Left(picked, 14) = "__hls_audio__:"
            audioRelStr = Mid(picked, 15)
            if m.playContext <> invalid and m.vodCandidates <> invalid and m.vodCandidateIdx >= 0 and m.vodCandidateIdx < m.vodCandidates.Count()
                cand = m.vodCandidates[m.vodCandidateIdx]
                offsetSec = 0
                if m.playContext.hlsOffsetSec <> invalid then offsetSec = m.playContext.hlsOffsetSec
                curPos = Int(m.videoPlayer.position) + offsetSec
                if curPos < 0 then curPos = 0
                newUrl = rewriteRokuUrlParam(cand.url, "audio", audioRelStr)
                if curPos > 1 and (Instr(1, newUrl, "/api/hls/") > 0 or Instr(1, newUrl, "/api/remux/") > 0 or Instr(1, newUrl, "/api/transcode/") > 0)
                    newUrl = rewriteRokuUrlParam(newUrl, "start", curPos.ToStr())
                end if
                cand.url = newUrl
                savedSkips = m.playerSkipSegments
                savedSkipUsed = m.playerSkipUsed
                m.playerStatus.text = "Switching audio track..."
                startNativeVideo(newUrl, cand.streamFormat, m.playContext.title, false, curPos, true)
                if savedSkips <> invalid and savedSkips.Count() > 0
                    m.playerSkipSegments = savedSkips
                    if savedSkipUsed <> invalid then m.playerSkipUsed = savedSkipUsed
                    updatePlayerSkipPill()
                end if
                return
            end if
        else
            m.videoPlayer.audioTrack = picked
            m.playerStatus.text = "Audio track updated"
        end if
    end if
    showPlayerHud()
end sub

sub onPlayerHudButton(idx as Integer)
    isLive = (m.playContext <> invalid and m.playContext.kind = "livetv")
    if m.rtlTrack <> invalid and (idx = 1 or idx = 3) then m.rtlTrack.replayUntil = invalid
    if idx = 0
        saveWatchProgress(false)
        stopPlayerAndReturn()
    else if idx = 1
        seekPlayerRelative(-10)
    else if idx = 2
        togglePlayerPause()
    else if idx = 3
        seekPlayerRelative(10)
    else if idx = 4
        if isLive
            reloadOrSwitchLiveStream()
        else
            playNextEpisode()
        end if
    else if idx = 5
        if isLive
            if m.playContext.channelId <> invalid and m.playContext.channelId <> ""
                toggleLiveChannelFav(m.playContext.channelId, m.playContext.title)
            end if
        else
            openPlayerTrackPicker("cc")
        end if
    else if idx = 6
        openPlayerTrackPicker("audio")
    end if
end sub

sub cancelVodRecovery()
    m.vodProgressTimer.control = "stop"
    m.vodRetryTimer.control = "stop"
    m.vodRetry = invalid
end sub

sub releasePlaySession()
    clearRtlCaptions()
    if m.playContext = invalid or m.playContext.sessionId = invalid or m.playContext.sessionId = "" then return
    stopSid = m.playContext.sessionId
    m.playContext.sessionId = ""
    m.playStopSeq = (m.playStopSeq + 1) mod 16
    apiRequest("play_stop_" + m.playStopSeq.ToStr(), "POST", "/api/play/stop", { sessionId: stopSid, client: "roku" }, true, 8)
end sub

function vodResumePosition() as Integer
    p = m.playContext
    mediaPos = m.videoPlayer.position
    if mediaPos <= 0 and m.vodLastPosition <> invalid then mediaPos = m.vodLastPosition
    resumeAt = Int(p.attemptStart)
    if not m.videoHasPlayed or mediaPos < 1 then return resumeAt
    off = p.hlsOffsetSec
    if off > 0 and p.hlsClockZeroBased <> true and mediaPos >= off - 10 and m.videoPlayer.duration >= off + 30 then off = 0
    curSec = Int(mediaPos + off)
    if curSec > 1 then resumeAt = curSec
    return resumeAt
end function

sub restartVodAt(idx as Integer, resumeAt as Integer)
    cand = m.vodCandidates[idx]
    candUrl = cand.url
    if Instr(1, candUrl, "/api/hls/") > 0 or Instr(1, candUrl, "/api/remux/") > 0 or Instr(1, candUrl, "/api/transcode/") > 0
        candUrl = rewriteRokuUrlParam(candUrl, "start", resumeAt.ToStr())
    end if
    m.vodCandidateIdx = idx
    startNativeVideo(candUrl, cand.streamFormat, m.playContext.title, false, resumeAt, true)
end sub

' A single decoder failure can emit error, finished and stopped synchronously.
' Retire that decoder before starting the next candidate on a later event turn.
sub retryVod(kind as String, detail as String)
    if m.videoSwitching or m.playContext = invalid or m.playContext.kind <> "vod" then return
    m.videoSwitching = true
    m.bufWatchdogTimer.control = "stop"
    m.vodProgressTimer.control = "stop"
    m.watchSaveTimer.control = "stop"
    nextIdx = m.vodCandidateIdx + 1
    resumeAt = vodResumePosition()
    if nextIdx < m.vodCandidates.Count()
        reportRokuPlaybackIssue(kind, detail + " -> fallback")
        m.vodRetry = {seq: m.activePlaySeq, idx: nextIdx, resumeAt: resumeAt}
        m.playerStatus.text = "Switching stream..."
        showPlaybackSpinner(m.playContext.title, m.playerStatus.text, true)
        m.vodRetryTimer.control = "start"
    else
        reportRokuPlaybackIssue("crash", "all candidates failed; last " + detail)
        saveWatchProgress(false)
        releasePlaySession()
        hidePlaybackSpinner()
        m.playerStatus.text = "Playback could not continue. Press Back to try another source."
        m.playerOverlay.visible = true
    end if
    m.videoPlayer.control = "stop"
end sub

sub onVodRetry()
    retry = m.vodRetry
    m.vodRetry = invalid
    if retry = invalid or m.activeView <> "player" or m.playContext = invalid then return
    if m.playContext.kind <> "vod" or retry.seq <> m.activePlaySeq then return
    restartVodAt(retry.idx, retry.resumeAt)
end sub

' Roku can stay in "playing" with a closed decoder. Check real media progress,
' even when the HUD is hidden. Buffering retains its separate 20-second timer.
sub onVodProgressTick()
    if m.activeView <> "player" or m.videoSwitching or m.playContext = invalid then return
    if m.playContext.kind <> "vod" or m.pendingHlsStart <> invalid then return
    st = m.videoPlayer.state
    mediaPos = m.videoPlayer.position
    if st = "paused" or st = "buffering"
        m.vodStillTicks = 0
        return
    end if
    if st = "playing" and Abs(mediaPos - m.vodLastPosition) >= 0.25
        m.vodLastPosition = mediaPos
        m.vodStillTicks = 0
        return
    end if
    m.vodStillTicks = m.vodStillTicks + 1
    if m.vodStillTicks >= 4 or (st = "stopped" and m.vodStillTicks >= 2)
        retryVod("buffer", "no video progress " + currentVodCandidateLabel() + " state=" + st + " pos=" + Int(mediaPos).ToStr())
    end if
end sub

sub onBufWatchdogFire()
    if m.activeView <> "player" or m.videoPlayer = invalid or m.videoSwitching = true then return
    if m.videoPlayer.state <> "buffering" then return
    if m.playContext = invalid then return
    if m.playContext.kind = "livetv"
        m.liveCandidateIdx = m.liveCandidateIdx + 1
        if m.liveCandidateIdx < m.liveCandidates.Count()
            cand = m.liveCandidates[m.liveCandidateIdx]
            m.playerStatus.text = "Reconnecting channel..."
            startNativeVideo(cand.url, cand.streamFormat, m.playContext.title, true, 0)
            return
        end if
        if tryRokuLiveDuplicateFailover() then return
        hidePlaybackSpinner()
        m.playerStatus.text = "Live channel stalled while buffering. Press Back to return."
        m.playerOverlay.visible = true
    else if m.playContext.kind = "vod"
        retryVod("buffer", "buffering timeout >20s " + currentVodCandidateLabel())
    else
        hidePlaybackSpinner()
        m.playerStatus.text = "Stream stalled while buffering. Press Back to return."
        m.playerOverlay.visible = true
    end if
end sub

sub onVideoStateChanged(event as Object)
    if m.activeView <> "player" or m.videoSwitching or m.playContext = invalid or m.pendingHlsStart <> invalid then return
    if not m.videoPlayer.isSameNode(event.getRoSGNode()) then return
    st = m.videoPlayer.state
    if st = "buffering"
        m.videoSwitching = false
        if m.bufWatchdogTimer <> invalid
            m.bufWatchdogTimer.control = "stop"
            m.bufWatchdogTimer.control = "start"
        end if
        m.playerStatus.text = "Buffering..."
        if m.videoHasPlayed
            showPlaybackSpinner("", "", false, "")
        else if m.playerLoadingStatus <> invalid and m.playerLoading <> invalid and m.playerLoading.visible
            m.playerLoadingStatus.text = "Buffering..."
        end if
    else if st = "playing"
        cancelLiveBackup()
        m.videoSwitching = false
        m.videoHasPlayed = true
        hidePlaybackSpinner()
        if m.playContext <> invalid and m.playContext.kind = "vod" and m.playContext.tracksFetched <> true and m.playContext.tracksUrl <> invalid and m.playContext.tracksUrl <> ""
            m.playContext.tracksFetched = true
            apiRequest("play_tracks_" + m.activePlaySeq.ToStr(), "GET", m.playContext.tracksUrl, invalid, true, 12)
        end if
        if m.bufWatchdogTimer <> invalid then m.bufWatchdogTimer.control = "stop"
        if m.playContext <> invalid and m.playContext.kind = "livetv"
            ' Keep Live TV channel banner up briefly then auto-hide via hudTickTimer
            showPlayerHud()
        else if m.playContext <> invalid and m.playContext.partNotice <> invalid
            m.playerStatus.text = m.playContext.partNotice
            m.playContext.partNotice = invalid
            showPlayerHud()
        else
            m.playerStatus.text = ""
            hidePlayerHud()
            if m.playContext <> invalid and m.playContext.tracksUrl = "" then requestEpisodePartChapters()
        end if
    else if st = "paused"
        if m.bufWatchdogTimer <> invalid then m.bufWatchdogTimer.control = "stop"
        hidePlaybackSpinner()
        m.playerStatus.text = "Paused"
        showPlayerHud()
    else if st = "finished"
        if m.bufWatchdogTimer <> invalid then m.bufWatchdogTimer.control = "stop"
        if m.videoSwitching = true
            return
        end if
        ' Guard against unexpected early/unplayed finish (never hang on spinner, wipe Continue Watching,
        ' or silently bounce back to the detail page when a stream finishes with 0s/short duration).
        playDur = m.videoPlayer.duration
        playPos = m.videoPlayer.position
        errCode = m.videoPlayer.errorCode
        isPrematureFinish = (m.videoHasPlayed <> true) or (errCode <> 0)
        if not isPrematureFinish and m.playContext <> invalid and m.playContext.kind = "vod"
            offsetSec = 0
            if m.playContext.hlsOffsetSec <> invalid and m.playContext.hlsOffsetSec > 0 then offsetSec = m.playContext.hlsOffsetSec
            if offsetSec > 0 and m.playContext.hlsClockZeroBased <> true and playPos >= (offsetSec - 10) and playDur >= (offsetSec + 30)
                offsetSec = 0
            end if
            effPos = playPos + offsetSec
            effDur = playDur
            if offsetSec > 0 and playDur > 0
                effDur = offsetSec + playDur
            end if
            if m.playContext.durationSec <> invalid and m.playContext.durationSec > effDur
                effDur = m.playContext.durationSec
            end if
            if offsetSec > 0
                if effDur <= 0 and playPos < 45
                    isPrematureFinish = true
                else if effDur <= 60 and effPos < 45
                    isPrematureFinish = true
                else if effDur > 60 and effPos < (effDur - 30)
                    isPrematureFinish = true
                end if
            else
                if playDur <= 60 and playPos < 45
                    isPrematureFinish = true
                else if effDur > 60 and playPos < (effDur - 30)
                    isPrematureFinish = true
                end if
            end if
        end if
        if isPrematureFinish and m.playContext <> invalid and m.playContext.kind = "vod"
            candLbl = currentVodCandidateLabel()
            retryVod("end", "premature finish " + candLbl + " played=" + m.videoHasPlayed.ToStr() + " err=" + errCode.ToStr() + " pos=" + Int(playPos).ToStr() + "s dur=" + Int(playDur).ToStr() + "s")
            return
        end if
        if m.playContext <> invalid and m.playContext.kind = "livetv"
            m.liveCandidateIdx = m.liveCandidateIdx + 1
            if m.liveCandidateIdx < m.liveCandidates.Count()
                cand = m.liveCandidates[m.liveCandidateIdx]
                m.playerStatus.text = "Reconnecting channel..."
                startNativeVideo(cand.url, cand.streamFormat, m.playContext.title, true, 0)
                return
            end if
            if tryRokuLiveDuplicateFailover() then return
            hidePlaybackSpinner()
            m.playerStatus.text = "Live stream ended unexpectedly. Press Back to return."
            m.playerOverlay.visible = true
            return
        end if
        if m.videoHasPlayed <> true or errCode <> 0
            hidePlaybackSpinner()
            m.playerStatus.text = "Playback could not start. Press Back to return."
            m.playerOverlay.visible = true
            return
        end if
        saveWatchProgress(true)
        if getNextEpisodeNode() <> invalid
            playNextEpisode()
            return
        end if
        stopPlayerAndReturn()
    else if st = "error"
        if m.bufWatchdogTimer <> invalid then m.bufWatchdogTimer.control = "stop"
        if m.videoSwitching = true then return
        errCode = m.videoPlayer.errorCode
        errMsg = ""
        if m.videoPlayer.errorMsg <> invalid and m.videoPlayer.errorMsg <> ""
            errMsg = m.videoPlayer.errorMsg.ToStr()
        end if
        if m.playContext <> invalid and m.playContext.kind = "livetv"
            m.liveCandidateIdx = m.liveCandidateIdx + 1
            if m.liveCandidateIdx < m.liveCandidates.Count()
                cand = m.liveCandidates[m.liveCandidateIdx]
                m.playerStatus.text = "Reconnecting channel..."
                startNativeVideo(cand.url, cand.streamFormat, m.playContext.title, true, 0)
                return
            end if
            if tryRokuLiveDuplicateFailover() then return
        else if m.playContext <> invalid and m.playContext.kind = "vod"
            candLbl = currentVodCandidateLabel()
            retryVod("source", "video error " + candLbl + " code=" + errCode.ToStr() + " msg=" + errMsg + " played=" + m.videoHasPlayed.ToStr())
            return
        end if
        errDetail = ""
        if errMsg <> ""
            errDetail = " (" + errMsg + ")"
        end if
        hidePlaybackSpinner()
        m.playerStatus.text = "Playback could not continue" + errDetail + ". Press Back to return."
        m.playerOverlay.visible = true
    end if
end sub

sub onWatchSaveTick()
    if m.activeView = "player" then saveWatchProgress(false)
end sub

sub saveWatchProgress(finished as Boolean)
    if m.playContext = invalid or m.playContext.kind <> "vod" or m.playContext.watchKey = "" then return
    if not m.videoHasPlayed and not finished then return
    offsetSec = 0
    if m.playContext.hlsOffsetSec <> invalid then offsetSec = m.playContext.hlsOffsetSec
    rawPos = m.videoPlayer.position
    rawDur = m.videoPlayer.duration
    ' Guard against double-counting offset if an older server ignored fmt=ts and embedded absolute clock
    if offsetSec > 0 and m.playContext.hlsClockZeroBased <> true and rawPos >= (offsetSec - 10) and rawDur >= (offsetSec + 30)
        offsetSec = 0
    end if
    playPos = rawPos + offsetSec
    playDur = rawDur
    if offsetSec > 0 and playDur > 0 then playDur = playDur + offsetSec
    if m.playContext.durationSec <> invalid and m.playContext.durationSec > playDur
        playDur = m.playContext.durationSec
    end if
    if playPos < 5 and not finished then return
    isWatched = finished
    durReliable = not (m.playContext.hlsClockZeroBased = true and (m.playContext.durationSec = invalid or m.playContext.durationSec <= 60))
    if m.playContext.serverHlsVod = true
        if m.playContext.durationSec <> invalid and m.playContext.durationSec > 0
            playDur = m.playContext.durationSec
        else if not finished
            ' The player only knows the duration of the pieces available so far.
            ' Keep the absolute resume position without saving a false runtime.
            durReliable = false
            playDur = 0
        end if
    end if
    if durReliable and playDur > 60 and (playPos / playDur) >= 0.94 then isWatched = true

    wSeq = nextWatchWriteSeq()
    payload = {
        key: m.playContext.watchKey,
        profile: m.profileId,
        position: playPos,
        duration: playDur,
        watched: isWatched,
        writerId: m.watchWriterId,
        seq: wSeq
    }
    if m.playContext.meta <> invalid then payload.meta = m.playContext.meta
    if finished
        m.watchedMap[m.playContext.watchKey] = true
    end if
    knownDur = playDur
    if not durReliable then knownDur = 0
    rememberWatchPlace(m.playContext.watchKey, playPos, knownDur, isWatched)
    m.lastPlaceKey = m.playContext.watchKey
    m.lastPlaceClock.Mark()
    apiRequest("watch_save_" + wSeq.ToStr(), "POST", "/api/watch", payload, true, 10)
end sub

sub stopPlayerAndReturn()
    cancelLiveBackup()
    cancelVodRecovery()
    m.pendingHlsStart = invalid
    m.playSeq = m.playSeq + 1
    m.activePlaySeq = m.playSeq
    m.videoSwitching = false
    m.videoHasPlayed = false
    m.watchSaveTimer.control = "stop"
    if m.bufWatchdogTimer <> invalid then m.bufWatchdogTimer.control = "stop"
    wasLive = (m.playContext <> invalid and m.playContext.kind = "livetv")
    if wasLive
        commitLiveDwellIfReady()
    end if
    releasePlaySession()
    m.playContext = invalid
    hidePlaybackSpinner()
    hidePlayerHud()
    resetPlayerSkipState()
    m.videoPlayer.control = "stop"
    m.videoPlayer.content = invalid
    if wasLive
        if m.activeTab = "livetv" and m.liveChannelPos >= 0 and m.liveGuideList <> invalid
            localIdx = m.liveChannelPos - m.liveGuidePageStart
            if localIdx >= 0 and m.liveGuideList.content <> invalid and localIdx < m.liveGuideList.content.getChildCount()
                m.liveGuideList.jumpToItem = localIdx
            else
                renderLiveGuidePage(m.liveChannelPos, false)
            end if
        end if
        showView("browse")
    else if m.detailContext <> invalid
        showView("detail")
        refreshDetailActionBar()
    else
        showView("browse")
        if m.activeTab = "home"
            apiRequest("home_watch", "GET", "/api/watch?profile=" + m.profileId.EncodeUriComponent(), invalid, true, 12)
        end if
    end if
end sub

' =============================================================================
' KEYBOARD DIALOGS & REMOTE NAVIGATION
' =============================================================================

sub openKeyboardDialog(purpose as String, title as String, hint as String, initialText as String, secure as Boolean)
    m.keyboardPurpose = purpose
    dlg = CreateObject("roSGNode", "StandardKeyboardDialog")
    dlg.title = title
    dlg.message = [hint]
    dlg.buttons = ["OK", "Cancel"]
    if initialText <> invalid and initialText <> "" then dlg.text = initialText
    if secure
        dlg.textEditBox.secureMode = true
        if purpose = "profile_pin"
            dlg.keyboardDomain = "pin"
        else
            dlg.keyboardDomain = "password"
        end if
    else if purpose = "login_user"
        dlg.keyboardDomain = "email"
    else if purpose = "login_2fa"
        dlg.keyboardDomain = "pin"
    end if
    dlg.observeField("buttonSelected", "onKeyboardDialogButton")
    m.top.dialog = dlg
end sub

sub onKeyboardDialogButton()
    dlg = m.top.dialog
    if dlg = invalid then return
    idx = dlg.buttonSelected
    inputVal = dlg.text.Trim()
    m.top.dialog = invalid
    if idx <> 0
        if m.keyboardPurpose = "profile_pin"
            m.pendingPinProfile = invalid
            if m.profileCards <> invalid then m.profileCards.setFocus(true)
            return
        end if
        if m.activeView = "browse"
            focusActiveBrowseContent()
        end if
        return
    end if

    if m.keyboardPurpose = "server_url"
        verifyAndConnect(inputVal)
    else if m.keyboardPurpose = "profile_pin"
        if m.pendingPinProfile <> invalid and m.pendingPinProfile.id <> invalid
            pid = m.pendingPinProfile.id.ToStr()
            apiRequest("profile_pin_verify", "POST", "/api/me/profiles/" + pid.EncodeUriComponent() + "/verify", { pin: inputVal }, true, 12)
        end if
    else if m.keyboardPurpose = "login_user"
        m.pendingLoginName = inputVal
        openKeyboardDialog("login_pass", "Password", "Enter password for " + inputVal, "", true)
    else if m.keyboardPurpose = "login_pass"
        m.loginStatus.text = "Signing in..."
        apiRequest("login", "POST", "/api/login", { name: m.pendingLoginName, password: inputVal }, false, 12)
    else if m.keyboardPurpose = "login_2fa"
        m.loginStatus.text = "Verifying 2FA code..."
        apiRequest("login_2fa", "POST", "/api/login/2fa", { challenge: m.pending2faChallenge, code: inputVal }, false, 12)
    else if m.keyboardPurpose = "live_search"
        applyLiveChannelSearch(inputVal)
    else if m.keyboardPurpose = "search_query"
        if inputVal <> ""
            if m.searchKeyboard <> invalid
                m.searchKeyboard.text = inputVal
            else
                m.searchDraft = inputVal
                triggerLiveSearch(inputVal)
            end if
        end if
    end if
end sub

sub openContextOptionsMenu()
    if m.activeView = "browse" and m.navBar <> invalid and m.navBar.isInFocusChain() and m.navFocusIdx >= 0 and m.navFocusIdx < m.tabKeys.Count()
        navKey = m.tabKeys[m.navFocusIdx]
        navLbl = navKey
        if m.tabEntries <> invalid and m.navFocusIdx < m.tabEntries.Count() and m.tabEntries[m.navFocusIdx] <> invalid and m.tabEntries[m.navFocusIdx].label <> ""
            navLbl = m.tabEntries[m.navFocusIdx].label
        end if
        btns = []
        acts = []
        if navKey <> "account" and navKey <> "libraries"
            customCount = m.tabKeys.Count() - 1
            if m.navFocusIdx > 0
                btns.Push("Move """ + navLbl + """ Up")
                acts.Push({ act: "menu_move_up", key: navKey })
            end if
            if m.navFocusIdx < customCount - 1
                btns.Push("Move """ + navLbl + """ Down")
                acts.Push({ act: "menu_move_down", key: navKey })
            end if
            if navKey <> "home"
                btns.Push("Hide """ + navLbl + """ from Left Menu")
                acts.Push({ act: "menu_hide", key: navKey })
            end if
        end if
        btns.Push("Customize Left Menu (Reorder / Unhide)...")
        acts.Push({ act: "menu_customize" })
        btns.Push("Cancel")
        acts.Push({ act: "cancel" })
        showActionMenu(navLbl, "Left menu options", btns, acts)
        return
    end if

    if m.activeView = "browse" and m.activeTab = "livetv"
        btns = []
        acts = []
        focNode = invalid
        if m.liveGuideList <> invalid and m.liveGuideList.content <> invalid and m.liveGuideList.itemFocused >= 0 and m.liveGuideList.itemFocused < m.liveGuideList.content.getChildCount()
            focNode = m.liveGuideList.content.getChild(m.liveGuideList.itemFocused)
        end if
        if focNode <> invalid and focNode.HasField("channelId") and focNode.channelId <> ""
            isFav = m.liveFavIds.DoesExist(focNode.channelId)
            favLbl = "Add """ + focNode.title + """ to Favorites"
            if isFav then favLbl = "Remove """ + focNode.title + """ from Favorites"
            btns.Push(favLbl)
            rawNm = focNode.title
            if focNode.HasField("rawName") and focNode.rawName <> invalid and focNode.rawName.ToStr() <> "" then rawNm = focNode.rawName.ToStr()
            acts.Push({ act: "live_fav", id: focNode.channelId, name: rawNm })
        end if
        btns.Push("Search All Channels (" + m.liveAllChannels.Count().ToStr() + ")...")
        acts.Push({ act: "live_search" })
        if m.liveSearchQuery <> ""
            btns.Push("Clear Channel Search")
            acts.Push({ act: "live_clear_search" })
        end if
        btns.Push("Search Movies, Shows & Local Files...")
        acts.Push({ act: "global_search" })
        btns.Push("Cancel")
        acts.Push({ act: "cancel" })
        showActionMenu("Live TV Options", "Favorite channels or search across all Live TV channels.", btns, acts)
        return
    end if

    if m.activeView = "browse" and m.activeTab = "home"
        foc = m.browseRows.rowItemFocused
        if foc <> invalid and foc.Count() >= 2 and m.browseRows.content <> invalid
            row = m.browseRows.content.getChild(foc[0])
            if row <> invalid and row.title = "Continue Watching"
                it = row.getChild(foc[1])
                if it <> invalid and it.HasField("watchKey") and it.watchKey <> invalid and it.watchKey.ToStr() <> ""
                    btns = ["Remove from Continue Watching", "Search Movies, Shows & Files...", "Cancel"]
                    acts = [{ act: "cw_remove", key: it.watchKey.ToStr(), title: it.title }, { act: "global_search" }, { act: "cancel" }]
                    showActionMenu(it.title, "Manage Continue Watching item", btns, acts)
                    return
                end if
            end if
        end if
    end if

    if m.activeView = "browse" and m.activeTab = "watchlist"
        if m.browseFilterBar.isInFocusChain() then return
        focNode = getFocusedBrowseNode()
        if focNode <> invalid and focNode.HasField("itemKind") and (focNode.itemKind = "tmdb" or focNode.itemKind = "local")
            wk = watchKeyForBrowseNode(focNode)
            if wk <> ""
                showActionMenu(focNode.title, "Watchlist options", ["Remove from Watchlist", "Search Movies, Shows & Local Files...", "Cancel"], [{ act: "watchlist_remove", key: wk }, { act: "global_search" }, { act: "cancel" }])
                return
            end if
        end if
    end if

    if m.activeView = "browse" and isCatalogTabKey(m.activeTab)
        ensureTabFilter(m.activeTab)
        f = m.catalogFilters[m.activeTab]
        btns = []
        acts = []
        focNode = getFocusedBrowseNode()
        if focNode <> invalid and focNode.HasField("itemKind") and (focNode.itemKind = "tmdb" or focNode.itemKind = "local")
            wk = watchKeyForBrowseNode(focNode)
            if wk <> ""
                isW = m.watchedMap.DoesExist(wk)
                if focNode.itemKind = "tmdb" and focNode.mediaType = "tv" then isW = isTmdbWatched("tv", focNode.tmdbId)
                wLbl = "Mark as Watched"
                if isW then wLbl = "Mark as Unwatched"
                btns.Push(wLbl)
                acts.Push({ act: "toggle_watched_node", key: wk, watched: not isW, node: focNode })
            end if
        end if
        btns.Push("Filter by Genre (" + f.genreName + ")...")
        acts.Push({ act: "open_genre" })
        btns.Push("Sort by (" + f.sortLabel + ")...")
        acts.Push({ act: "open_sort" })
        btns.Push("Watched Status (" + f.watchLabel + ")...")
        acts.Push({ act: "open_status" })
        isDefSort = (f.sortKey = "default" or f.sortKey = "added.desc")
        if f.genreId <> "" or not isDefSort or f.watchFilter <> "all"
            btns.Push("Reset Filters")
            acts.Push({ act: "reset_filter" })
        end if
        btns.Push("Search Movies, Shows & Local Files...")
        acts.Push({ act: "global_search" })
        btns.Push("Cancel")
        acts.Push({ act: "cancel" })
        catTitle = "Movies Options"
        if m.activeTab = "tv" then catTitle = "TV Shows Options"
        if m.activeTab = "kids" then catTitle = "Kids & Family Options"
        catMsg = "Filter by genre, sort order, or watched status."
        if focNode <> invalid and focNode.title <> "" then catMsg = focNode.title
        showActionMenu(catTitle, catMsg, btns, acts)
        return
    end if

    if m.activeView = "browse" and m.activeTab = "search"
        if m.searchKeyboard <> invalid
            m.searchKeyboard.text = ""
            m.searchLastFocusZone = "keyboard"
            m.searchKeyboard.setFocus(true)
        end if
        return
    end if

    if m.activeView = "browse"
        focNode = getFocusedBrowseNode()
        if focNode <> invalid and focNode.HasField("itemKind") and (focNode.itemKind = "tmdb" or focNode.itemKind = "local")
            wk = watchKeyForBrowseNode(focNode)
            if wk <> ""
                isW = m.watchedMap.DoesExist(wk)
                wLbl = "Mark as Watched"
                if isW then wLbl = "Mark as Unwatched"
                showActionMenu(focNode.title, "Title options", [wLbl, "Search Movies, Shows & Local Files...", "Cancel"], [{ act: "toggle_watched_node", key: wk, watched: not isW, node: focNode }, { act: "global_search" }, { act: "cancel" }])
                return
            end if
        end if
    end if

    if m.activeView = "detail" and m.detailContext <> invalid
        btns = []
        acts = []
        sourceEpisodeIndex = invalid
        if m.episodeRows <> invalid and m.episodeRows.isInFocusChain() and m.episodeRows.content <> invalid and m.episodeRows.rowItemFocused <> invalid and m.episodeRows.rowItemFocused.Count() >= 2
            epRow = m.episodeRows.content.getChild(m.episodeRows.rowItemFocused[0])
            if epRow <> invalid
                epNd = epRow.getChild(m.episodeRows.rowItemFocused[1])
                if epNd <> invalid and epNd.HasField("episodeNum") then sourceEpisodeIndex = m.episodeRows.rowItemFocused[1]
                if epNd <> invalid and epNd.HasField("watchKey") and epNd.watchKey <> invalid and epNd.watchKey.ToStr() <> ""
                    epKey = epNd.watchKey.ToStr()
                    if savedPlaceSec(epKey) > 0
                        btns.Push("Start Episode from Beginning")
                        acts.Push({ act: "start_over", rowIdx: m.episodeRows.rowItemFocused[0], epIdx: m.episodeRows.rowItemFocused[1] })
                    end if
                    epW = m.watchedMap.DoesExist(epKey)
                    epLbl = "Mark Episode as Watched"
                    if epW then epLbl = "Mark Episode as Unwatched"
                    btns.Push(epLbl)
                    acts.Push({ act: "toggle_watched_ep", key: epKey, watched: not epW, node: epNd })
                end if
                allW = true
                for i = 0 to epRow.getChildCount() - 1
                    cEp = epRow.getChild(i)
                    if cEp <> invalid and cEp.HasField("watchKey") and cEp.watchKey <> invalid and not m.watchedMap.DoesExist(cEp.watchKey.ToStr())
                        allW = false
                        exit for
                    end if
                end for
                seaLbl = "Mark Whole Season as Watched"
                if allW then seaLbl = "Mark Whole Season as Unwatched"
                btns.Push(seaLbl)
                acts.Push({ act: "toggle_season_watched", watched: not allW, rowIdx: m.episodeRows.rowItemFocused[0] })
            end if
        else if m.detailContext.kind = "tmdb" and m.detailContext.mediaType = "movie"
            mvKey = "tmdb:movie:" + m.detailContext.tmdbId.ToStr()
            mvW = m.watchedMap.DoesExist(mvKey)
            mvLbl = "Mark Movie as Watched"
            if mvW then mvLbl = "Mark Movie as Unwatched"
            btns.Push(mvLbl)
            acts.Push({ act: "toggle_watched_detail", key: mvKey, watched: not mvW })
        else if m.detailContext.kind = "local_movie"
            lmKey = "local:" + m.detailContext.libId + ":" + m.detailContext.localIdx.ToStr()
            if m.detailContext.watchKey <> invalid and m.detailContext.watchKey <> "" then lmKey = m.detailContext.watchKey
            lmW = m.watchedMap.DoesExist(lmKey)
            lmLbl = "Mark Movie as Watched"
            if lmW then lmLbl = "Mark Movie as Unwatched"
            btns.Push(lmLbl)
            acts.Push({ act: "toggle_watched_detail", key: lmKey, watched: not lmW })
        else if (m.detailContext.kind = "tmdb" and m.detailContext.mediaType = "tv") or m.detailContext.kind = "local_show"
            if m.episodeRows <> invalid and m.episodeRows.content <> invalid and m.episodeRows.content.getChildCount() > 0
                rIdx = 0
                if m.detailContext.kind = "local_show" and m.detailContext.activeSeasonIdx <> invalid then rIdx = m.detailContext.activeSeasonIdx
                if rIdx >= 0 and rIdx < m.episodeRows.content.getChildCount()
                    epRow = m.episodeRows.content.getChild(rIdx)
                    allW = true
                    for i = 0 to epRow.getChildCount() - 1
                        cEp = epRow.getChild(i)
                        if cEp <> invalid and cEp.HasField("watchKey") and cEp.watchKey <> invalid and not m.watchedMap.DoesExist(cEp.watchKey.ToStr())
                            allW = false
                            exit for
                        end if
                    end for
                    seaLbl = "Mark Current Season as Watched"
                    if allW then seaLbl = "Mark Current Season as Unwatched"
                    btns.Push(seaLbl)
                    acts.Push({ act: "toggle_season_watched", watched: not allW, rowIdx: rIdx })
                end if
            end if
        end if
        onEpisode = (m.episodeRows <> invalid and m.episodeRows.isInFocusChain())
        if not onEpisode and savedPlaceSec(detailPlayKey()) > 0
            btns.Unshift("Start from Beginning")
            acts.Unshift({ act: "start_over" })
        end if
        if m.detailContext.kind = "tmdb"
            btns.Push("Choose Source / Release...")
            acts.Push({ act: "pick_source", episodeIndex: sourceEpisodeIndex })
        end if
        btns.Push("Search Movies, Shows & Local Files...")
        acts.Push({ act: "global_search" })
        btns.Push("Cancel")
        acts.Push({ act: "cancel" })
        showActionMenu(TriboonFormatText(m.detailContext.title), "Title options", btns, acts)
        return
    end if

    loadTab("search")
end sub

sub showActionMenu(title as String, msg as String, btns as Object, acts as Object)
    dlg = CreateObject("roSGNode", "StandardMessageDialog")
    dlg.title = title
    dlg.message = [msg]
    dlg.buttons = btns
    m.actionMenuMode = "context"
    m.actionMenuData = acts
    dlg.observeField("buttonSelected", "onActionMenuSelected")
    m.top.dialog = dlg
end sub

sub onActionMenuSelected()
    dlg = m.top.dialog
    if dlg = invalid then return
    idx = dlg.buttonSelected
    m.top.dialog = invalid
    if idx < 0 or idx >= m.actionMenuData.Count() then return
    item = m.actionMenuData[idx]
    if item = invalid then return

    if m.actionMenuMode = "sources"
        if item.act = "play_pick" and m.sourcePickCtx <> invalid
            sc = m.sourcePickCtx
            startCatalogPlayback(sc.title, sc.mediaType, sc.year, sc.tmdbId, sc.season, sc.ep, sc.watchKey, 0, sc.meta, sc.dispTitle, item.pickKey)
            if sc.mediaType = "tv" and m.playContext <> invalid and m.playContext.watchKey = sc.watchKey
                m.playContext.episodeRowIndex = 0
                m.playContext.episodeIndex = sc.episodeIndex
            end if
        end if
        return
    end if

    if item.act = "menu_move_up"
        moveMenuKeyInOrder(item.key, -1, true)
        m.navBar.setFocus(true)
        updateNavBarVisuals(true)
    else if item.act = "menu_move_down"
        moveMenuKeyInOrder(item.key, 1, true)
        m.navBar.setFocus(true)
        updateNavBarVisuals(true)
    else if item.act = "menu_hide"
        toggleMenuKeyHidden(item.key)
        m.navBar.setFocus(true)
        updateNavBarVisuals(true)
    else if item.act = "menu_customize"
        openMenuEditor("sidebar")
    else if item.act = "live_fav"
        toggleLiveChannelFav(item.id, item.name)
    else if item.act = "live_search"
        openKeyboardDialog("live_search", "Search Live TV Channels", "Enter channel name or category (e.g. ESPN, HBO, News)", m.liveSearchQuery, false)
    else if item.act = "live_clear_search"
        applyLiveChannelSearch("")
    else if item.act = "global_search"
        showView("browse")
        loadTab("search")
    else if item.act = "cw_remove"
        m.browseStatus.text = "Removing """ + item.title + """ from Continue Watching..."
        m.watchPlaces.Delete(item.key)
        if m.lastPlaceKey = item.key then m.lastPlaceKey = ""
        wSeq = nextWatchWriteSeq()
        apiRequest("watch_remove_" + wSeq.ToStr(), "POST", "/api/watch", { profile: m.profileId, key: item.key, remove: true, writerId: m.watchWriterId, seq: wSeq }, true, 12)
    else if item.act = "watchlist_remove"
        m.browseStatus.text = "Removing from Watchlist..."
        apiRequest("watchlist_toggle", "POST", "/api/watchlist", { key: item.key, on: false }, true, 12)
    else if item.act = "watchlist_filter" and m.activeTab = "watchlist"
        if item.kind = "type" then m.watchlistType = item.value else m.watchlistSort = item.value
        updateBrowseFilterBarVisuals(false)
        renderWatchlistGrid()
    else if item.act = "start_over"
        m.startOver = true
        if item.epIdx <> invalid then playEpisodeNodeAt(item.rowIdx, item.epIdx) else onDetailButtonIdx(0)
        m.startOver = false
    else if item.act = "pick_source"
        openSourcesPicker(item.episodeIndex)
    else if item.act = "open_genre"
        openCatalogFilterPicker("genre")
    else if item.act = "open_sort"
        openCatalogFilterPicker("sort")
    else if item.act = "open_status"
        openCatalogFilterPicker("status")
    else if item.act = "reset_filter"
        if isCatalogTabKey(m.activeTab)
            lib = getLibraryMetaByTab(m.activeTab)
            if isLocalLibraryMeta(lib)
                m.catalogFilters[m.activeTab] = { genreId: "", genreName: "All", sortKey: "added.desc", sortLabel: "Recent", watchFilter: "all", watchLabel: "All", isLocal: true }
                updateBrowseFilterBarVisuals(false)
                loadLibraryTabRows(m.activeTab, 0)
            else
                m.catalogFilters[m.activeTab] = { genreId: "", genreName: "All", sortKey: "default", sortLabel: "Default", watchFilter: "all", watchLabel: "All", isLocal: false }
                updateBrowseFilterBarVisuals(false)
                if Left(m.activeTab, 4) = "lib:" then loadLibraryTabRows(m.activeTab, 0) else loadCatalogTabRows(m.activeTab)
            end if
            focusActiveBrowseContent()
        end if
    else if item.act = "set_genre"
        if isCatalogTabKey(m.activeTab)
            ensureTabFilter(m.activeTab)
            m.catalogFilters[m.activeTab].genreId = item.id
            m.catalogFilters[m.activeTab].genreName = item.name
            updateBrowseFilterBarVisuals(false)
            if Left(m.activeTab, 4) = "lib:" then loadLibraryTabRows(m.activeTab, 0) else loadCatalogTabRows(m.activeTab)
            focusActiveBrowseContent()
        end if
    else if item.act = "set_sort"
        if isCatalogTabKey(m.activeTab)
            ensureTabFilter(m.activeTab)
            m.catalogFilters[m.activeTab].sortKey = item.key
            m.catalogFilters[m.activeTab].sortLabel = item.label
            updateBrowseFilterBarVisuals(false)
            if Left(m.activeTab, 4) = "lib:" then loadLibraryTabRows(m.activeTab, 0) else loadCatalogTabRows(m.activeTab)
            focusActiveBrowseContent()
        end if
    else if item.act = "set_status"
        if isCatalogTabKey(m.activeTab)
            ensureTabFilter(m.activeTab)
            m.catalogFilters[m.activeTab].watchFilter = item.key
            m.catalogFilters[m.activeTab].watchLabel = item.label
            updateBrowseFilterBarVisuals(false)
            lib = getLibraryMetaByTab(m.activeTab)
            if isLocalLibraryMeta(lib)
                renderLibraryViewRows(false)
            else if Left(m.activeTab, 4) = "lib:"
                loadLibraryTabRows(m.activeTab, 0)
            else
                loadCatalogTabRows(m.activeTab)
            end if
            focusActiveBrowseContent()
        end if
    else if item.act = "toggle_watched_node"
        toggleWatchedFromBrowseNode(item.key, item.watched, item.node)
    else if item.act = "toggle_watched_ep"
        toggleWatchedEpisode(item.key, item.watched, item.node)
    else if item.act = "toggle_watched_detail"
        toggleWatchedDetail(item.key, item.watched)
    else if item.act = "toggle_season_watched"
        toggleSeasonWatched(item.rowIdx, item.watched)
    end if
end sub

function getFocusedBrowseNode() as Dynamic
    if isGridTabKey(m.activeTab) and m.browseGrid <> invalid and m.browseGrid.visible
        if m.browseGrid.content = invalid then return invalid
        idx = m.browseGrid.itemFocused
        if idx < 0 or idx >= m.browseGrid.content.getChildCount() then return invalid
        return m.browseGrid.content.getChild(idx)
    end if
    if m.browseRows = invalid or m.browseRows.content = invalid then return invalid
    foc = m.browseRows.rowItemFocused
    if foc = invalid or foc.Count() < 2 then return invalid
    row = m.browseRows.content.getChild(foc[0])
    if row = invalid then return invalid
    return row.getChild(foc[1])
end function

function watchKeyForBrowseNode(nd as Object) as String
    if nd = invalid then return ""
    if nd.HasField("watchKey") and nd.watchKey <> invalid and nd.watchKey.ToStr() <> "" then return nd.watchKey.ToStr()
    if nd.HasField("itemKind") and nd.itemKind = "tmdb" and nd.HasField("tmdbId") and nd.tmdbId > 0
        mt = "movie"
        if nd.HasField("mediaType") and nd.mediaType <> invalid and nd.mediaType.ToStr() <> "" then mt = nd.mediaType.ToStr()
        return "tmdb:" + mt + ":" + nd.tmdbId.ToStr()
    end if
    if nd.HasField("itemKind") and nd.itemKind = "local" and nd.HasField("libId") and nd.libId <> "" and nd.HasField("localIdx")
        return "local:" + nd.libId.ToStr() + ":" + nd.localIdx.ToStr()
    end if
    return ""
end function

sub applyLocalWatchState(wk as String, newWatched as Boolean, meta as Object)
    m.watchPlaces.Delete(wk)
    if newWatched
        m.watchedMap[wk] = true
        if Left(wk, 8) = "tmdb:tv:"
            parts = wk.Split(":")
            if parts.Count() >= 3 then m.watchedShowIds["tmdb:tv:" + parts[2]] = true
        end if
        m.watchedItems.Unshift({ key: wk, watched: true, meta: meta })
    else
        m.watchedMap.Delete(wk)
        if Left(wk, 8) = "tmdb:tv:"
            parts = wk.Split(":")
            if parts.Count() >= 3 then m.watchedShowIds.Delete("tmdb:tv:" + parts[2])
        end if
        kept = []
        for each w in m.watchedItems
            if w <> invalid and w.key <> invalid and w.key.ToStr() <> wk then kept.Push(w)
        end for
        m.watchedItems = kept
    end if
    wSeq = nextWatchWriteSeq()
    payload = { profile: m.profileId, key: wk, watched: newWatched, position: 0, duration: 0, meta: meta, writerId: m.watchWriterId, seq: wSeq }
    if not newWatched then payload.unwatch = true
    apiRequest("watch_save_" + wSeq.ToStr(), "POST", "/api/watch", payload, true, 10)
end sub

sub toggleWatchedFromBrowseNode(wk as String, newWatched as Boolean, nd as Object)
    if wk = "" then return
    meta = { title: nd.title, type: "movie" }
    if nd.HasField("rawTitle") and nd.rawTitle <> invalid and nd.rawTitle.ToStr() <> "" then meta.title = nd.rawTitle.ToStr()
    if nd.HasField("mediaType") and nd.mediaType <> invalid and nd.mediaType.ToStr() <> "" then meta.type = nd.mediaType.ToStr()
    if nd.HasField("tmdbId") and nd.tmdbId <> invalid and nd.tmdbId > 0 then meta.tmdbId = nd.tmdbId
    if nd.HasField("year") and nd.year <> invalid and nd.year > 0 then meta.year = nd.year
    if nd.HasField("posterPath") and nd.posterPath <> invalid and nd.posterPath.ToStr() <> "" then meta.poster = nd.posterPath.ToStr()
    if nd.HasField("backdropUrl") and nd.backdropUrl <> invalid and nd.backdropUrl.ToStr() <> "" then meta.backdrop = nd.backdropUrl.ToStr()
    if nd.HasField("overview") and nd.overview <> invalid then meta.overview = nd.overview.ToStr()
    applyLocalWatchState(wk, newWatched, meta)
    if nd <> invalid and nd.HasField("isWatched") then nd.isWatched = newWatched
    if newWatched
        m.browseStatus.text = "Marked """ + nd.title + """ as Watched"
    else
        m.browseStatus.text = "Marked """ + nd.title + """ as Unwatched"
    end if
end sub

sub toggleWatchedEpisode(wk as String, newWatched as Boolean, epNd as Object)
    if wk = "" or m.detailContext = invalid then return
    meta = { title: m.detailContext.title, type: "tv" }
    if m.detailContext.tmdbId <> invalid and m.detailContext.tmdbId > 0 then meta.tmdbId = m.detailContext.tmdbId
    if epNd.HasField("seasonNum") and epNd.seasonNum <> invalid then meta.season = epNd.seasonNum
    if epNd.HasField("episodeNum") and epNd.episodeNum <> invalid then meta.episode = epNd.episodeNum
    if m.detailContext.posterPath <> invalid and m.detailContext.posterPath <> "" then meta.poster = m.detailContext.posterPath
    applyLocalWatchState(wk, newWatched, meta)
    if epNd <> invalid and epNd.HasField("isWatched") then epNd.isWatched = newWatched
    if newWatched
        m.detailStatus.text = "Marked episode as Watched"
    else
        m.detailStatus.text = "Marked episode as Unwatched"
    end if
    refreshDetailActionBar()
end sub

sub toggleWatchedDetail(wk as String, newWatched as Boolean)
    if wk = "" or m.detailContext = invalid then return
    meta = { title: m.detailContext.title, type: "movie", year: m.detailContext.year, overview: m.detailContext.overview }
    if m.detailContext.tmdbId <> invalid and m.detailContext.tmdbId > 0 then meta.tmdbId = m.detailContext.tmdbId
    if m.detailContext.posterPath <> invalid and m.detailContext.posterPath <> "" then meta.poster = m.detailContext.posterPath
    if m.detailContext.backdropUrl <> invalid and m.detailContext.backdropUrl <> "" then meta.backdrop = m.detailContext.backdropUrl
    applyLocalWatchState(wk, newWatched, meta)
    if newWatched
        m.detailStatus.text = "Marked as Watched"
    else
        m.detailStatus.text = "Marked as Unwatched"
    end if
    refreshDetailActionBar()
end sub

sub toggleSeasonWatched(rowIdx as Integer, newWatched as Boolean)
    if m.detailContext = invalid or m.episodeRows = invalid or m.episodeRows.content = invalid then return
    if rowIdx < 0 or rowIdx >= m.episodeRows.content.getChildCount() then return
    epRow = m.episodeRows.content.getChild(rowIdx)
    if epRow = invalid then return
    bulkItems = []
    for i = 0 to epRow.getChildCount() - 1
        epNd = epRow.getChild(i)
        if epNd = invalid or not epNd.HasField("watchKey") or epNd.watchKey = invalid then continue for
        epKey = epNd.watchKey.ToStr()
        if epKey = "" then continue for
        meta = { title: m.detailContext.title, type: "tv" }
        if m.detailContext.tmdbId <> invalid and m.detailContext.tmdbId > 0 then meta.tmdbId = m.detailContext.tmdbId
        if epNd.HasField("seasonNum") and epNd.seasonNum <> invalid then meta.season = epNd.seasonNum
        if epNd.HasField("episodeNum") and epNd.episodeNum <> invalid then meta.episode = epNd.episodeNum
        if m.detailContext.posterPath <> invalid and m.detailContext.posterPath <> "" then meta.poster = m.detailContext.posterPath
        m.watchPlaces.Delete(epKey)
        if newWatched
            m.watchedMap[epKey] = true
        else
            m.watchedMap.Delete(epKey)
        end if
        if epNd.HasField("isWatched") then epNd.isWatched = newWatched
        bulkItems.Push({ key: epKey, meta: meta })
    end for
    if bulkItems.Count() = 0 then return
    if m.detailContext.tmdbId <> invalid and m.detailContext.tmdbId > 0
        sk = "tmdb:tv:" + m.detailContext.tmdbId.ToStr()
        if newWatched then m.watchedShowIds[sk] = true else m.watchedShowIds.Delete(sk)
    end if
    wSeq = nextWatchWriteSeq()
    apiRequest("watch_bulk_" + wSeq.ToStr(), "POST", "/api/watch/bulk", { profile: m.profileId, watched: newWatched, items: bulkItems, writerId: m.watchWriterId, seq: wSeq }, true, 15)
    if newWatched
        m.detailStatus.text = "Marked entire season as Watched (" + bulkItems.Count().ToStr() + " episodes)"
    else
        m.detailStatus.text = "Marked entire season as Unwatched (" + bulkItems.Count().ToStr() + " episodes)"
    end if
    refreshDetailActionBar()
end sub

sub handleWatchRemove(res as Object)
    if res.ok
        m.browseStatus.text = "Removed from Continue Watching."
        if m.activeTab = "home"
            apiRequest("home_watch", "GET", "/api/watch?profile=" + m.profileId.EncodeUriComponent(), invalid, true, 12)
        end if
    else
        m.browseStatus.text = "Could not remove item."
    end if
end sub

sub openSourcesPicker(episodeIndex = invalid as Dynamic)
    if m.detailContext = invalid or m.detailContext.kind <> "tmdb" then return
    seaNum = invalid
    epNum = invalid
    key = "tmdb:" + m.detailContext.mediaType + ":" + m.detailContext.tmdbId.ToStr()
    dispTitle = m.detailContext.title
    if m.detailContext.mediaType = "tv"
        seaNum = 1
        if m.detailContext.activeSeason <> invalid and m.detailContext.activeSeason >= 1
            seaNum = Int(Val(m.detailContext.activeSeason.ToStr()))
        end if
        epNum = 1
        ' The options dialog owns focus by the time its action runs. Keep the
        ' episode selected before the dialog opened, including its Next index.
        if episodeIndex <> invalid
            if m.episodeRows = invalid or m.episodeRows.content = invalid then return
            epRow = m.episodeRows.content.getChild(0)
            if epRow = invalid then return
            epNd = epRow.getChild(episodeIndex)
            if epNd = invalid or not epNd.HasField("episodeNum") or epNd.seasonNum <> seaNum then return
            epNum = Int(Val(epNd.episodeNum.ToStr()))
        else
            episodeIndex = 0
        end if
        key = key + ":s" + seaNum.ToStr() + "e" + epNum.ToStr()
        dispTitle = m.detailContext.title + " S" + seaNum.ToStr() + "E" + epNum.ToStr()
    end if
    meta = {
        title: m.detailContext.title,
        type: m.detailContext.mediaType,
        tmdbId: m.detailContext.tmdbId,
        year: m.detailContext.year,
        poster: m.detailContext.posterPath,
        backdrop: m.detailContext.backdropUrl,
        overview: m.detailContext.overview
    }
    if m.detailContext.backdropPath <> invalid and m.detailContext.backdropPath <> "" then meta.backdrop = m.detailContext.backdropPath
    if seaNum <> invalid then meta.season = seaNum
    if epNum <> invalid then meta.episode = epNum
    m.sourcePickCtx = {
        title: m.detailContext.title,
        mediaType: m.detailContext.mediaType,
        year: m.detailContext.year,
        tmdbId: m.detailContext.tmdbId,
        season: seaNum,
        ep: epNum,
        episodeIndex: episodeIndex,
        watchKey: key,
        meta: meta,
        dispTitle: dispTitle
    }
    path = "/api/search?q=" + m.detailContext.title.EncodeUriComponent() + "&tmdbId=" + m.detailContext.tmdbId.ToStr() + "&mediaType=" + m.detailContext.mediaType + "&profileId=" + m.profileId.EncodeUriComponent()
    if m.detailContext.year <> invalid and Int(Val(m.detailContext.year.ToStr())) > 0
        path = path + "&year=" + Int(Val(m.detailContext.year.ToStr())).ToStr()
    end if
    if seaNum <> invalid then path = path + "&season=" + seaNum.ToStr() + "&ep=" + epNum.ToStr()
    m.detailStatus.text = "Searching available releases..."
    apiRequest("sources_search", "GET", path, invalid, true, 25)
end sub

sub handleSourcesSearch(res as Object)
    if m.activeView <> "detail" or m.detailContext = invalid or m.detailContext.kind <> "tmdb" then return
    sc = m.sourcePickCtx
    if sc = invalid or sc.tmdbId <> m.detailContext.tmdbId or sc.mediaType <> m.detailContext.mediaType then return
    if sc.mediaType = "tv" and sc.season <> m.detailContext.activeSeason then return
    m.detailStatus.text = ""
    if res.ok and res.data <> invalid
        if res.data.unreleased = true and (res.data.candidates = invalid or res.data.candidates.Count() = 0)
            m.detailContext.unreleasedKeys[sc.watchKey] = true
            refreshDetailActionBar()
            m.detailStatus.text = "Coming Soon — not available to stream yet."
            return
        end if
        if detailIsUnreleased(sc.watchKey)
            m.detailContext.unreleasedKeys.Delete(sc.watchKey)
            refreshDetailActionBar()
        end if
    end if
    if not res.ok or res.data = invalid or res.data.candidates = invalid or res.data.candidates.Count() = 0
        m.detailStatus.text = "No sources found for this title."
        return
    end if
    btns = []
    acts = []
    limit = res.data.candidates.Count()
    if limit > 10 then limit = 10
    for i = 0 to limit - 1
        c = res.data.candidates[i]
        if c = invalid or c.pickKey = invalid then continue for
        szStr = ""
        if c.sizeBytes <> invalid
            szBytes = Val(c.sizeBytes.ToStr())
            if szBytes > 0
                gb = szBytes / 1073741824.0
                if gb >= 0.1
                    gbTenths = Int(gb * 10.0 + 0.5)
                    szStr = Int(gbTenths / 10).ToStr() + "." + (gbTenths mod 10).ToStr() + " GB"
                end if
            end if
        end if
        nm = "Release"
        if c.name <> invalid and c.name.ToStr() <> "" then nm = c.name.ToStr()
        if Len(nm) > 48 then nm = Left(nm, 45) + "..."
        lbl = nm
        if szStr <> "" then lbl = szStr + "  •  " + nm
        btns.Push(lbl)
        acts.Push({ act: "play_pick", pickKey: c.pickKey.ToStr() })
    end for
    btns.Push("Cancel")
    acts.Push({ act: "cancel" })
    dlg = CreateObject("roSGNode", "StandardMessageDialog")
    dlg.title = "Choose Source / Release"
    dlg.message = ["Select a release to stream directly"]
    dlg.buttons = btns
    m.actionMenuMode = "sources"
    m.actionMenuData = acts
    dlg.observeField("buttonSelected", "onActionMenuSelected")
    m.top.dialog = dlg
end sub

function handleLiveKeyRelease(key as String) as Boolean
    if key = "right" and m.liveRightDown = true
        wasHeld = (m.liveRightHeld = true)
        m.liveRightDown = false
        m.liveRightHeld = false
        if m.liveRightHoldTimer <> invalid then m.liveRightHoldTimer.control = "stop"
        if not wasHeld and m.activeView = "player" and m.playContext <> invalid and m.playContext.kind = "livetv" and not m.hudVisible
            recallLastLiveChannel()
        end if
        return true
    end if
    return false
end function

function onKeyEvent(key as String, press as Boolean) as Boolean
    if not press then return handleLiveKeyRelease(key)

    ' Roku MarkupGrid / MarkupList fire itemSelected synchronously inside OK before
    ' returning from onKeyEvent. When itemSelected switches views/focus (e.g. TV Shows
    ' grid -> Detail Play S1 E1), the same OK press bubbles up here and would auto-play
    ' Episode 1 immediately (Issue #89). Swallow a bubbled OK within 280 ms while
    ' letting any other key clear the guard immediately.
    if key = "OK"
        if m.suppressNextOk = true
            m.suppressNextOk = false
            if m.suppressOkTimer <> invalid and m.suppressOkTimer.TotalMilliseconds() < 280
                return true
            end if
        end if
    else
        m.suppressNextOk = false
    end if

    if m.menuEditorOpen
        if m.menuEditorReturnTo = "display"
            if key = "back" then closeMenuEditor()
            return key <> "up" and key <> "down" and key <> "OK"
        end if
        if m.menuEditorReturnTo = "catalog_language"
            if key = "back" then closeMenuEditor()
            if key = "options" then chooseCatalogLanguage("all")
            return key <> "up" and key <> "down" and key <> "OK"
        end if
        if key = "left"
            moveMenuEditorItem(-1)
            return true
        else if key = "right"
            moveMenuEditorItem(1)
            return true
        else if key = "options"
            resetMenuPrefsToDefault()
            renderMenuEditorList(0)
            if m.menuEditorStatus <> invalid
                m.menuEditorStatus.text = "Left menu reset to default order and visibility."
            end if
            return true
        else if key = "back"
            closeMenuEditor()
            return true
        end if
        return false
    end if

    if m.activeView = "detail" and m.personView.visible
        if key = "back" then closePerson()
        return true
    end if

    if key = "options" and (m.activeView = "browse" or m.activeView = "detail")
        openContextOptionsMenu()
        return true
    end if

    if m.activeView = "connect"
        if key = "up"
            if m.connectBtnIdx > 0 then m.connectBtnIdx = m.connectBtnIdx - 1
            updateConnectButtonsVisuals()
            return true
        else if key = "down"
            if m.connectBtnIdx < 1 then m.connectBtnIdx = m.connectBtnIdx + 1
            updateConnectButtonsVisuals()
            return true
        else if key = "OK"
            onConnectButtonIdx(m.connectBtnIdx)
            return true
        else if key = "back" and m.connectFromConnection
            m.connectFromConnection = false
            cancelApiTask("verify_server")
            m.serverUrl = TriboonRegRead("serverUrl")
            m.connectStatus.text = ""
            showConnection(m.connectionStatus)
            return true
        end if
    else if m.activeView = "connection"
        if key = "left" or key = "right"
            m.connectionBtnIdx = 0
            if key = "right" then m.connectionBtnIdx = 1
            updateConnectionButtons()
            return true
        else if key = "OK"
            if m.connectionBtnIdx = 0
                askConnection()
            else
                cancelApiTask("me")
                m.connectFromConnection = true
                showView("connect")
            end if
            return true
        end if
    else if m.activeView = "login"
        if key = "up"
            if m.loginBtnIdx > 0 then m.loginBtnIdx = m.loginBtnIdx - 1
            updateLoginButtonsVisuals()
            return true
        else if key = "down"
            if m.loginBtnIdx < 2 then m.loginBtnIdx = m.loginBtnIdx + 1
            updateLoginButtonsVisuals()
            return true
        else if key = "OK"
            onLoginButtonIdx(m.loginBtnIdx)
            return true
        end if
    else if m.activeView = "profiles"
        if key = "left"
            if m.profileFocusIdx > 0 then m.profileFocusIdx = m.profileFocusIdx - 1
            updateProfileVisuals()
            return true
        else if key = "right"
            if m.profileFocusIdx < m.profileCount - 1 then m.profileFocusIdx = m.profileFocusIdx + 1
            updateProfileVisuals()
            return true
        else if key = "OK"
            onProfileSelectedIdx(m.profileFocusIdx)
            return true
        end if
    else if m.activeView = "browse"
        if m.navBar.isInFocusChain()
            if key = "up"
                if m.navFocusIdx > 0 then m.navFocusIdx = m.navFocusIdx - 1
                updateNavBarVisuals(true)
                return true
            else if key = "down"
                if m.navFocusIdx < m.tabKeys.Count() - 1 then m.navFocusIdx = m.navFocusIdx + 1
                updateNavBarVisuals(true)
                return true
            else if key = "OK"
                loadTab(m.tabKeys[m.navFocusIdx])
                return true
            else if key = "right"
                updateNavBarVisuals(false)
                focusActiveBrowseContent()
                return true
            end if
        else if m.activeTab = "livetv" and m.liveCatList <> invalid and m.liveCatList.isInFocusChain()
            if key = "left"
                m.navBar.setFocus(true)
                updateNavBarVisuals(true)
                return true
            else if key = "right"
                selectLiveGuideCategory(m.liveCatList.itemFocused, true)
                return true
            end if
        else if m.activeTab = "livetv" and m.liveGuideList <> invalid and m.liveGuideList.isInFocusChain()
            if key = "up" then return moveLiveGuidePage(-1)
            if key = "down" then return moveLiveGuidePage(1)
            if key = "left"
                if m.liveCatList <> invalid
                    m.liveCatList.setFocus(true)
                else
                    m.navBar.setFocus(true)
                    updateNavBarVisuals(true)
                end if
                return true
            end if
        else if m.activeTab = "search" and m.searchKeyboard <> invalid and m.searchKeyboard.isInFocusChain()
            if key = "left"
                m.navBar.setFocus(true)
                updateNavBarVisuals(true)
                return true
            else if key = "right"
                if m.searchSuggestList <> invalid and m.searchSuggestItems <> invalid and m.searchSuggestItems.Count() > 0
                    m.searchLastFocusZone = "suggest"
                    m.searchSuggestList.setFocus(true)
                    return true
                else if m.searchResultsGrid <> invalid and m.searchResultsGrid.content <> invalid and m.searchResultsGrid.content.getChildCount() > 0
                    m.searchLastFocusZone = "results"
                    m.searchResultsGrid.setFocus(true)
                    return true
                end if
            end if
        else if m.activeTab = "search" and m.searchSuggestList <> invalid and m.searchSuggestList.isInFocusChain()
            if key = "left"
                m.searchLastFocusZone = "keyboard"
                if m.searchKeyboard <> invalid then m.searchKeyboard.setFocus(true)
                return true
            else if key = "right"
                if m.searchResultsGrid <> invalid and m.searchResultsGrid.content <> invalid and m.searchResultsGrid.content.getChildCount() > 0
                    m.searchLastFocusZone = "results"
                    m.searchResultsGrid.setFocus(true)
                    return true
                end if
            end if
        else if m.activeTab = "search" and m.searchResultsGrid <> invalid and m.searchResultsGrid.isInFocusChain()
            if key = "left"
                if m.searchSuggestList <> invalid and m.searchSuggestItems <> invalid and m.searchSuggestItems.Count() > 0
                    m.searchLastFocusZone = "suggest"
                    m.searchSuggestList.setFocus(true)
                else if m.searchKeyboard <> invalid
                    m.searchLastFocusZone = "keyboard"
                    m.searchKeyboard.setFocus(true)
                else
                    m.navBar.setFocus(true)
                    updateNavBarVisuals(true)
                end if
                return true
            end if
        else if m.browseFilterBar <> invalid and m.browseFilterBar.isInFocusChain()
            if key = "left"
                if m.filterBtnIdx > 0
                    m.filterBtnIdx = m.filterBtnIdx - 1
                    updateBrowseFilterBarVisuals(true)
                else
                    updateBrowseFilterBarVisuals(false)
                    m.navBar.setFocus(true)
                    updateNavBarVisuals(true)
                end if
                return true
            else if key = "right"
                if m.filterBtnIdx < 2 then m.filterBtnIdx = m.filterBtnIdx + 1
                updateBrowseFilterBarVisuals(true)
                return true
            else if key = "OK"
                if m.activeTab = "watchlist"
                    if m.filterBtnIdx = 0
                        openWatchlistPicker("type")
                    else if m.filterBtnIdx = 1
                        openWatchlistPicker("sort")
                    else
                        resetWatchlistFilters()
                        updateBrowseFilterBarVisuals(false)
                        renderWatchlistGrid()
                    end if
                else if m.filterBtnIdx = 0
                    openCatalogFilterPicker("genre")
                else if m.filterBtnIdx = 1
                    openCatalogFilterPicker("sort")
                else
                    openCatalogFilterPicker("status")
                end if
                return true
            else if key = "down" or key = "back"
                updateBrowseFilterBarVisuals(false)
                if key = "down" and Left(m.activeTab, 4) = "lib:" and m.libViewHasMore and not m.browseHasRows
                    if not m.libViewLoading
                        m.libViewEmptyPages = 0
                        loadLibraryTabRows(m.activeTab, m.libViewNextOffset)
                    end if
                    updateBrowseFilterBarVisuals(true)
                    return true
                end if
                if key = "back" and ((m.activeTab = "watchlist" and not m.browseHasRows) or emptyMovieOrShowCatalog())
                    m.navBar.setFocus(true)
                    updateNavBarVisuals(true)
                    return true
                end if
                focusActiveBrowseContent()
                syncBrowseHeroToFocused()
                return true
            end if
        else if m.browseGrid <> invalid and m.browseGrid.isInFocusChain()
            if key = "down" and Left(m.activeTab, 4) = "lib:" and m.libViewHasMore and not m.libViewLoading
                if not m.browseHasRows or m.browseGrid.itemFocused >= m.libViewRenderedCount - 7
                    m.libViewEmptyPages = 0
                    loadLibraryTabRows(m.activeTab, m.libViewNextOffset)
                    return true
                end if
            end if
            if key = "up" and m.browseFilterBar <> invalid and m.browseFilterBar.visible
                syncBrowseHeroToFocused()
                m.browseFilterBar.setFocus(true)
                updateBrowseFilterBarVisuals(true)
                return true
            else if key = "left" or key = "up"
                m.navBar.setFocus(true)
                updateNavBarVisuals(true)
                return true
            end if
        else if m.browseRows.isInFocusChain()
            if key = "up" and m.browseFilterBar <> invalid and m.browseFilterBar.visible
                m.browseFilterBar.setFocus(true)
                updateBrowseFilterBarVisuals(true)
                return true
            else if key = "left" or key = "up"
                m.navBar.setFocus(true)
                updateNavBarVisuals(true)
                return true
            end if
        end if
    else if m.activeView = "detail"
        if m.detailButtons.isInFocusChain()
            if key = "left"
                if m.detailBtnIdx > 0 then m.detailBtnIdx = m.detailBtnIdx - 1
                updateDetailButtonsVisuals(true)
                updateDetailFocusHint()
                return true
            else if key = "right"
                if m.detailBtnIdx < m.detailBtnCount - 1 then m.detailBtnIdx = m.detailBtnIdx + 1
                updateDetailButtonsVisuals(true)
                updateDetailFocusHint()
                return true
            else if key = "OK"
                onDetailButtonIdx(m.detailBtnIdx)
                return true
            else if key = "down"
                if m.seasonTabs <> invalid and m.seasonTabs.visible
                    updateDetailButtonsVisuals(false)
                    m.seasonTabs.setFocus(true)
                    return true
                else if m.episodeRows.visible
                    updateDetailButtonsVisuals(false)
                    m.episodeRows.setFocus(true)
                    return true
                else if m.detailExtraRows <> invalid and m.detailHasExtras
                    updateDetailButtonsVisuals(false)
                    m.detailExtraRows.visible = true
                    m.detailExtraRows.setFocus(true)
                    return true
                end if
            end if
        else if m.seasonTabs <> invalid and m.seasonTabs.isInFocusChain()
            if key = "up"
                updateDetailButtonsVisuals(true)
                m.detailButtons.setFocus(true)
                return true
            else if key = "down"
                foc = m.seasonTabs.rowItemFocused
                if foc <> invalid and foc.Count() >= 2
                    selectSeasonByIndex(foc[1])
                end if
                if m.episodeRows.visible
                    m.episodeRows.setFocus(true)
                else if m.detailExtraRows <> invalid and m.detailHasExtras
                    m.detailExtraRows.visible = true
                    m.detailExtraRows.setFocus(true)
                end if
                return true
            end if
        else if m.episodeRows.isInFocusChain()
            if key = "up"
                if m.seasonTabs <> invalid and m.seasonTabs.visible
                    m.seasonTabs.setFocus(true)
                else
                    updateDetailButtonsVisuals(true)
                    m.detailButtons.setFocus(true)
                end if
                return true
            else if key = "down" and m.detailHasExtras and m.detailExtraRows <> invalid
                m.episodeRows.visible = false
                m.detailExtraRows.visible = true
                m.detailExtraRows.jumpToRowItem = [0, 0]
                m.detailExtraRows.setFocus(true)
                return true
            end if
        else if m.detailExtraRows <> invalid and m.detailExtraRows.isInFocusChain()
            if key = "up"
                if m.episodeRows.content <> invalid and m.episodeRows.content.getChildCount() > 0
                    m.detailExtraRows.visible = false
                    m.episodeRows.visible = true
                    m.episodeRows.setFocus(true)
                else
                    updateDetailButtonsVisuals(true)
                    m.detailButtons.setFocus(true)
                end if
                return true
            end if
        end if
    else if m.activeView = "player"
        isLiveNow = (m.playContext <> invalid and m.playContext.kind = "livetv")
        ' SceneGraph sends "rewind" and "replay" for the Rev and InstantReplay remote keys.
        if key = "options"
            openPlayerTrackPicker("caption_mode")
            return true
        end if
        if not isLiveNow and (key = "replay" or key = "instantreplay")
            armRtlReplay()
            if m.videoPlayer.state = "paused" then m.videoPlayer.control = "resume"
        else if m.rtlTrack <> invalid and (key = "rewind" or key = "rev" or key = "fastforward")
            m.rtlTrack.replayUntil = invalid
        end if
        if key = "play"
            togglePlayerPause()
            return true
        else if (key = "replay" or key = "instantreplay") and isLiveNow
            recallLastLiveChannel()
            return true
        else if key = "rewind" or key = "rev" or key = "replay" or key = "instantreplay"
            seekPlayerRelative(-10)
            return true
        else if key = "fastforward"
            seekPlayerRelative(10)
            return true
        else if isLiveNow and (key = "channelup" or (key = "up" and not m.hudVisible))
            stepLiveChannel(1)
            return true
        else if isLiveNow and (key = "channeldown" or (key = "down" and not m.hudVisible))
            stepLiveChannel(-1)
            return true
        else if isLiveNow and not m.hudVisible and key = "right"
            m.liveRightDown = true
            m.liveRightHeld = false
            if m.liveRightHoldTimer <> invalid
                m.liveRightHoldTimer.control = "stop"
                m.liveRightHoldTimer.control = "start"
            end if
            return true
        else if isLiveNow and not m.hudVisible and key = "left"
            commitLiveDwellIfReady()
            stopPlayerAndReturn()
            return true
        else if m.hudVisible
            if key = "left"
                isLiveNav = (m.playContext <> invalid and m.playContext.kind = "livetv")
                nxtEpNav = getNextEpisodeNode()
                tryIdx = m.hudBtnIdx - 1
                while tryIdx >= 0 and not isPlayerHudSlotEnabled(tryIdx, isLiveNav, nxtEpNav)
                    tryIdx = tryIdx - 1
                end while
                if tryIdx >= 0 then m.hudBtnIdx = tryIdx
                m.hudIdleTicks = 0
                updatePlayerHudVisuals()
                return true
            else if key = "right"
                isLiveNav = (m.playContext <> invalid and m.playContext.kind = "livetv")
                nxtEpNav = getNextEpisodeNode()
                tryIdx = m.hudBtnIdx + 1
                while tryIdx <= 6 and not isPlayerHudSlotEnabled(tryIdx, isLiveNav, nxtEpNav)
                    tryIdx = tryIdx + 1
                end while
                if tryIdx <= 6 then m.hudBtnIdx = tryIdx
                m.hudIdleTicks = 0
                updatePlayerHudVisuals()
                return true
            else if key = "OK"
                onPlayerHudButton(m.hudBtnIdx)
                return true
            else if key = "up" and m.activeSkipSegment <> invalid
                hidePlayerHud()
                m.playerSkipFocusIdx = 0
                updatePlayerSkipFocusVisual()
                return true
            else if key = "down"
                hidePlayerHud()
                return true
            end if
        else if not m.hudVisible and m.activeSkipSegment <> invalid
            if key = "left"
                m.playerSkipFocusIdx = 0
                updatePlayerSkipFocusVisual()
                return true
            else if key = "right"
                m.playerSkipFocusIdx = 1
                updatePlayerSkipFocusVisual()
                return true
            else if key = "OK"
                if m.playerSkipFocusIdx = 1
                    dismissPlayerSkipSegment()
                else
                    triggerPlayerSkipSegment()
                end if
                return true
            else if key = "down" or key = "up"
                m.hudBtnIdx = 2
                showPlayerHud()
                return true
            end if
        else if key = "OK" or key = "up" or key = "down" or key = "left" or key = "right"
            m.hudBtnIdx = 2
            showPlayerHud()
            return true
        end if
    end if

    if key = "back"
        if m.activeView = "player"
            if m.activeSkipSegment <> invalid and not m.hudVisible
                dismissPlayerSkipSegment()
                return true
            end if
            if m.hudVisible
                hidePlayerHud()
                return true
            end if
            saveWatchProgress(false)
            stopPlayerAndReturn()
            return true
        else if m.activeView = "detail"
            if m.person <> invalid and m.person.origin <> invalid
                returnToPerson()
                return true
            end if
            showView("browse")
            if m.activeTab = "home"
                apiRequest("home_watch", "GET", "/api/watch?profile=" + m.profileId.EncodeUriComponent(), invalid, true, 12)
            end if
            return true
        else if m.activeView = "profiles"
            if m.pickedProfileThisSession
                showView("browse")
            else
                showView("login")
                startQuickConnect()
            end if
            return true
        else if m.activeView = "login"
            showView("connect")
            return true
        else if m.activeView = "browse" and m.navBar.isInFocusChain()
            updateNavBarVisuals(false)
            focusActiveBrowseContent()
            return true
        else if m.activeView = "browse" and m.activeTab = "livetv" and m.liveGuideList <> invalid and m.liveGuideList.isInFocusChain() and m.liveCatList <> invalid
            m.liveCatList.setFocus(true)
            return true
        else if m.activeView = "browse" and m.activeTab = "search" and m.searchKeyboard <> invalid and ((m.searchSuggestList <> invalid and m.searchSuggestList.isInFocusChain()) or (m.searchResultsGrid <> invalid and m.searchResultsGrid.isInFocusChain()))
            m.searchLastFocusZone = "keyboard"
            m.searchKeyboard.setFocus(true)
            return true
        else if m.activeView = "browse" and m.activeTab <> "home"
            loadTab("home")
            return true
        end if
    end if

    return false
end function
