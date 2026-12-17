package com.selffeed.android.ui

import androidx.activity.compose.ReportDrawnWhen
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import com.selffeed.android.network.UpdatePreferencesRequest
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.platform.LocalContext
import com.selffeed.android.R
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.metrics.performance.PerformanceMetricsState
import com.selffeed.android.ui.theme.SelfFeedTheme
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

@Composable
fun SelfFeedAppRoute(
    appViewModel: AppViewModel,
    authViewModel: AuthViewModel,
    performanceMetricsState: PerformanceMetricsState.Holder,
    benchmarkScenario: BenchmarkScenario? = null,
    onActiveArticleUrlChanged: (String?) -> Unit = {},
) {
    if (benchmarkScenario == BenchmarkScenario.READER) {
        SelfFeedTheme { BenchmarkReaderScenario() }
        return
    }
    val authState by authViewModel.state.collectAsStateWithLifecycle()
    val applicationContext = LocalContext.current.applicationContext
    LaunchedEffect(authState.isAuthenticated, applicationContext) {
        if (authState.isAuthenticated) prepareReaderWebView(applicationContext)
    }
    val chromeState by appViewModel.chrome.collectAsStateWithLifecycle()
    LaunchedEffect(chromeState.sessionReady) {
        if (chromeState.sessionReady) authViewModel.bootstrap()
    }
    val session = authState.session?.takeIf {
        authState.isAuthenticated && authViewModel.isCurrentSession(it)
    }
    ReportDrawnWhen {
        !authState.loading && (session == null || !chromeState.restoringReadingSession)
    }
    LaunchedEffect(authState.loading, session?.ownerId) {
        if (!authState.loading && session == null) appViewModel.clearReadingSession()
    }
    // Always compose the host, including its empty stack, so logout pops and clears old models.
    AccountScreenScope(session?.ownerId, restoring = authState.loading) { ownerId ->
        AuthenticatedAppRoute(
            accountOwnerId = ownerId,
            authState = authState,
            appViewModel = appViewModel,
            authViewModel = authViewModel,
            feedsViewModel = accountViewModel(ownerId),
            articlesViewModel = accountViewModel(ownerId),
            searchViewModel = accountViewModel(ownerId),
            settingsViewModel = accountViewModel(ownerId),
            performanceMetricsState = performanceMetricsState,
            onActiveArticleUrlChanged = onActiveArticleUrlChanged,
        )
    }
    if (authState.loading || session == null) {
        LaunchedEffect(Unit) { onActiveArticleUrlChanged(null) }
        SelfFeedTheme {
            ServerChangeConfirmation(chromeState, authState, appViewModel, authViewModel)
            if (authState.loading || authState.isAuthenticated) {
                LoadingScreen()
            } else {
                AuthScreen(
                    mode = authState.authMode,
                    apiBaseUrl = authState.apiBaseUrl,
                    registrationEnabled = authState.registrationEnabled,
                    errorMessage = authState.errorMessage,
                    onModeChange = authViewModel::setAuthMode,
                    onLogin = authViewModel::login,
                    onRegister = authViewModel::register,
                    onLocalServerAccessGranted = authViewModel::refreshRegistrationStatus,
                )
            }
        }
    }
}

@Composable
private fun ServerChangeConfirmation(
    chromeState: AppChromeState,
    authState: AuthUiState,
    appViewModel: AppViewModel,
    authViewModel: AuthViewModel,
) {
    chromeState.serverChangeConfirmation?.let { confirmation ->
        val requestedServer = confirmation.serverOrigin.orEmpty()
        AlertDialog(
            onDismissRequest = appViewModel::cancelExternalServerChange,
            title = { Text(stringResource(R.string.external_link_switch_server_title)) },
            text = {
                Text(
                    stringResource(
                        R.string.external_link_switch_server_detail,
                        requestedServer,
                        authState.apiBaseUrl,
                    ),
                )
            },
            dismissButton = {
                TextButton(onClick = appViewModel::cancelExternalServerChange) {
                    Text(stringResource(R.string.action_cancel))
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        appViewModel.confirmExternalServerChange()
                        authViewModel.switchServerForExternalAction(requestedServer)
                    },
                ) {
                    Text(stringResource(R.string.external_link_switch_server_action))
                }
            },
        )
    }
}

