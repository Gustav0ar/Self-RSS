package com.selffeed.android.ui

import android.net.Uri
import androidx.annotation.StringRes

import com.selffeed.android.ui.articles.withArticleFlags

import com.selffeed.android.data.CategoryMoveDirection
import com.selffeed.android.data.ArticlePageQuery
import com.selffeed.android.data.remoteKey
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Bookmark
import androidx.compose.material.icons.filled.GridView
import androidx.compose.material.icons.filled.Email
import androidx.compose.material.icons.filled.MarkEmailRead
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Password
import androidx.compose.material.icons.filled.RssFeed
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.TextFields
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalAutofillManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.core.graphics.ColorUtils
import androidx.paging.LoadState
import androidx.paging.PagingData
import androidx.paging.compose.collectAsLazyPagingItems
import com.selffeed.android.ui.components.LocalServerAccessButton
import com.selffeed.android.R
import com.selffeed.android.network.ArticleDetail
import com.selffeed.android.network.ArticleListItem
import com.selffeed.android.data.repository.SavedCoverage
import com.selffeed.android.network.toArticleListItem
import com.selffeed.android.network.CategoryWithCounts
import com.selffeed.android.network.FeedWithCounts
import com.selffeed.android.ui.components.ArticleBookmarkIcon
import com.selffeed.android.ui.components.ArticleReaderPane
import com.selffeed.android.ui.components.LocalCustomTabsPrewarmer
import com.selffeed.android.ui.components.openExternalUrl
import com.selffeed.android.ui.components.shareArticle
import com.selffeed.android.ui.screens.ArticleTabActions
import com.selffeed.android.ui.screens.ArticleTabState
import com.selffeed.android.ui.screens.ArticlesTab
import com.selffeed.android.ui.screens.FeedTabActions
import com.selffeed.android.ui.screens.FeedTabState
import com.selffeed.android.ui.screens.FeedsTab
import com.selffeed.android.ui.screens.SearchTabActions
import com.selffeed.android.ui.screens.SearchTabState
import com.selffeed.android.ui.screens.SearchTab
import com.selffeed.android.ui.screens.SettingsTabActions
import com.selffeed.android.ui.screens.SettingsTabState
import com.selffeed.android.ui.screens.SettingsTab
import com.selffeed.android.ui.screens.StatsTab
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import androidx.compose.runtime.key
import com.selffeed.android.ui.components.ArticleSyncStatusLine
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

data class SelfFeedAppState(
    val auth: AuthUiState,
    val chrome: AppChromeState,
    val feeds: FeedsUiState,
    val articles: ArticlesUiState,
    val search: SearchUiState,
    val settings: SettingsUiState,
    val isOnline: Boolean,
)

data class SelfFeedAppActions(
    val onAuthModeChange: (AuthMode) -> Unit,
    val onLogin: (String, String, String) -> Unit,
    val onRegister: (String, String, String) -> Unit,
    val onLogout: () -> Unit,
    val onTabSelected: (HomeTab) -> Unit,
    val onHideReadChanged: (Boolean) -> Unit,
    val onCategorySelected: (String?) -> Unit,
    val onFeedSelected: (String?) -> Unit,
    val onCreateCategory: (String, String?) -> Unit = { _, _ -> },
    val onUpdateCategory: (String, String, String?) -> Unit = { _, _, _ -> },
    val onDeleteCategory: (String) -> Unit = {},
    val onMoveCategory: (String, CategoryMoveDirection) -> Unit = { _, _ -> },
    val onCreateFeed: (String, String, String?) -> Unit = { _, _, _ -> },
    val onUpdateFeed: (String, String, String?, String?, Int?) -> Unit = { _, _, _, _, _ -> },
    val onDeleteFeed: (String) -> Unit = {},
    val onImportOpml: (Uri) -> Unit = {},
    val onExportOpml: () -> Unit = {},
    val onDismissImportSummary: () -> Unit = {},
    val onDismissImportReadError: () -> Unit = {},
    val onSelectDiscoveryCandidate: (String, String) -> Unit = { _, _ -> },
    val onCancelFeedReplacement: (String) -> Unit = {},
    val onConsumeExternalFeed: () -> Unit = {},
    val onLoadFeedSyncHistory: (String) -> Unit = {},
    val onRefreshArticles: () -> Unit,
    val onOpenArticle: (String) -> Unit,
    val onOpenArticleFromQueue: (String, List<ArticleListItem>) -> Unit = { id, _ ->
        onOpenArticle(
            id
        )
    },
    val onReaderPageChanged: (String) -> Unit = {},
    val onArticleDisplayed: (String) -> Unit = {},
    val onArticleCompleted: (String) -> Unit = {},
    val onCloseArticle: () -> Unit,
    val onToggleRead: (String, Boolean) -> Unit,
    val onToggleSaved: (ArticleListItem, Boolean) -> Unit = { _, _ -> },
    val onMarkAllRead: () -> Unit,
    val onArticleSnapshot: (List<ArticleListItem>) -> Unit,
    val onVisibleArticles: (List<ArticleListItem>) -> Unit = {},
    val onSearchQueryChanged: (String) -> Unit,
    val onSearchRequested: () -> Unit,
    val onLoadMoreSearch: () -> Unit,
    val onSearchCurrentCategoryOnlyChanged: (Boolean) -> Unit,
    val onThemeChanged: (ThemePreference) -> Unit,
    val onSortChanged: (ArticleSortPreference) -> Unit,
    val onDensityChanged: (DensityPreference) -> Unit,
    val onTextSizeChanged: (Int) -> Unit,
    val onFontChanged: (ReaderFontPreference) -> Unit = {},
    val onAutoMarkReadModeChanged: (AutoMarkReadPreference) -> Unit = {},
    val onRevokeAuthSession: (String) -> Unit,
    val onRegistrationLockChanged: (Boolean) -> Unit = {},
    val onRetryFeedSync: (String) -> Unit = {},
    val onCreateAdminUser: (String, String, String) -> Unit = { _, _, _ -> },
    val onUpdateAdminUser: (String, String?, Boolean?) -> Unit = { _, _, _ -> },
    val onResetAdminPassword: (String, String) -> Unit = { _, _ -> },
    val onChangePassword: (String, String) -> Unit = { _, _ -> },
    val onRetryPreferences: () -> Unit = {},
    val onClearMessages: () -> Unit,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SelfFeedApp(
    state: SelfFeedAppState,
    actions: SelfFeedAppActions,
    articlePagingData: Flow<PagingData<ArticleListItem>>,
    pendingArticleChanges: Flow<Int> = emptyFlow(),
    observeOfflineText: (String) -> Flow<Boolean> = { emptyFlow() },
    onRetryPendingChanges: () -> Unit = {},
    onArticleBodyReady: (String) -> Unit = {},
) {
    val snackbarHostState = remember { SnackbarHostState() }
    val drawerState =
        androidx.compose.material3.rememberDrawerState(initialValue = androidx.compose.material3.DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val unreadUndoScope = rememberCoroutineScope()
    val context = androidx.compose.ui.platform.LocalContext.current
    val customTabsPrewarmer = LocalCustomTabsPrewarmer.current
    val activeTab = state.chrome.activeTab
    val controls = LocalReadingControls.current
    val selectedArticle = state.articles.selectedArticle
    val readerVisible = selectedArticle != null && activeTab in setOf(HomeTab.ARTICLES, HomeTab.SAVED)
    val selectedFeedId = state.articles.selectedFeedId
    val selectedCategoryId = state.articles.selectedCategoryId
    val readerFeedTitle = state.articles.currentReaderFeedTitle()
    var confirmMarkAllRead by rememberSaveable { mutableStateOf(false) }
    var showReaderTypographySheet by remember { mutableStateOf(false) }
    LaunchedEffect(selectedArticle?.id) {
        controls?.finishedId = null
        if (selectedArticle == null) showReaderTypographySheet = false
    }
    val markedUnreadMessage = stringResource(R.string.article_marked_unread)
    val undoLabel = stringResource(R.string.action_undo)
    val offerUnreadUndo: (String) -> Unit = remember(
        actions,
        snackbarHostState,
        unreadUndoScope,
        markedUnreadMessage,
        undoLabel,
    ) {
        { articleId ->
            unreadUndoScope.coroutineContext.cancelChildren()
            unreadUndoScope.launch {
                snackbarHostState.currentSnackbarData?.dismiss()
                if (
                    snackbarHostState.showSnackbar(
                        message = markedUnreadMessage,
                        actionLabel = undoLabel,
                        duration = SnackbarDuration.Short,
                    ) == androidx.compose.material3.SnackbarResult.ActionPerformed
                ) {
                    actions.onToggleRead(articleId, true)
                }
            }
        }
    }
    val toggleReadWithUndo: (String, Boolean) -> Unit = remember(actions, offerUnreadUndo, controls) {
        { articleId, read ->
            actions.onToggleRead(articleId, read)
            controls?.finishedId = articleId.takeIf { read }
            if (read) controls?.finish(articleId)
            if (shouldOfferUnreadUndo(read)) offerUnreadUndo(articleId)
        }
    }
    val topBarText = remember(
        activeTab,
        selectedArticle,
        readerFeedTitle,
        selectedFeedId,
        selectedCategoryId,
        state.feeds.feeds,
        state.feeds.categories,
    ) {
        topBarLabel(
            activeTab = activeTab,
            selectedArticle = selectedArticle,
            readerFeedTitle = readerFeedTitle,
            selectedFeedId = selectedFeedId,
            selectedCategoryId = selectedCategoryId,
            feeds = state.feeds.feeds,
            categories = state.feeds.categories,
        )
    }.resolve()

    val errorMessage = (if (state.auth.isAuthenticated) state.auth.errorMessage else null)
        ?: state.feeds.errorMessage
        ?: state.articles.errorMessage
        ?: state.settings.errorMessage
        ?: state.chrome.globalError
    val statusMessage = state.auth.statusMessage
        ?: state.feeds.statusMessage
        ?: state.articles.statusMessage
        ?: state.settings.statusMessage
        ?: state.chrome.globalStatus
    val resolvedErrorMessage = errorMessage?.resolve()
    val resolvedStatusMessage = statusMessage?.resolve()

    if (state.auth.loading) {
        LoadingScreen()
        return
    }

    if (!state.auth.isAuthenticated) {
        AuthScreen(
            mode = state.auth.authMode,
            apiBaseUrl = state.auth.apiBaseUrl,
            registrationEnabled = state.auth.registrationEnabled,
            errorMessage = state.auth.errorMessage,
            onModeChange = actions.onAuthModeChange,
            onLogin = actions.onLogin,
            onRegister = actions.onRegister,
        )
        return
    }

    LaunchedEffect(resolvedErrorMessage, resolvedStatusMessage) {
        if (resolvedErrorMessage == null && resolvedStatusMessage == null) return@LaunchedEffect
        // Consuming the message changes this effect's keys. The screen owns the displayed snackbar.
        scope.launch {
            resolvedErrorMessage?.let { snackbarHostState.showSnackbar(it) }
            resolvedStatusMessage?.let { snackbarHostState.showSnackbar(it) }
        }
        actions.onClearMessages()
    }

    val articlePagingItems = articlePagingData.collectAsLazyPagingItems()
    // This state belongs to the list session, not the compact list NavEntry.
    // Keeping it above list/detail navigation preserves the exact viewport
    // when the list pane leaves composition while the reader is open.
    val articleListState = rememberLazyListState()
    val rawSnapshot = articlePagingItems.itemSnapshotList.items
    val reading = activeReading(state.settings.preferences?.reading ?: com.selffeed.android.network.ReadingSettings())
    var expanded by remember(selectedFeedId, selectedCategoryId, state.articles.savedOnly) {
        mutableStateOf(emptySet<String>())
    }
    val coverage = if (state.articles.savedOnly && controls != null) {
        controls.coverage.collectAsStateWithLifecycle(initialValue = SavedCoverage(emptySet(), 0)).value
    } else null
    var onlyDownloads by remember(state.articles.savedOnly) { mutableStateOf(false) }
    val offlineIds = coverage?.availableIds?.takeIf { onlyDownloads }
    val projection = remember(rawSnapshot, reading, expanded, offlineIds) {
        val rows = if (offlineIds == null) rawSnapshot else rawSnapshot.filter { it.id in offlineIds }
        projectStories(rows, reading, expanded)
    }
    androidx.compose.runtime.DisposableEffect(controls, projection.copies) {
        controls?.onGroups?.invoke(projection.copies)
        onDispose { controls?.onGroups?.invoke(emptyMap()) }
    }
    val queueHeader: (@Composable () -> Unit)? = when {
        coverage != null -> {
            { SavedDownloadStatus(coverage, !state.isOnline, onlyDownloads) { onlyDownloads = !onlyDownloads } }
        }
        controls != null && !state.articles.savedOnly &&
            (selectedFeedId == null && selectedCategoryId == null || state.isOnline && reading.olderDays > 0) -> {
            {
                Column {
                    if (selectedFeedId == null && selectedCategoryId == null) {
                        HistoryPanel(controls, reading, state.isOnline, selectedArticle?.id,
                            markRead = { actions.onToggleRead(it, true) }, open = actions.onOpenArticle)
                    }
                    if (state.isOnline && reading.olderDays > 0) OlderReadButton(selectedFeedId, selectedCategoryId)
                }
            }
        }
        else -> null
    }
    val articleSnapshot = projection.items
    val articleRefreshState = articlePagingItems.loadState.refresh
    LaunchedEffect(articleSnapshot, articleRefreshState) {
        // A completed Paging generation is authoritative even when it is
        // empty. Ignoring empty snapshots leaves the ViewModel holding rows
        // from the previous query until another scroll happens to publish a
        // non-empty window.
        settledArticleSnapshot(articleSnapshot, articleRefreshState)
            ?.let(actions.onArticleSnapshot)
    }
    val articleQueue = if (selectedArticle != null && state.articles.readerQueue.isNotEmpty()) {
        state.articles.readerQueue
    } else {
        articleSnapshot
    }
    val pagingSettled = articlePagingItems.loadState.refresh is LoadState.NotLoading
    // Paging can finish an append before its snapshot has reached the retained reader queue.
    val readerHasLatestPage = articleSnapshot.lastOrNull()?.let { last ->
        articleQueue.any { it.id == last.id }
    } ?: true
    val readerAtFeedStart = if (activeTab == HomeTab.SEARCH) {
        !state.search.loading && state.search.errorMessage == null
    } else {
        pagingSettled && articlePagingItems.loadState.prepend.endOfPaginationReached
    }
    val readerAtFeedEnd = if (activeTab == HomeTab.SEARCH) {
        !state.search.loading && !state.search.loadingMore && !state.search.hasMore &&
            !state.search.resultLimitReached && state.search.errorMessage == null
    } else {
        pagingSettled && readerHasLatestPage && articlePagingItems.loadState.append.endOfPaginationReached
    }
    val feedTabState = remember(
        state.feeds.categories,
        state.feeds.feeds,
        state.articles.hideRead,
        state.settings.stats?.totalUnread,
        selectedCategoryId,
        selectedFeedId,
        state.feeds.loading,
        state.feeds.lastImportSummary,
        state.feeds.importReadError,
        state.feeds.reorderingCategories,
        state.feeds.syncStatus,
        state.feeds.lifecycleActionFeedId,
        state.feeds.externalFeedUrl,
        state.feeds.syncHistoryByFeed,
        state.feeds.syncHistoryLoadingFeedId,
        state.feeds.syncHistoryErrorByFeed,
    ) {
        FeedTabState(
            categories = state.feeds.categories,
            feeds = state.feeds.feeds,
            hideRead = state.articles.hideRead,
            totalUnread = state.settings.stats?.totalUnread ?: 0,
            selectedCategoryId = selectedCategoryId,
            selectedFeedId = selectedFeedId,
            loading = state.feeds.loading,
            reorderingCategories = state.feeds.reorderingCategories,
            lastImportSummary = state.feeds.lastImportSummary,
            importReadError = state.feeds.importReadError,
            syncStatus = state.feeds.syncStatus,
            lifecycleActionFeedId = state.feeds.lifecycleActionFeedId,
            externalFeedUrl = state.feeds.externalFeedUrl,
            syncHistoryByFeed = state.feeds.syncHistoryByFeed,
            syncHistoryLoadingFeedId = state.feeds.syncHistoryLoadingFeedId,
            syncHistoryErrorByFeed = state.feeds.syncHistoryErrorByFeed,
        )
    }
    val articleTabState = remember(
        articleQueue,
        state.articles.articleStates,
        selectedArticle?.id,
        state.feeds.manualRefreshInProgress,
        state.feeds.syncInBackground,
        state.isOnline,
        state.feeds.feeds.size,
        state.articles.loading,
        state.settings.preferences?.density,
        selectedFeedId,
        state.feeds.feeds,
        state.articles.savedOnly,
        selectedCategoryId,
        state.articles.hideRead,
        state.articles.sort,
    ) {
        val selectedLifecycle = state.feeds.feeds
            .firstOrNull { it.id == selectedFeedId }
            ?.let(::feedLifecyclePresentation)
        ArticleTabState(
            articles = articleQueue,
            articleStates = state.articles.articleStates,
            selectedArticleId = selectedArticle?.id,
            isSyncingFeeds = state.feeds.syncInBackground,
            isManualRefreshInProgress = state.feeds.manualRefreshInProgress,
            density = DensityPreference.fromApiValue(state.settings.preferences?.density),
            isOffline = !state.isOnline,
            feedCount = state.feeds.feeds.size,
            refreshBlockedGuidance = selectedLifecycle?.takeIf { it.refreshBlocked }?.refreshGuidance,
            savedOnly = state.articles.savedOnly,
            queryKey = ArticlePageQuery(
                feedId = selectedFeedId,
                categoryId = selectedCategoryId,
                unreadOnly = state.articles.hideRead,
                savedOnly = state.articles.savedOnly,
                sort = state.articles.sort,
            ).remoteKey(),
        )
    }
    val searchArticleStates = if (state.chrome.activeTab == HomeTab.SEARCH) {
        state.articles.articleStates
    } else {
        emptyMap()
    }
    val searchTabState = remember(
        reading,
        searchArticleStates,
        state.search.query,
        state.search.results,
        selectedArticle?.id,
        state.search.hasMore,
        state.search.loading,
        state.search.loadingMore,
        state.search.selectedCategoryId,
        state.search.currentCategoryOnly,
        state.search.resultLimitReached,
        state.search.errorMessage,
        state.isOnline,
    ) {
        SearchTabState(
            query = state.search.query,
            results = state.search.results.withoutMuted(reading).map { it.withArticleFlags(searchArticleStates[it.id]) },
            selectedArticleId = selectedArticle?.id,
            hasMoreResults = state.search.hasMore,
            loadingResults = state.search.loading,
            loadingMoreResults = state.search.loadingMore,
            currentCategoryAvailable = state.search.selectedCategoryId != null,
            currentCategoryOnly = state.search.currentCategoryOnly,
            resultLimitReached = state.search.resultLimitReached,
            errorMessage = state.search.errorMessage,
            isOffline = !state.isOnline,
        )
    }
    val settingsTabState = remember(
        state.feeds.feeds,
        state.settings.preferences,
        state.settings.preferencesLoading,
        state.settings.preferencesLoadError,
        state.settings.stats,
        state.settings.authSessions,
        state.settings.adminRegistrationLocked,
        state.settings.adminUsers,
        state.isOnline,
        state.auth.passwordChangePending,
        state.auth.passwordChangeGeneration,
    ) {
        SettingsTabState(
            feeds = state.feeds.feeds,
            preferences = state.settings.preferences,
            preferencesLoading = state.settings.preferencesLoading,
            preferencesLoadError = state.settings.preferencesLoadError,
            stats = state.settings.stats,
            authSessions = state.settings.authSessions,
            adminRegistrationLocked = state.settings.adminRegistrationLocked,
            adminUsers = state.settings.adminUsers,
            isOnline = state.isOnline,
            passwordChangePending = state.auth.passwordChangePending,
            passwordChangeGeneration = state.auth.passwordChangeGeneration,
        )
    }
    val feedActions = remember(actions) {
        FeedTabActions(
            onHideReadChanged = actions.onHideReadChanged,
            onCategorySelected = actions.onCategorySelected,
            onFeedSelected = actions.onFeedSelected,
            onCreateCategory = actions.onCreateCategory,
            onUpdateCategory = actions.onUpdateCategory,
            onDeleteCategory = actions.onDeleteCategory,
            onMoveCategory = actions.onMoveCategory,
            onCreateFeed = actions.onCreateFeed,
            onUpdateFeed = actions.onUpdateFeed,
            onDeleteFeed = actions.onDeleteFeed,
            onImportOpml = actions.onImportOpml,
            onExportOpml = actions.onExportOpml,
            onDismissImportSummary = actions.onDismissImportSummary,
            onDismissImportReadError = actions.onDismissImportReadError,
            onSelectDiscoveryCandidate = actions.onSelectDiscoveryCandidate,
            onCancelFeedReplacement = actions.onCancelFeedReplacement,
            onConsumeExternalFeed = actions.onConsumeExternalFeed,
            onLoadFeedSyncHistory = actions.onLoadFeedSyncHistory,
            onRetryFeedSync = actions.onRetryFeedSync,
        )
    }
    val articleActions = remember(actions, offerUnreadUndo, controls) {
        ArticleTabActions(
            onRefresh = actions.onRefreshArticles,
            onOpenArticle = actions.onOpenArticle,
            onOpenArticleFromQueue = actions.onOpenArticleFromQueue,
            onToggleRead = { id, read ->
                actions.onToggleRead(id, read)
                // A list swipe must not add an unopened story to reading history.
                if (read && controls != null && controls.historyEntries.any { it.id == id }) controls.finish(id)
            },
            onToggleSaved = actions.onToggleSaved,
            onMarkedUnread = offerUnreadUndo,
            onArticleSnapshot = actions.onArticleSnapshot,
            onVisibleArticles = actions.onVisibleArticles,
        )
    }
    val searchActions = remember(actions) {
        SearchTabActions(
            onQueryChanged = actions.onSearchQueryChanged,
            onSearchRequested = actions.onSearchRequested,
            onOpenArticle = actions.onOpenArticle,
            onLoadMore = actions.onLoadMoreSearch,
            onCurrentCategoryOnlyChanged = actions.onSearchCurrentCategoryOnlyChanged,
            onToggleSaved = actions.onToggleSaved,
        )
    }
    val settingsActions = remember(actions) {
        SettingsTabActions(
            onThemeChanged = actions.onThemeChanged,
            onHideReadChanged = actions.onHideReadChanged,
            onSortChanged = actions.onSortChanged,
            onDensityChanged = actions.onDensityChanged,
            onTextSizeChanged = actions.onTextSizeChanged,
            onFontChanged = actions.onFontChanged,
            onAutoMarkReadModeChanged = actions.onAutoMarkReadModeChanged,
            onRevokeAuthSession = actions.onRevokeAuthSession,
            onRegistrationLockChanged = actions.onRegistrationLockChanged,
            onRetryFeedSync = actions.onRetryFeedSync,
            onCreateAdminUser = actions.onCreateAdminUser,
            onUpdateAdminUser = actions.onUpdateAdminUser,
            onResetAdminPassword = actions.onResetAdminPassword,
            onChangePassword = actions.onChangePassword,
            onLogout = actions.onLogout,
            onRetryPreferences = actions.onRetryPreferences,
        )
    }
    // Changing account or server creates fresh collectors, even for reused article IDs.
    val scopedOfflineText = remember(state.auth.user?.id, state.auth.apiBaseUrl, observeOfflineText) {
        { articleId: String -> observeOfflineText(articleId) }
    }
    val readerContent: @Composable (Boolean, (Boolean) -> Unit) -> Unit =
        { preferHtml, onPreferHtmlChanged ->
            var lastReader by remember(state.auth.user?.id, state.auth.apiBaseUrl) {
                mutableStateOf<PresentedReader?>(null)
            }
            val currentReader = selectedArticle?.let { article ->
                PresentedReader(
                    article = article,
                    queue = articleQueue,
                    details = state.articles.readerDetails,
                    loadError = state.articles.articleLoadError?.resolve(),
                    atStart = readerAtFeedStart,
                    atEnd = readerAtFeedEnd,
                )
            }
            // Selection clears before NavDisplay animates the entry out.
            // Retain its content inside that entry until it is disposed.
            if (currentReader != null) SideEffect { lastReader = currentReader }
            (currentReader ?: lastReader)?.let { reader ->
                ArticleReaderPane(
                    isVisible = readerVisible,
                    isOnline = state.isOnline,
                    atFeedStart = reader.atStart,
                    atFeedEnd = reader.atEnd,
                    onArticleBodyReady = onArticleBodyReady,
                    articles = reader.queue,
                    articleStates = state.articles.articleStates,
                    selectedArticle = reader.article,
                    loadError = reader.loadError,
                    prefetchedArticles = reader.details,
                    observeOfflineText = scopedOfflineText,
                    onOpenOriginal = { openedArticle ->
                        if (readerVisible) {
                            openedArticle.canonicalUrl?.let { url ->
                                openExternalUrl(context, url, session = customTabsPrewarmer?.session)
                            }
                        }
                    },
                    onToggleRead = {
                        if (readerVisible) {
                            toggleReadWithUndo(selectedArticle.id, !selectedArticle.isRead)
                        }
                    },
                    onToggleSaved = {
                        if (readerVisible) {
                            actions.onToggleSaved(selectedArticle.toArticleListItem(), !selectedArticle.isSaved)
                        }
                    },
                    onArticleSelected = { if (readerVisible) actions.onOpenArticle(it) },
                    onVisibleArticleChanged = { articleId ->
                        if (readerVisible) {
                            actions.onReaderPageChanged(articleId)
                            // Access the tail to send a Paging load hint as
                            // the reader approaches the end of the queue.
                            if (shouldPrefetchNextReaderPage(articleId, reader.queue)) {
                                articlePagingItems.lastIndexOrNull()?.let { lastIndex ->
                                    articlePagingItems[lastIndex]
                                }
                            }
                        }
                    },
                    onArticleDisplayed = actions.onArticleDisplayed,
                    onArticleCompleted = actions.onArticleCompleted,
                    appearance = state.settings.preferences?.toReaderAppearance()
                        ?: ReaderAppearance(),
                    preferHtml = preferHtml,
                    onPreferHtmlChanged = onPreferHtmlChanged,
                )
            }
        }

    ModalNavigationDrawer(
        drawerState = drawerState,
        drawerContent = {
            ModalDrawerSheet(
                drawerContainerColor = MaterialTheme.colorScheme.surface,
                drawerContentColor = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.width(320.dp),
            ) {
                FeedsTab(
                    feedTabState,
                    feedActions,
                    onSelect = { scope.launch { drawerState.close() } })
            }
        },
    ) {
        Scaffold(
            modifier = Modifier.fillMaxSize(),
            containerColor = MaterialTheme.colorScheme.background,
            snackbarHost = {
                SnackbarHost(hostState = snackbarHostState) { data ->
                    val colors = MaterialTheme.colorScheme
                    val container = colors.surfaceContainerHigh
                    val actionContrast = ColorUtils.calculateContrast(colors.primary.toArgb(), container.toArgb())
                    Snackbar(
                        snackbarData = data,
                        shape = RectangleShape,
                        containerColor = container,
                        contentColor = colors.onSurface,
                        actionColor = if (actionContrast >= 4.5) colors.primary else colors.onSurface,
                    )
                }
            },
            topBar = {
                AppTopBar(
                    activeTab = activeTab,
                    selectedArticle = selectedArticle,
                    currentLabel = topBarText,
                    showMarkAllRead = activeTab == HomeTab.ARTICLES &&
                            selectedArticle == null &&
                            articleQueue.isNotEmpty(),
                    isOnline = state.isOnline,
                    onTitleClick = if (activeTab in setOf(HomeTab.ARTICLES, HomeTab.SAVED) && selectedArticle == null) {
                        {
                            if (articleListState.firstVisibleItemIndex > 0 || articleListState.firstVisibleItemScrollOffset > 0) {
                                scope.launch { articleListState.animateScrollToItem(0) }
                            }
                        }
                    } else null,
                    onOpenDrawer = { scope.launch { drawerState.open() } },
                    onMarkAllRead = { confirmMarkAllRead = true },
                    onBack = actions.onCloseArticle,
                    onOpenReaderTypography = { showReaderTypographySheet = true },
                    onToggleRead = {
                        selectedArticle?.let { article ->
                            toggleReadWithUndo(article.id, !article.isRead)
                        }
                    },
                    onToggleSaved = {
                        selectedArticle?.let { article ->
                            actions.onToggleSaved(article.toArticleListItem(), !article.isSaved)
                        }
                    },
                    onShare = {
                        selectedArticle?.let { article ->
                            shareArticle(context, article.title, article.canonicalUrl)
                        }
                    },
                )
            },
            bottomBar = {
                Column {
                    // Automatic read updates briefly enter the sync queue on every
                    // swipe. Showing that progress resizes the reader for no user action.
                    if (!readerVisible || !state.isOnline) {
                        key(state.auth.user?.id, state.auth.apiBaseUrl) {
                            ArticleSyncStatusLine(state.isOnline, pendingArticleChanges, onRetryPendingChanges)
                        }
                    }
                    state.articles.undo?.let { receipt ->
                        if (controls != null) UndoLine(receipt, controls.undo)
                    }
                    AppBottomBar(
                        activeTab = activeTab,
                        onTabSelected = { tab ->
                            if (tab == activeTab && tab in setOf(HomeTab.ARTICLES, HomeTab.SAVED) && selectedArticle == null) {
                                if (articleListState.firstVisibleItemIndex > 0 || articleListState.firstVisibleItemScrollOffset > 0) {
                                    scope.launch { articleListState.animateScrollToItem(0) }
                                }
                            } else {
                                actions.onTabSelected(tab)
                            }
                        },
                    )
                }
            },
        ) { paddingValues ->
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(paddingValues)
                    .clipToBounds(),
            ) {
                AnimatedContent(
                    targetState = activeTab,
                    contentKey = { tab -> if (tab == HomeTab.SAVED) HomeTab.ARTICLES else tab },
                    transitionSpec = {
                        (fadeIn(tween(135, easing = ReadingMotionEasing)) togetherWith
                            fadeOut(tween(110))) using null
                    },
                    label = "android-main-tabs",
                ) { tab ->
                    when (tab) {
                        HomeTab.ARTICLES, HomeTab.SAVED -> {
                            ArticleListDetailNavigation(
                                selectedArticleId = selectedArticle?.id,
                                onCloseArticle = actions.onCloseArticle,
                                listContent = { openReaderImmediately ->
                                    val immediateArticleActions =
                                        remember(articleActions, openReaderImmediately) {
                                            articleActions.copy(
                                                onOpenArticle = { articleId ->
                                                    openReaderImmediately()
                                                    articleActions.onOpenArticle(articleId)
                                                },
                                                onOpenArticleFromQueue = { articleId, queue ->
                                                    openReaderImmediately()
                                                    articleActions.onOpenArticleFromQueue(
                                                        articleId,
                                                        queue
                                                    )
                                                },
                                            )
                                        }
                                    ArticlesTab(
                                        state = articleTabState,
                                        actions = immediateArticleActions,
                                        pagedArticles = articlePagingItems,
                                        presented = articleSnapshot,
                                        sourceCounts = projection.counts,
                                        expanded = expanded,
                                        onToggleSources = { id ->
                                            expanded = if (id in expanded) expanded - id else expanded + id
                                        },
                                        queueHeader = queueHeader,
                                        listState = articleListState,
                                        observeOfflineText = scopedOfflineText,
                                    )
                                },
                                detailContent = readerContent,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }

                        HomeTab.SEARCH -> SearchTab(searchTabState, searchActions, scopedOfflineText)
                        HomeTab.SETTINGS -> SettingsTab(settingsTabState, settingsActions)
                        HomeTab.STATS -> StatsTab(settingsTabState, settingsActions)
                        HomeTab.FEEDS -> FeedsTab(
                            feedTabState,
                            feedActions,
                            onSelect = { actions.onTabSelected(HomeTab.ARTICLES) })
                    }
                }
            }
        }
    }

    if (confirmMarkAllRead) {
        AlertDialog(
            onDismissRequest = { confirmMarkAllRead = false },
            title = { Text(stringResource(R.string.article_mark_all_title)) },
            text = { Text(stringResource(if (state.isOnline) R.string.article_mark_all_detail else R.string.article_mark_all_offline_detail)) },
            dismissButton = {
                androidx.compose.material3.TextButton(onClick = { confirmMarkAllRead = false }) {
                    Text(stringResource(R.string.action_cancel))
                }
            },
            confirmButton = {
                androidx.compose.material3.TextButton(onClick = {
                    actions.onArticleSnapshot(articlePagingItems.itemSnapshotList.items)
                    actions.onMarkAllRead()
                    confirmMarkAllRead = false
                }) { Text(stringResource(R.string.article_mark_all_action)) }
            },
        )
    }

    if (showReaderTypographySheet && selectedArticle != null) {
        val currentAppearance = state.settings.preferences?.toReaderAppearance() ?: ReaderAppearance()
        ReaderTypographySheet(
            appearance = currentAppearance,
            onFontChanged = actions.onFontChanged,
            onTextSizeChanged = actions.onTextSizeChanged,
            onDismiss = { showReaderTypographySheet = false },
        )
    }

}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun ReaderTypographySheet(
    appearance: ReaderAppearance,
    onFontChanged: (ReaderFontPreference) -> Unit,
    onTextSizeChanged: (Int) -> Unit,
    onDismiss: () -> Unit,
) {
    val sliderState = remember(appearance.boundedTextSizeSp) {
        SliderState(
            value = appearance.boundedTextSizeSp.toFloat().coerceIn(12f, 24f),
            trackRange = 12f..24f,
        )
    }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = MaterialTheme.colorScheme.surface,
        contentColor = MaterialTheme.colorScheme.onSurface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(
                text = stringResource(R.string.reader_typography_title),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = stringResource(R.string.settings_reader_font),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    ReaderFontPreference.entries.forEach { font ->
                        val labelRes = when (font) {
                            ReaderFontPreference.SYSTEM -> R.string.reader_font_system
                            ReaderFontPreference.SANS -> R.string.reader_font_sans_serif
                            ReaderFontPreference.SERIF -> R.string.reader_font_serif
                            ReaderFontPreference.MONOSPACE -> R.string.reader_font_monospace
                        }
                        FilterChip(
                            selected = appearance.font == font,
                            onClick = { onFontChanged(font) },
                            label = { Text(stringResource(labelRes), maxLines = 1) },
                        )
                    }
                }
            }
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.settings_reader_text_size),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        text = stringResource(R.string.settings_text_size_sp, kotlin.math.round(sliderState.value).toInt()),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                }
                Slider(
                    state = sliderState,
                    onValueChange = { sliderState.value = it },
                    onValueChangeFinished = {
                        onTextSizeChanged(kotlin.math.round(sliderState.value).toInt())
                    },
                )
            }
        }
    }
}