@Composable
private fun AuthenticatedAppRoute(
    accountOwnerId: String,
    authState: AuthUiState,
    appViewModel: AppViewModel,
    authViewModel: AuthViewModel,
    feedsViewModel: FeedsViewModel,
    articlesViewModel: ArticlesViewModel,
    searchViewModel: SearchViewModel,
    settingsViewModel: SettingsViewModel,
    performanceMetricsState: PerformanceMetricsState.Holder,
    onActiveArticleUrlChanged: (String?) -> Unit = {},
) {
    if (authState.session?.ownerId != accountOwnerId) return
    val chromeState by appViewModel.chrome.collectAsStateWithLifecycle()
    val context = LocalContext.current.applicationContext
    val isOnline by appViewModel.isOnline.collectAsStateWithLifecycle()
    val feedsState by feedsViewModel.state.collectAsStateWithLifecycle()
    val articlesState by articlesViewModel.state.collectAsStateWithLifecycle()
    val searchState by searchViewModel.state.collectAsStateWithLifecycle()
    val settingsState by settingsViewModel.state.collectAsStateWithLifecycle()
    val activeArticleUrl = articlesState.selectedArticle?.canonicalUrl.takeIf {
        chromeState.activeTab in setOf(HomeTab.ARTICLES, HomeTab.SAVED)
    }
    val latestOnActiveArticleUrlChanged by rememberUpdatedState(onActiveArticleUrlChanged)
    DisposableEffect(activeArticleUrl) {
        latestOnActiveArticleUrlChanged(activeArticleUrl)
        onDispose { latestOnActiveArticleUrlChanged(null) }
    }
    val readingSessionKey = authState.session.ownerId.takeIf { authState.isAuthenticated }
    val themePreference = ThemePreference.fromApiValue(settingsState.preferences?.theme).apiValue
    val darkTheme = when (themePreference) {
        "light" -> false
        "dark" -> true
        else -> isSystemInDarkTheme()
    }

    SelfFeedTheme(darkTheme = darkTheme) {
        ServerChangeConfirmation(chromeState, authState, appViewModel, authViewModel)
        val contentRefreshRequests = remember { Channel<Unit>(Channel.CONFLATED) }
        val workflowCoordinator = remember { AppWorkflowCoordinator() }
        val workflowSink = object : AppWorkflowSink {
            override fun refreshAuthenticatedSession() {
                settingsViewModel.loadPreferences()
                settingsViewModel.loadAuthSessions()
                if (authState.user?.role == "admin") {
                    settingsViewModel.loadAdminSettings()
                }
                articlesViewModel.refreshArticles()
                articlesViewModel.scheduleOfflineContentSync()
            }

            override fun clearUnauthenticatedSession() {
                articlesViewModel.clearReadingSession()
                appViewModel.clearReadingSession()
            }

            override fun applyArticlePreferences(
                defaultSort: String,
                hideRead: Boolean,
                autoMarkReadMode: String
            ) {
                articlesViewModel.applyPreferences(defaultSort, hideRead, autoMarkReadMode)
            }

            override fun refreshAfterFeedSync() {
                contentRefreshRequests.trySend(Unit)
                articlesViewModel.refreshArticles()
                articlesViewModel.scheduleOfflineContentSync()
            }

            override fun refreshArticleState() {
                contentRefreshRequests.trySend(Unit)
            }

            override fun refreshArticleContent() {
                contentRefreshRequests.trySend(Unit)
                articlesViewModel.refreshArticles()
            }
        }

        OpmlExportEffect(feedsViewModel, isCurrentSession = {
            authViewModel.isCurrentSession(authState.session)
        })

        LaunchedEffect(authState.loading, authState.isAuthenticated, readingSessionKey) {
            if (authState.loading) return@LaunchedEffect
            if (authState.isAuthenticated) {
                appViewModel.bindReadingSession(readingSessionKey)
                articlesViewModel.restoreReadingSession(readingSessionKey)
                currentCoroutineContext().ensureActive()
                appViewModel.finishReadingSessionRestore()
            }
            workflowCoordinator.onAuthenticationChanged(authState.isAuthenticated, workflowSink)
        }

        LaunchedEffect(authState.passwordChangeGeneration) {
            if (authState.passwordChangeGeneration > 0) {
                settingsViewModel.loadAuthSessions()
            }
        }

        LaunchedEffect(authState.isAuthenticated, chromeState.restoringReadingSession, chromeState.pendingExternalAction?.key) {
            if (!authState.isAuthenticated || !appViewModel.hasReadingSession(readingSessionKey)) return@LaunchedEffect
            when (val action = appViewModel.consumeExternalAction()) {
                is ExternalAction.OpenArticle -> {
                    articlesViewModel.openArticle(action.articleId)
                    appViewModel.openReaderFrom(HomeTab.ARTICLES)
                }

                is ExternalAction.AddFeed -> {
                    feedsViewModel.offerExternalFeed(action.feedUrl)
                    appViewModel.setTab(HomeTab.FEEDS)
                }

                is ExternalAction.OpenDestination -> {
                    ShortcutManagerCompat.reportShortcutUsed(context, action.destination.shortcutId)
                    when (action.destination) {
                        ShortcutDestination.UNREAD -> {
                            articlesViewModel.openUnreadShortcut()
                            appViewModel.setTab(HomeTab.ARTICLES)
                        }
                        ShortcutDestination.SAVED -> {
                            articlesViewModel.closeArticle()
                            articlesViewModel.setSavedOnly(true)
                            appViewModel.setTab(HomeTab.SAVED)
                        }
                        ShortcutDestination.SEARCH -> {
                            articlesViewModel.closeArticle()
                            appViewModel.setTab(HomeTab.SEARCH)
                        }
                    }
                }

                null -> Unit
            }
        }

        LaunchedEffect(searchState.results) {
            articlesViewModel.updateSearchArticleIds(searchState.results.map { it.id }.toSet())
        }

        ForegroundWorkEffect(accountOwnerId) {
            contentRefreshRequests.tryReceive()
            launch { articlesViewModel.observeReadStateSync() }
            launch { feedsViewModel.observeLibraryCounts() }
            launch { feedsViewModel.observeCountRefreshRequests { contentRefreshRequests.trySend(Unit) } }
            launch { settingsViewModel.observeLibraryCounts() }
            launch { settingsViewModel.observePreferences() }
            launch { feedsViewModel.observeForeground() }
            // The Room observer requests initial reconciliation, including while delivery is pending.
            // Keep later requests buffered while a read is in flight so an event is not lost.
            while (true) {
                contentRefreshRequests.receive()
                coroutineScope {
                    launch { feedsViewModel.refreshCategories() }
                    launch { feedsViewModel.refreshFeedHealth() }
                    launch { settingsViewModel.refreshStats() }
                }
            }
        }

        LaunchedEffect(chromeState.activeTab, authState.isAuthenticated) {
            if (
                authState.isAuthenticated &&
                chromeState.activeTab == HomeTab.SETTINGS &&
                settingsState.preferences == null
            ) {
                settingsViewModel.loadPreferences()
            }
        }

        LaunchedEffect(
            authState.isAuthenticated,
            chromeState.restoringReadingSession,
            settingsState.preferences?.defaultSort,
            settingsState.preferences?.hideRead,
            settingsState.preferences?.autoMarkReadMode,
        ) {
            if (!authState.isAuthenticated || !appViewModel.hasReadingSession(readingSessionKey)) return@LaunchedEffect
            workflowCoordinator.onPreferencesChanged(settingsState.preferences, workflowSink)
        }

        LaunchedEffect(articlesState.selectedCategoryId) {
            searchViewModel.setSelectedCategoryId(articlesState.selectedCategoryId)
        }

        LaunchedEffect(feedsState.syncRevision) {
            workflowCoordinator.onFeedSyncRevisionChanged(feedsState.syncRevision, workflowSink)
        }

        // articleRevision is observed only while this ViewModel is polling a
        // user-initiated sync, so early publisher results can become visible
        // without waiting for the entire background batch.
        LaunchedEffect(feedsState.articleRevision) {
            if (feedsState.articleRevision > 0L && feedsState.syncInBackground) {
                articlesViewModel.refreshArticles()
            }
        }

        LaunchedEffect(articlesViewModel, accountOwnerId) {
            articlesViewModel.events.collect { event ->
                workflowCoordinator.onArticleEvent(
                    event = event,
                    sink = workflowSink,
                )
            }
        }

        LaunchedEffect(chromeState.activeTab, articlesState.selectedArticle?.id) {
            performanceMetricsState.state?.putState("tab", chromeState.activeTab.name)
            performanceMetricsState.state?.putState(
                "reader",
                if (articlesState.selectedArticle == null) "closed" else "open",
            )
        }

        val appActions = remember(
            authViewModel,
            appViewModel,
            feedsViewModel,
            articlesViewModel,
            searchViewModel,
            settingsViewModel,
        ) {
            SelfFeedAppActions(
                onAuthModeChange = authViewModel::setAuthMode,
                onLogin = authViewModel::login,
                onRegister = authViewModel::register,
                onLogout = authViewModel::logout,
                onTabSelected = { tab ->
                    when (tab) {
                        HomeTab.SAVED -> {
                            articlesViewModel.setSavedOnly(true)
                            ShortcutManagerCompat.reportShortcutUsed(context, ShortcutDestination.SAVED.shortcutId)
                        }
                        HomeTab.SEARCH -> ShortcutManagerCompat.reportShortcutUsed(context, ShortcutDestination.SEARCH.shortcutId)
                        HomeTab.ARTICLES -> articlesViewModel.setSavedOnly(false)
                        else -> Unit
                    }
                    appViewModel.setTab(tab)
                },
                onHideReadChanged = {
                    settingsViewModel.updateHideRead(it)
                    articlesViewModel.setFilter(sort = null, hideRead = it)
                },
                onCategorySelected = {
                    articlesViewModel.setScope(feedId = null, categoryId = it)
                    appViewModel.setTab(HomeTab.ARTICLES)
                },
                onFeedSelected = {
                    articlesViewModel.setScope(feedId = it, categoryId = null)
                    appViewModel.setTab(HomeTab.ARTICLES)
                },
                onCreateCategory = feedsViewModel::createCategory,
                onUpdateCategory = feedsViewModel::updateCategory,
                onDeleteCategory = feedsViewModel::deleteCategory,
                onMoveCategory = feedsViewModel::moveCategory,
                onCreateFeed = feedsViewModel::createFeed,
                onUpdateFeed = { id, feedUrl, title, categoryId, pollingIntervalMinutes ->
                    feedsViewModel.updateFeed(
                        id,
                        feedUrl,
                        title,
                        categoryId,
                        pollingIntervalMinutes
                    )
                },
                onDeleteFeed = feedsViewModel::deleteFeed,
                onImportOpml = feedsViewModel::importOpml,
                onExportOpml = feedsViewModel::exportOpml,
                onDismissImportSummary = feedsViewModel::dismissImportSummary,
                onDismissImportReadError = feedsViewModel::dismissImportReadError,
                onSelectDiscoveryCandidate = feedsViewModel::selectDiscoveryCandidate,
                onCancelFeedReplacement = feedsViewModel::cancelFeedReplacement,
                onConsumeExternalFeed = feedsViewModel::consumeExternalFeed,
                onLoadFeedSyncHistory = feedsViewModel::loadFeedSyncHistory,
                onRefreshArticles = {
                    // Refresh the API/Room list immediately. Publisher fetches
                    // continue independently and publish revisions as they land.
                    articlesViewModel.refreshArticles()
                    val currentArticles = articlesViewModel.state.value
                    if (!currentArticles.savedOnly) {
                        feedsViewModel.syncAllFeeds(
                            feedId = currentArticles.selectedFeedId,
                            categoryId = currentArticles.selectedCategoryId,
                        )
                    }
                },
                onOpenArticle = {
                    val origin = when (appViewModel.chrome.value.activeTab) {
                        HomeTab.SEARCH -> HomeTab.SEARCH
                        HomeTab.SAVED -> HomeTab.SAVED
                        else -> HomeTab.ARTICLES
                    }
                    if (origin == HomeTab.SEARCH) {
                        val results = searchViewModel.state.value.results
                        val settings = settingsViewModel.state.value.preferences?.reading
                        articlesViewModel.openArticleFromQueue(it, if (settings == null) results else results.withoutMuted(settings))
                    } else {
                        articlesViewModel.openArticle(it)
                    }
                    appViewModel.openReaderFrom(origin)
                },
                onOpenArticleFromQueue = { articleId, queue ->
                    articlesViewModel.openArticleFromQueue(
                        id = articleId,
                        queue = queue,
                        tracksPaging = true,
                    )
                    appViewModel.openReaderFrom(
                        if (appViewModel.chrome.value.activeTab == HomeTab.SAVED) HomeTab.SAVED else HomeTab.ARTICLES,
                    )
                },
                onArticleCompleted = articlesViewModel::onArticleCompleted,
                onReaderPageChanged = articlesViewModel::onReaderPageChanged,
                onCloseArticle = {
                    articlesViewModel.closeArticle()
                    appViewModel.closeReader()
                },
                onToggleRead = articlesViewModel::markRead,
                onToggleSaved = { article, saved -> articlesViewModel.setSaved(article.id, saved, listItem = article) },
                onMarkAllRead = articlesViewModel::markAllRead,
                onArticleSnapshot = articlesViewModel::updateArticleQueueSnapshot,
                onVisibleArticles = articlesViewModel::warmVisibleArticles,
                onSearchQueryChanged = searchViewModel::setQuery,
                onSearchRequested = searchViewModel::search,
                onLoadMoreSearch = searchViewModel::loadMore,
                onSearchCurrentCategoryOnlyChanged = searchViewModel::setCurrentCategoryOnly,
                onThemeChanged = { settingsViewModel.updateTheme(it.apiValue) },
                onSortChanged = {
                    settingsViewModel.updateDefaultSort(it.apiValue)
                    articlesViewModel.setFilter(sort = it.apiValue, hideRead = null)
                },
                onDensityChanged = { settingsViewModel.updateDensity(it.apiValue) },
                onTextSizeChanged = settingsViewModel::updateTextSize,
                onFontChanged = { settingsViewModel.updateFontFamily(it.apiValue) },
                onAutoMarkReadModeChanged = {
                    settingsViewModel.updateAutoMarkReadMode(it.apiValue)
                    articlesViewModel.setAutoMarkReadMode(it.apiValue)
                },
                onRevokeAuthSession = settingsViewModel::revokeAuthSession,
                onRegistrationLockChanged = settingsViewModel::toggleRegistrationLock,
                onRetryFeedSync = { feedId ->
                    feedsViewModel.syncAllFeeds(feedId = feedId, categoryId = null)
                    settingsViewModel.loadStats()
                },
                onCreateAdminUser = settingsViewModel::createAdminUser,
                onUpdateAdminUser = settingsViewModel::updateAdminUser,
                onResetAdminPassword = settingsViewModel::resetAdminPassword,
                onChangePassword = authViewModel::changePassword,
                onRetryPreferences = settingsViewModel::loadPreferences,
                onClearMessages = {
                    authViewModel.clearMessages()
                    feedsViewModel.clearMessages()
                    articlesViewModel.clearMessages()
                    settingsViewModel.clearMessages()
                    appViewModel.clearMessages()
                },
            )
        }

        val reading = settingsState.preferences?.reading
        val latestReading by rememberUpdatedState(reading)
        val controls = remember(readingSessionKey, reading != null, articlesViewModel, settingsViewModel) {
            reading?.let {
                ReadingControls(
                    settings = it,
                    update = { next -> settingsViewModel.updatePreferences(UpdatePreferencesRequest(reading = next, readingBase = latestReading)) },
                    loadPosition = articlesViewModel::readingPosition,
                    savePosition = articlesViewModel::savePosition,
                    onFinished = articlesViewModel::onReadingFinished,
                    older = articlesViewModel::markOlder,
                    coverage = articlesViewModel.savedCoverage(),
                    retry = articlesViewModel::retrySavedDownloads,
                    history = articlesViewModel::history,
                    undo = articlesViewModel::undoRead,
                    onGroups = articlesViewModel::setGroupedCopies,
                )
            }
        }
        if (controls != null && reading != null) androidx.compose.runtime.SideEffect { controls.settings = reading }
        CompositionLocalProvider(LocalReadingControls provides controls) {
            SelfFeedApp(
                state = SelfFeedAppState(
                    auth = authState.copy(
                        loading = authState.loading || authState.isAuthenticated && !appViewModel.hasReadingSession(readingSessionKey),
                    ),
                    chrome = chromeState,
                    feeds = feedsState,
                    articles = articlesState,
                    search = searchState,
                    settings = settingsState,
                    isOnline = isOnline,
                ),
                pendingArticleChanges = articlesViewModel.pendingArticleChanges,
                observeOfflineText = remember(articlesViewModel) { articlesViewModel::observeArticleTextAvailability },
                onRetryPendingChanges = remember(articlesViewModel) { articlesViewModel::retryPendingArticleChanges },
                actions = appActions,
                articlePagingData = articlesViewModel.articlePagingData,
            )
        }
    }
}