private data class PresentedReader(
    val article: ArticleDetail,
    val queue: List<ArticleListItem>,
    val details: Map<String, ArticleDetail>,
    val loadError: String?,
    val atStart: Boolean,
    val atEnd: Boolean,
)

internal fun settledArticleSnapshot(
    snapshot: List<ArticleListItem>,
    refreshState: LoadState,
): List<ArticleListItem>? = snapshot.takeIf { refreshState is LoadState.NotLoading }

internal fun shouldPrefetchNextReaderPage(
    visibleArticleId: String,
    readerQueue: List<ArticleListItem>,
): Boolean {
    val visibleIndex = readerQueue.indexOfFirst { it.id == visibleArticleId }
    return visibleIndex >= 0 && visibleIndex >= readerQueue.size - READER_PAGE_PREFETCH_DISTANCE
}

internal fun shouldOfferUnreadUndo(isRead: Boolean): Boolean = !isRead

private fun <T : Any> androidx.paging.compose.LazyPagingItems<T>.lastIndexOrNull(): Int? =
    (itemCount - 1).takeIf { it >= 0 }

private const val READER_PAGE_PREFETCH_DISTANCE = 8

@Composable
internal fun LoadingScreen() {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background),
        contentAlignment = Alignment.Center,
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            CircularProgressIndicator(color = MaterialTheme.colorScheme.primary)
            Spacer(modifier = Modifier.height(16.dp))
            Text(
                text = stringResource(R.string.loading_reading_workspace),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/**
 * Tiny 8dp dot indicating offline state. Kept minimal so it doesn't
 * compete with the title; the dot's color is the theme's error tone so it
 * reads as a warning without text.
 */
@Composable
private fun OnlineDot() {
    val offlineDescription = stringResource(R.string.cd_offline)
    Box(
        modifier = Modifier
            .size(8.dp)
            .clip(CircleShape)
            .background(MaterialTheme.colorScheme.error)
            .semantics { contentDescription = offlineDescription },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AppTopBar(
    activeTab: HomeTab,
    selectedArticle: ArticleDetail?,
    currentLabel: String,
    showMarkAllRead: Boolean,
    isOnline: Boolean,
    onTitleClick: (() -> Unit)? = null,
    onOpenDrawer: () -> Unit,
    onMarkAllRead: () -> Unit,
    onBack: () -> Unit,
    onOpenReaderTypography: () -> Unit = {},
    onToggleRead: () -> Unit,
    onToggleSaved: () -> Unit,
    onShare: () -> Unit,
) {
    val isArticleSelected =
        activeTab in setOf(HomeTab.ARTICLES, HomeTab.SAVED) && selectedArticle != null
    // The Navigation 3 list-detail scene keeps the list visible at this
    // width, so a Back button would be redundant and could incorrectly send
    // a search-origin reader away from its visible context. System Back still
    // follows the Navigation 3 stack.
    val showReaderBack = isArticleSelected && LocalWindowInfo.current.containerDpSize.width < 600.dp

    val titleContent: @Composable () -> Unit = {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = if (onTitleClick != null) Modifier.clickable(onClick = onTitleClick) else Modifier,
        ) {
            Text(
                text = currentLabel,
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            if (!isOnline) {
                Spacer(modifier = Modifier.width(8.dp))
                OnlineDot()
            }
        }
    }
    val navigationContent: @Composable () -> Unit = {
        if (showReaderBack) {
            IconButton(onClick = onBack) {
                Icon(
                    Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = stringResource(R.string.cd_back_to_article_list),
                )
            }
        } else {
            IconButton(onClick = onOpenDrawer) {
                Icon(
                    Icons.Default.Menu,
                    contentDescription = stringResource(R.string.cd_open_feeds)
                )
            }
        }
    }
    val actionsContent: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit = {
        if (isArticleSelected) {
            val haptic = LocalHapticFeedback.current
            IconButton(onClick = onOpenReaderTypography) {
                Icon(
                    Icons.Default.TextFields,
                    contentDescription = stringResource(R.string.cd_reader_typography),
                )
            }
            IconButton(
                onClick = {
                    haptic.performHapticFeedback(
                        if (selectedArticle.isSaved) HapticFeedbackType.ToggleOff else HapticFeedbackType.ToggleOn,
                    )
                    onToggleSaved()
                },
            ) {
                ArticleBookmarkIcon(
                    articleId = selectedArticle.id,
                    isSaved = selectedArticle.isSaved,
                    unsavedColor = MaterialTheme.colorScheme.onSurface,
                )
            }
            IconButton(onClick = onShare) {
                Icon(
                    Icons.Default.Share,
                    contentDescription = stringResource(R.string.cd_share_article)
                )
            }
            IconButton(
                onClick = {
                    haptic.performHapticFeedback(
                        if (selectedArticle.isRead) HapticFeedbackType.ToggleOff else HapticFeedbackType.ToggleOn,
                    )
                    onToggleRead()
                },
            ) {
                val isRead = selectedArticle.isRead
                val icon = if (isRead) Icons.Default.MarkEmailRead else Icons.Default.Email
                val description = stringResource(
                    if (isRead) R.string.article_mark_as_unread else R.string.article_mark_as_read,
                )
                Icon(
                    imageVector = icon,
                    contentDescription = description,
                    tint = if (isRead) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                )
            }
        } else if (showMarkAllRead) {
            IconButton(onClick = onMarkAllRead) {
                Icon(
                    Icons.Default.MarkEmailRead,
                    contentDescription = stringResource(R.string.article_mark_all_cd),
                )
            }
        } else {
            Spacer(modifier = Modifier.width(48.dp))
        }
    }
    val barColors = TopAppBarDefaults.topAppBarColors(
        containerColor = MaterialTheme.colorScheme.background,
        titleContentColor = MaterialTheme.colorScheme.onSurface,
        navigationIconContentColor = MaterialTheme.colorScheme.onSurface,
        actionIconContentColor = MaterialTheme.colorScheme.onSurface,
    )
    val barModifier = Modifier.windowInsetsPadding(WindowInsets.statusBars)

    // Use a start-aligned TopAppBar in reader mode so 4 action icons do not
    // symmetrically crush the title on narrow phones.
    if (isArticleSelected) {
        TopAppBar(
            title = titleContent,
            navigationIcon = navigationContent,
            actions = actionsContent,
            colors = barColors,
            modifier = barModifier,
        )
    } else {
        CenterAlignedTopAppBar(
            title = titleContent,
            navigationIcon = navigationContent,
            actions = actionsContent,
            colors = barColors,
            modifier = barModifier,
        )
    }
}

@Composable
private fun AppBottomBar(
    activeTab: HomeTab,
    onTabSelected: (HomeTab) -> Unit,
) {
    val activeIndex = BottomTab.entries.indexOfFirst { it.tab == activeTab }
    val position by animateFloatAsState(
        targetValue = activeIndex.coerceAtLeast(0).toFloat(),
        animationSpec = tween(220, easing = ReadingMotionEasing),
        label = "selected-tab-position",
    )
    val colors = MaterialTheme.colorScheme

    Row(
        Modifier
            .fillMaxWidth()
            .background(colors.surface)
            .windowInsetsPadding(WindowInsets.navigationBars)
            .drawWithContent {
                drawContent()
                val borderY = 0.5.dp.toPx()
                drawLine(colors.outline, Offset(0f, borderY), Offset(size.width, borderY), 1.dp.toPx())
                if (activeIndex >= 0) {
                    val fromStart = size.width * (position + 0.5f) / BottomTab.entries.size
                    val center = if (layoutDirection == LayoutDirection.Ltr) fromStart else size.width - fromStart
                    val halfWidth = 12.dp.toPx()
                    val y = 1.dp.toPx()
                    drawLine(colors.primary, Offset(center - halfWidth, y), Offset(center + halfWidth, y), 2.dp.toPx())
                }
            }
            .selectableGroup(),
    ) {
        for (destination in BottomTab.entries) {
            val selected = destination.tab == activeTab
            val tint = if (selected) colors.onSurface else colors.onSurfaceVariant
            Column(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 56.dp)
                    .selectable(
                        selected = selected,
                        role = Role.Tab,
                        onClick = { onTabSelected(destination.tab) },
                    )
                    .padding(horizontal = 2.dp, vertical = 8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Box(Modifier.clearAndSetSemantics {}) {
                    Icon(
                        imageVector = if (destination.tab == HomeTab.SAVED && selected) {
                            Icons.Default.Bookmark
                        } else destination.icon,
                        contentDescription = stringResource(destination.description),
                        tint = tint,
                        modifier = Modifier.size(20.dp),
                    )
                }
                Spacer(Modifier.height(3.dp))
                Text(
                    text = stringResource(destination.label),
                    style = MaterialTheme.typography.labelSmall,
                    color = tint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

private enum class BottomTab(
    val tab: HomeTab,
    @param:StringRes val label: Int,
    @param:StringRes val description: Int,
    val icon: ImageVector,
) {
    Articles(HomeTab.ARTICLES, R.string.nav_articles, R.string.cd_articles_tab, Icons.Default.GridView),
    Saved(HomeTab.SAVED, R.string.nav_saved, R.string.cd_saved_tab, Icons.Outlined.BookmarkBorder),
    Search(HomeTab.SEARCH, R.string.nav_search, R.string.cd_search_tab, Icons.Default.Search),
    Feeds(HomeTab.FEEDS, R.string.nav_feeds, R.string.cd_feeds_tab, Icons.Default.RssFeed),
    Settings(HomeTab.SETTINGS, R.string.nav_settings, R.string.cd_settings_tab, Icons.Outlined.Settings),
}

private fun topBarLabel(
    activeTab: HomeTab,
    selectedArticle: ArticleDetail?,
    readerFeedTitle: String?,
    selectedFeedId: String?,
    selectedCategoryId: String?,
    feeds: List<FeedWithCounts>,
    categories: List<CategoryWithCounts>,
): PresentationText = when (activeTab) {
    HomeTab.ARTICLES -> when {
        selectedArticle != null -> PresentationText.dynamic(
            readerFeedTitle ?: selectedArticle.feedTitle
        )

        selectedFeedId != null -> feeds.find { it.id == selectedFeedId }?.title
            ?.let(PresentationText::dynamic)
            ?: PresentationText.resource(R.string.title_feed_fallback)

        selectedCategoryId != null -> categories.find { it.id == selectedCategoryId }?.name
            ?.let(PresentationText::dynamic)
            ?: PresentationText.resource(R.string.title_category_fallback)

        else -> PresentationText.resource(R.string.title_all_feeds)
    }

    HomeTab.SAVED -> if (selectedArticle != null) {
        PresentationText.dynamic(readerFeedTitle ?: selectedArticle.feedTitle)
    } else {
        PresentationText.resource(R.string.title_saved)
    }

    HomeTab.SEARCH -> PresentationText.resource(R.string.nav_search)
    HomeTab.FEEDS -> PresentationText.resource(R.string.title_manage_feeds)
    HomeTab.SETTINGS -> PresentationText.resource(R.string.nav_settings)
    HomeTab.STATS -> PresentationText.resource(R.string.nav_stats)
}

internal fun ArticlesUiState.currentReaderFeedTitle(): String? {
    val articleId = visibleReaderArticleId ?: selectedArticle?.id ?: return null
    return readerQueue.firstOrNull { it.id == articleId }?.feedTitle
        ?: readerDetails[articleId]?.feedTitle
        ?: items.firstOrNull { it.id == articleId }?.feedTitle
        ?: selectedArticle?.takeIf { it.id == articleId }?.feedTitle
}

@Composable
internal fun AuthScreen(
    mode: AuthMode,
    apiBaseUrl: String,
    registrationEnabled: Boolean,
    errorMessage: PresentationText?,
    onModeChange: (AuthMode) -> Unit,
    onLogin: (String, String, String) -> Unit,
    onRegister: (String, String, String) -> Unit,
    onLocalServerAccessGranted: () -> Unit = {},
) {
    val autofillManager = LocalAutofillManager.current
    val serverUrl = rememberSaveable(apiBaseUrl, saver = TextFieldState.Saver) { TextFieldState() }
    val email = rememberTextFieldState()
    val password = remember { TextFieldState() }
    val configuredServer = apiBaseUrl.trim()
    val serverPlaceholder = configuredServer.ifEmpty {
        stringResource(R.string.auth_server_placeholder)
    }
    val resolvedErrorMessage = errorMessage?.resolve().orEmpty()
    val submit = {
        val submittedServer = serverUrl.text.toString().trim().ifEmpty { configuredServer }
        val submittedEmail = email.text.toString()
        val submittedPassword = password.text.toString()
        autofillManager?.commit()
        if (mode == AuthMode.LOGIN) {
            onLogin(submittedEmail, submittedPassword, submittedServer)
        } else {
            onRegister(submittedEmail, submittedPassword, submittedServer)
        }
        password.clearText()
        password.undoState.clearHistory()
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .imePadding()
            .verticalScroll(rememberScrollState())
            .background(
                Brush.verticalGradient(
                    colors = listOf(
                        MaterialTheme.colorScheme.background,
                        MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
                    ),
                ),
            )
            .padding(20.dp),
        contentAlignment = Alignment.Center,
    ) {
        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(32.dp),
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
            border = androidx.compose.foundation.BorderStroke(
                1.dp,
                MaterialTheme.colorScheme.outline.copy(alpha = 0.4f)
            ),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(64.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Image(
                        painter = painterResource(R.drawable.ic_self_feed_logo),
                        contentDescription = stringResource(R.string.cd_app_logo),
                        modifier = Modifier.size(56.dp),
                    )
                }
                Text(
                    stringResource(R.string.app_name),
                    style = MaterialTheme.typography.headlineMedium,
                    fontWeight = FontWeight.Bold,
                )
                Text(
                    stringResource(R.string.auth_tagline),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(
                        selected = mode == AuthMode.LOGIN,
                        onClick = { onModeChange(AuthMode.LOGIN) },
                        label = { Text(stringResource(R.string.auth_login)) },
                    )
                    if (registrationEnabled) {
                        FilterChip(
                            selected = mode == AuthMode.REGISTER,
                            onClick = { onModeChange(AuthMode.REGISTER) },
                            label = { Text(stringResource(R.string.auth_register)) },
                        )
                    }
                }

                OutlinedTextField(
                    state = serverUrl,
                    label = { Text(stringResource(R.string.auth_server)) },
                    placeholder = { Text(serverPlaceholder) },
                    leadingIcon = {
                        Icon(
                            Icons.Default.RssFeed,
                            contentDescription = stringResource(R.string.auth_server_address),
                        )
                    },
                    modifier = Modifier.fillMaxWidth(),
                    lineLimits = TextFieldLineLimits.SingleLine,
                    shape = RoundedCornerShape(20.dp),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Uri,
                        imeAction = ImeAction.Next,
                    ),
                )
                LocalServerAccessButton(onGranted = onLocalServerAccessGranted)
                OutlinedTextField(
                    state = email,
                    label = { Text(stringResource(R.string.auth_email)) },
                    leadingIcon = {
                        Icon(
                            Icons.Default.Email,
                            contentDescription = stringResource(R.string.auth_email_address),
                        )
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics {
                            contentType = ContentType.EmailAddress + ContentType.Username
                        },
                    lineLimits = TextFieldLineLimits.SingleLine,
                    shape = RoundedCornerShape(20.dp),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Email,
                        imeAction = ImeAction.Next,
                    ),
                )
                OutlinedSecureTextField(
                    state = password,
                    label = { Text(stringResource(R.string.auth_password)) },
                    leadingIcon = {
                        Icon(
                            Icons.Default.Password,
                            contentDescription = stringResource(R.string.auth_password),
                        )
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics {
                            contentType = if (mode == AuthMode.LOGIN) {
                                ContentType.Password
                            } else {
                                ContentType.NewPassword
                            }
                        },
                    textObfuscationMode = TextObfuscationMode.Hidden,
                    shape = RoundedCornerShape(20.dp),
                    keyboardOptions = KeyboardOptions(
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Password,
                        imeAction = ImeAction.Done
                    ),
                    onKeyboardAction = { submit() },
                )
                AnimatedVisibility(visible = resolvedErrorMessage.isNotBlank()) {
                    Text(
                        text = resolvedErrorMessage,
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                Button(
                    onClick = submit,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(22.dp),
                ) {
                    Text(
                        stringResource(
                            if (mode == AuthMode.LOGIN) R.string.auth_continue else R.string.auth_create_account,
                        ),
                    )
                }
            }
        }
    }
}
