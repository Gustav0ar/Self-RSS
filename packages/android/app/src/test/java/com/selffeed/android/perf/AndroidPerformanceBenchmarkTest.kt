package com.selffeed.android.perf

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import coil3.ImageLoader
import com.selffeed.android.data.ApiSession
import com.selffeed.android.data.RssRepository
import com.selffeed.android.data.SessionStore
import com.selffeed.android.data.local.LOCAL_DATABASE_MIGRATIONS
import com.selffeed.android.data.local.LocalDatabase
import com.selffeed.android.data.local.LocalStore
import com.selffeed.android.data.local.OfflineMediaCache
import com.selffeed.android.data.local.extractArticleMediaUrls
import com.selffeed.android.data.remote.ArticleRemoteDataSource
import com.selffeed.android.data.remote.AuthRemoteDataSource
import com.selffeed.android.data.remote.FeedRemoteDataSource
import com.selffeed.android.data.remote.SearchRemoteDataSource
import com.selffeed.android.data.remote.SettingsRemoteDataSource
import com.selffeed.android.network.ApiEnvelope
import com.selffeed.android.network.ApiListResponse
import com.selffeed.android.network.ArticleDetail
import com.selffeed.android.network.ArticleListItem
import com.selffeed.android.network.ArticleMedia
import com.selffeed.android.network.ArticleStateSnapshot
import com.selffeed.android.network.CategoryTreeResponse
import com.selffeed.android.network.CategoryWithCounts
import com.selffeed.android.network.FeedWithCounts
import com.selffeed.android.network.NetworkModule
import com.selffeed.android.network.NetworkMonitor
import com.selffeed.android.network.RssApi
import com.selffeed.android.network.SessionRefreshCoordinator
import com.selffeed.android.network.rewriteApiRequestUrl
import com.selffeed.android.ui.ReaderAppearance
import com.selffeed.android.ui.components.ReaderContentPreparer
import com.selffeed.android.ui.components.ReaderHtmlColors
import com.selffeed.android.ui.components.ReaderHtmlInput
import com.selffeed.android.ui.components.buildReaderHtmlDocument
import com.selffeed.android.ui.components.estimateReadingMinutes
import com.selffeed.android.ui.components.readerTextBlocks
import com.selffeed.android.ui.feedLifecyclePresentation
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.encodeToString
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.ceil
import kotlin.math.roundToLong

/**
 * Comprehensive JVM + Robolectric + real Room SQLite benchmark suite covering
 * Android persistence, FTS4 search, reader HTML/text preparation, repository caching,
 * lock contention, serialization, URL rewriting, and media cache paths.
 *
 * Runs as a fast 1-iteration smoke verification in normal unit tests, and executes
 * full warmup + measured iterations writing JSON output when `SELFFEED_BENCHMARK=1`.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class AndroidPerformanceBenchmarkTest {
    private val json = NetworkModule.provideJson()
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val fullMode: Boolean = System.getenv("SELFFEED_BENCHMARK") == "1"
    private val outPath: String? = System.getenv("SELFFEED_BENCHMARK_OUT")

    private data class MetricRecord(
        val name: String,
        val unit: String,
        val median: Double,
        val p95: Double,
        val mean: Double,
        val min: Double,
        val max: Double,
        val samples: Int,
        val meta: Map<String, Any> = emptyMap(),
    )

    private fun round3(v: Double): Double = (v * 1000.0).roundToLong() / 1000.0

    private fun summarize(
        name: String,
        samples: List<Double>,
        unit: String = "ms",
        meta: Map<String, Any> = emptyMap(),
    ): MetricRecord {
        val sorted = samples.sorted()
        val mid = sorted.size / 2
        val median = if (sorted.isEmpty()) 0.0
        else if (sorted.size % 2 == 1) sorted[mid]
        else (sorted[mid - 1] + sorted[mid]) / 2.0
        val p95Idx = (ceil(0.95 * sorted.size).toInt() - 1).coerceIn(0, (sorted.size - 1).coerceAtLeast(0))
        val p95 = if (sorted.isEmpty()) 0.0 else sorted[p95Idx]
        val mean = if (sorted.isEmpty()) 0.0 else sorted.sum() / sorted.size
        return MetricRecord(
            name = name,
            unit = unit,
            median = round3(median),
            p95 = round3(p95),
            mean = round3(mean),
            min = round3(sorted.firstOrNull() ?: 0.0),
            max = round3(sorted.lastOrNull() ?: 0.0),
            samples = sorted.size,
            meta = meta,
        )
    }

    private fun measureSync(
        name: String,
        warmup: Int,
        iterations: Int,
        meta: Map<String, Any> = emptyMap(),
        block: () -> Unit,
    ): MetricRecord {
        val w = if (fullMode) warmup else 0
        val n = if (fullMode) iterations else 1
        repeat(w) { block() }
        val samples = ArrayList<Double>(n)
        repeat(n) {
            val t0 = System.nanoTime()
            block()
            samples += (System.nanoTime() - t0) / 1_000_000.0
        }
        return summarize(name, samples, "ms", meta)
    }

    private suspend fun measureSuspend(
        name: String,
        warmup: Int,
        iterations: Int,
        meta: Map<String, Any> = emptyMap(),
        block: suspend () -> Unit,
    ): MetricRecord {
        val w = if (fullMode) warmup else 0
        val n = if (fullMode) iterations else 1
        repeat(w) { block() }
        val samples = ArrayList<Double>(n)
        repeat(n) {
            val t0 = System.nanoTime()
            block()
            samples += (System.nanoTime() - t0) / 1_000_000.0
        }
        return summarize(name, samples, "ms", meta)
    }

    private fun loadLongHtmlFixture(): String {
        val candidates = listOf(
            File("src/androidTest/assets/android-review/long.html"),
            File("app/src/androidTest/assets/android-review/long.html"),
            File("packages/android/app/src/androidTest/assets/android-review/long.html"),
        )
        val file = candidates.firstOrNull { it.exists() }
        if (file != null) return file.readText()
        // Fallback generator matching ~150KB realistic article HTML
        return buildString {
            append("<article><h1>Benchmark Long Article</h1>")
            repeat(180) { i ->
                append("<h2>Section $i: Deep Android Performance Engineering</h2>")
                append("<p>Paragraph $i covers Room query batching, FTS4 full-table scans, Jetpack Compose recomposition, and WebView layout thrashing. See <a href=\"https://example.com/posts/$i\">reference $i</a>.</p>")
                append("<figure><img src=\"https://cdn.example.com/img-$i.jpg\" srcset=\"https://cdn.example.com/img-$i-480.jpg 480w, https://cdn.example.com/img-$i-1080.jpg 1080w, https://cdn.example.com/img-$i-2160.jpg 2160w\" /></figure>")
                append("<ul><li>Item A for section $i</li><li>Item B for section $i</li></ul>")
            }
            append("</article>")
        }
    }

    private fun sampleCategories(rootCount: Int = 5, childrenPerRoot: Int = 2): Pair<List<CategoryWithCounts>, List<FeedWithCounts>> {
        val categories = mutableListOf<CategoryWithCounts>()
        val feeds = mutableListOf<FeedWithCounts>()
        var feedSeq = 0
        for (r in 0 until rootCount) {
            val children = mutableListOf<CategoryWithCounts>()
            for (c in 0 until childrenPerRoot) {
                val childId = "cat-$r-$c"
                for (f in 0 until 2) {
                    val idx = feedSeq++
                    feeds += FeedWithCounts(
                        id = "feed-$idx",
                        categoryId = childId,
                        title = "Feed $idx",
                        siteUrl = "https://feed-$idx.example.com",
                        feedUrl = "https://feed-$idx.example.com/rss.xml",
                        pollingIntervalMinutes = 15,
                        syncStatus = if (idx % 5 == 0) "error" else "idle",
                        lifecycleStatus = if (idx % 7 == 0) "pending" else "active",
                        nextEligibleFetchAt = "2026-12-09T18:00:00Z",
                        lastSyncError = if (idx % 5 == 0) "HTTP 502" else null,
                        unreadCount = 20,
                    )
                }
                children += CategoryWithCounts(
                    id = childId,
                    parentCategoryId = "cat-$r",
                    name = "Subcategory $r.$c",
                    slug = "sub-$r-$c",
                    sortOrder = c,
                    feedCount = 2,
                    unreadCount = 40,
                    children = emptyList(),
                )
            }
            categories += CategoryWithCounts(
                id = "cat-$r",
                parentCategoryId = null,
                name = "Root Category $r",
                slug = "root-$r",
                sortOrder = r,
                feedCount = childrenPerRoot * 2,
                unreadCount = childrenPerRoot * 40,
                children = children,
            )
        }
        return categories to feeds
    }

    private fun sampleArticle(
        index: Int,
        feedCount: Int = 20,
        isRead: Boolean = false,
        isSaved: Boolean = index % 10 == 0,
    ): ArticleListItem {
        val feedIdx = index % feedCount
        val sec = (index % 60).toString().padStart(2, '0')
        val min = ((index / 60) % 60).toString().padStart(2, '0')
        val hour = ((index / 3600) % 24).toString().padStart(2, '0')
        val day = (1 + (index / 86400) % 28).toString().padStart(2, '0')
        val iso = "2026-11-${day}T$hour:$min:${sec}Z"
        return ArticleListItem(
            id = "art-$index",
            feedId = "feed-$feedIdx",
            feedTitle = "Feed $feedIdx",
            title = "Article $index: Android SQLite Room Compose Performance Notes",
            author = "Author ${index % 6}",
            excerpt = "Detailed excerpt for article $index discussing perfkeyword${index % 30} and reader performance.",
            heroImageUrl = "https://cdn.example.com/hero-${index % 25}.jpg",
            publishedAt = iso,
            displayedAt = iso,
            isRead = isRead,
            isSaved = isSaved,
            readRevision = 1,
            savedRevision = if (isSaved) 1 else 0,
            contentStatus = "full_ready",
            contentVersion = 1,
        )
    }

    private fun sampleDetail(index: Int, bodyHtml: String, feedCount: Int = 20): ArticleDetail {
        val item = sampleArticle(index, feedCount)
        return ArticleDetail(
            id = item.id,
            feedId = item.feedId,
            guid = "guid-$index",
            canonicalUrl = "https://example.com/articles/$index",
            title = item.title,
            author = item.author,
            excerpt = item.excerpt,
            contentHtml = bodyHtml,
            contentText = "Full article plain text for article $index covering perfkeyword${index % 30}. ".repeat(25),
            heroImageUrl = item.heroImageUrl,
            publishedAt = item.publishedAt,
            fetchedAt = item.publishedAt,
            hash = "hash-$index",
            feedTitle = item.feedTitle,
            media = listOf(
                ArticleMedia(
                    id = "m-$index",
                    articleId = item.id,
                    type = "image",
                    provider = "direct",
                    url = item.heroImageUrl!!,
                    position = 0,
                ),
            ),
            isRead = item.isRead,
            isSaved = item.isSaved,
            readRevision = item.readRevision,
            savedRevision = item.savedRevision,
            contentStatus = "full_ready",
            contentVersion = 1,
        )
    }

    private fun openMeasuredDb(queryCounter: AtomicInteger): Pair<LocalDatabase, String> {
        val dbName = "perf-bench-${UUID.randomUUID()}"
        val db = Room.databaseBuilder(context, LocalDatabase::class.java, dbName)
            .addMigrations(*LOCAL_DATABASE_MIGRATIONS)
            .setQueryCallback({ _, _ -> queryCounter.incrementAndGet() }, Executor { it.run() })
            .build()
        return db to dbName
    }

    @Test
    fun runComprehensiveAndroidBenchmarks() = runBlocking {
        val metrics = mutableListOf<MetricRecord>()
        val longHtml = loadLongHtmlFixture()
        val mediumHtml = longHtml.take(36_000)

        // ─── 1. Room DB: writeArticleRemotePage (50 new + 50 unchanged refresh) ───
        run {
            val queryCount = AtomicInteger(0)
            val (db, dbName) = openMeasuredDb(queryCount)
            try {
                val store = LocalStore(db, json)
                val (cats, feeds) = sampleCategories()
                store.writeCategories(cats)
                store.writeFeeds(feeds)
                // Seed 300 existing articles so FTS4 table is non-trivial
                store.upsertOfflineArticles((0 until 300).map { sampleArticle(it) })
                val page50 = (300 until 350).map { sampleArticle(it) }
                val queriesPerIter = mutableListOf<Int>()
                var batchNum = 0
                val record = measureSuspend("android.db.writeArticleRemotePage50", warmup = 1, iterations = 6) {
                    val startOffset = 400 + (batchNum++ * 50)
                    val newBatch = (startOffset until startOffset + 50).map { sampleArticle(it) }
                    queryCount.set(0)
                    store.writeArticleRemotePage(
                        "all:latest:unread=false",
                        ApiListResponse(newBatch, "next", true),
                        clearExisting = true,
                    )
                    // Second pass: unchanged refresh of the exact same 50 articles
                    store.writeArticleRemotePage(
                        "all:latest:unread=false",
                        ApiListResponse(newBatch, "next", true),
                        clearExisting = true,
                    )
                    queriesPerIter += queryCount.get()
                }
                metrics += record.copy(meta = mapOf("sqliteQueries" to (queriesPerIter.lastOrNull() ?: 0)))
                assertTrue(page50.isNotEmpty())
            } finally {
                db.close()
                context.deleteDatabase(dbName)
            }
        }

        // ─── 2. Room DB: upsertOfflineArticles (150 articles bulk sync) ───
        run {
            val queryCount = AtomicInteger(0)
            val (db, dbName) = openMeasuredDb(queryCount)
            try {
                val store = LocalStore(db, json)
                val (cats, feeds) = sampleCategories()
                store.writeCategories(cats)
                store.writeFeeds(feeds)
                val queriesPerIter = mutableListOf<Int>()
                var runSeq = 0
                val record = measureSuspend("android.db.upsertOfflineArticles150", warmup = 1, iterations = 5) {
                    val offset = (runSeq++ % 2) * 150
                    val batch = (offset until offset + 150).map { sampleArticle(it) }
                    queryCount.set(0)
                    store.upsertOfflineArticles(batch)
                    queriesPerIter += queryCount.get()
                }
                metrics += record.copy(meta = mapOf("sqliteQueries" to (queriesPerIter.lastOrNull() ?: 0)))
            } finally {
                db.close()
                context.deleteDatabase(dbName)
            }
        }

        // ─── 3. Room DB: queueCachedArticlesRead (100 unread articles across 10 nested categories) ───
        run {
            val queryCount = AtomicInteger(0)
            val (db, dbName) = openMeasuredDb(queryCount)
            try {
                val store = LocalStore(db, json)
                val (cats, feeds) = sampleCategories()
                val feedIds = feeds.map { it.id }
                val queriesPerIter = mutableListOf<Int>()
                val record = measureSuspend("android.db.queueCachedArticlesRead100", warmup = 1, iterations = 5) {
                    store.clearAll()
                    store.writeCategories(cats)
                    store.writeFeeds(feeds)
                    store.upsertOfflineArticles((0 until 100).map { sampleArticle(it, feedCount = feeds.size, isRead = false) })
                    queryCount.set(0)
                    val marked = store.queueCachedArticlesRead(feedIds, allFeeds = true)
                    queriesPerIter += queryCount.get()
                    assertTrue(marked.size == 100)
                }
                metrics += record.copy(meta = mapOf("sqliteQueries" to (queriesPerIter.lastOrNull() ?: 0)))
            } finally {
                db.close()
                context.deleteDatabase(dbName)
            }
        }

        // ─── 4. Room DB: Offline text observation storm (25 visible rows while 8 36KB details write) ───
        run {
            val queryCount = AtomicInteger(0)
            val (db, dbName) = openMeasuredDb(queryCount)
            try {
                val store = LocalStore(db, json)
                val (cats, feeds) = sampleCategories()
                store.writeCategories(cats)
                store.writeFeeds(feeds)
                val visible = (0 until 25).map { sampleArticle(it) }
                store.upsertOfflineArticles(visible)
                for (i in 0 until 15) {
                    store.writeArticleDetail(sampleDetail(i, mediumHtml))
                }
                val queriesPerIter = mutableListOf<Int>()
                val record = measureSuspend("android.db.offlineTextObservationStorm", warmup = 1, iterations = 5) {
                    queryCount.set(0)
                    val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
                    try {
                        val ready = AtomicInteger(0)
                        val jobs = visible.map { article ->
                            scope.launch {
                                store.observeArticleTextAvailability(article.id).collect {
                                    ready.incrementAndGet()
                                }
                            }
                        }
                        // Wait for initial emission across all 25 rows
                        val waitStart = System.nanoTime()
                        while (ready.get() < visible.size && (System.nanoTime() - waitStart) < 5_000_000_000L) {
                            delay(2)
                        }
                        // Write 8 full 36KB details (simulating warming/sync while list is visible)
                        for (i in 15 until 23) {
                            store.writeArticleDetail(sampleDetail(i, mediumHtml))
                        }
                        delay(40)
                        jobs.forEach { it.cancel() }
                    } finally {
                        scope.cancel()
                    }
                    queriesPerIter += queryCount.get()
                }
                metrics += record.copy(meta = mapOf("sqliteQueries" to (queriesPerIter.lastOrNull() ?: 0)))
            } finally {
                db.close()
                context.deleteDatabase(dbName)
            }
        }

        // ─── 5. Room DB: reconcileArticleStates (100 articles) ───
        run {
            val queryCount = AtomicInteger(0)
            val (db, dbName) = openMeasuredDb(queryCount)
            try {
                val store = LocalStore(db, json)
                store.upsertOfflineArticles((0 until 200).map { sampleArticle(it) })
                var rev = 2
                val queriesPerIter = mutableListOf<Int>()
                val record = measureSuspend("android.db.reconcileArticleStates100", warmup = 1, iterations = 8) {
                    val curRev = rev++
                    val states = (0 until 100).map { i ->
                        ArticleStateSnapshot(
                            id = "art-$i",
                            isRead = curRev % 2 == 0,
                            isSaved = i % 5 == 0,
                            readRevision = curRev,
                            savedRevision = 1,
                        )
                    }
                    queryCount.set(0)
                    store.reconcileArticleStates(states)
                    queriesPerIter += queryCount.get()
                }
                metrics += record.copy(meta = mapOf("sqliteQueries" to (queriesPerIter.lastOrNull() ?: 0)))
            } finally {
                db.close()
                context.deleteDatabase(dbName)
            }
        }

        // ─── 6. Room DB: FTS4 searchArticles across 400 indexed articles ───
        run {
            val queryCount = AtomicInteger(0)
            val (db, dbName) = openMeasuredDb(queryCount)
            try {
                val store = LocalStore(db, json)
                store.upsertOfflineArticles((0 until 400).map { sampleArticle(it) })
                for (i in 0 until 60) {
                    store.writeArticleDetail(sampleDetail(i, mediumHtml))
                }
                metrics += measureSuspend("android.db.ftsSearch400", warmup = 2, iterations = 15) {
                    val found = store.searchArticles("perfkeyword", categoryIds = null, limit = 30)
                    assertTrue(found.isNotEmpty())
                }
            } finally {
                db.close()
                context.deleteDatabase(dbName)
            }
        }

        // ─── 7. Reader HTML: buildReaderHtmlDocument on 176KB long.html (cold) ───
        val colors = ReaderHtmlColors("#000000", "#FFFFFF", "#111111", "#AAAAAA", "#60A5FA")
        val appearance = ReaderAppearance()
        metrics += measureSync("android.reader.buildHtmlDocument176KB", warmup = 2, iterations = 12) {
            val doc = buildReaderHtmlDocument(longHtml, colors, appearance, 1f)
            assertTrue(doc.length > 50_000)
        }

        // ─── 8. Reader ContentPreparer: revisiting 4 heavy articles 3x (HTML + Text) ───
        run {
            val preparer = ReaderContentPreparer(Dispatchers.Default)
            val inputs = (0 until 4).map { idx ->
                ReaderHtmlInput(
                    html = "$mediumHtml<!-- doc-$idx -->",
                    colors = colors,
                    appearance = appearance,
                    textScale = 1f,
                    baseUrl = "https://example.com/article/$idx",
                    backgroundColor = 0xFF000000.toInt(),
                )
            }
            metrics += measureSuspend("android.reader.preparerRevisit4x3", warmup = 1, iterations = 6) {
                repeat(3) {
                    for (input in inputs) {
                        val h = preparer.html(input)
                        val t = preparer.text(input.html, null, null, input.baseUrl)
                        assertTrue(h.document.isNotEmpty() && t.isNotEmpty())
                    }
                }
            }
        }

        // ─── 9. Reader Text mode: readerTextBlocks on 176KB long.html ───
        metrics += measureSync("android.reader.parseTextBlocks176KB", warmup = 2, iterations = 10) {
            val blocks = readerTextBlocks(longHtml, null, null, "https://example.com/long")
            assertTrue(blocks.isNotEmpty())
        }

        // ─── 10. Reader estimateReadingMinutes on 176KB long.html x 20 ───
        metrics += measureSync("android.reader.estimateReadingMinutes176KBx20", warmup = 2, iterations = 12) {
            repeat(20) {
                val mins = estimateReadingMinutes(longHtml, null)
                assertTrue((mins ?: 0) > 1)
            }
        }

        // ─── 11. Repository warm cache reads: categories() x30 + feeds() x30 + article() disk hit x30 ───
        run {
            val queryCount = AtomicInteger(0)
            val (db, dbName) = openMeasuredDb(queryCount)
            val bgJob = SupervisorJob()
            val bgScope = CoroutineScope(bgJob + Dispatchers.Unconfined)
            try {
                val (cats, feeds) = sampleCategories()
                val detail0 = sampleDetail(0, mediumHtml)
                val api = mockk<RssApi>(relaxed = true)
                coEvery { api.categories(any()) } returns ApiEnvelope(CategoryTreeResponse(cats, 400))
                coEvery { api.feeds(any()) } returns ApiEnvelope(feeds)
                coEvery { api.article(any(), any()) } returns ApiEnvelope(detail0)

                val sessionStore = mockk<SessionStore>(relaxed = true)
                val owner = ApiSession(1, "https://a.example/api/v1/", UUID.randomUUID().toString())
                every { sessionStore.currentSession() } returns owner
                every { sessionStore.loadedSession() } returns owner
                every { sessionStore.getApiBaseUrl() } returns owner.apiBaseUrl
                every { sessionStore.isCurrentSession(any()) } answers { firstArg<ApiSession>() == owner }

                val networkMonitor = mockk<NetworkMonitor>(relaxed = true)
                val online = MutableStateFlow(true)
                every { networkMonitor.online } returns online
                every { networkMonitor.unmetered } returns online

                val store = LocalStore(db, json)
                val repo = RssRepository(
                    authRemote = AuthRemoteDataSource(api),
                    feedRemote = FeedRemoteDataSource(api),
                    articleRemote = ArticleRemoteDataSource(api),
                    searchRemote = SearchRemoteDataSource(api),
                    settingsRemote = SettingsRemoteDataSource(api),
                    sessionStore = sessionStore,
                    sessionRefreshCoordinator = mockk(relaxed = true),
                    okHttpClient = OkHttpClient(),
                    json = json,
                    localStore = store,
                    offlineReadStore = store,
                    imageRequestContext = context,
                    imageLoader = mockk(relaxed = true),
                    networkMonitor = networkMonitor,
                    refreshScope = bgScope,
                )
                repo.prepareSession()
                // Warm both memory cache and Room disk cache
                repo.categories()
                repo.feeds()
                store.writeArticleDetail(detail0)

                val queriesPerIter = mutableListOf<Int>()
                val record = measureSuspend("android.repo.warmCacheReads30x3", warmup = 1, iterations = 8) {
                    queryCount.set(0)
                    repeat(30) {
                        repo.categories()
                        repo.feeds()
                        repo.article(detail0.id, forceRefresh = false)
                    }
                    queriesPerIter += queryCount.get()
                }
                metrics += record.copy(meta = mapOf("sqliteQueries" to (queriesPerIter.lastOrNull() ?: 0)))
            } finally {
                bgJob.cancel()
                db.close()
                context.deleteDatabase(dbName)
            }
        }

        // ─── 12. Repository concurrent contention: UI reads while syncOfflineContent runs ───
        run {
            val queryCount = AtomicInteger(0)
            val (db, dbName) = openMeasuredDb(queryCount)
            val bgJob = SupervisorJob()
            val bgScope = CoroutineScope(bgJob + Dispatchers.IO)
            try {
                val (cats, feeds) = sampleCategories()
                val syncedArticles = (0 until 80).map { sampleArticle(it) }
                val detail0 = sampleDetail(0, mediumHtml)
                val api = mockk<RssApi>(relaxed = true)
                coEvery { api.categories(any()) } returns ApiEnvelope(CategoryTreeResponse(cats, 400))
                coEvery { api.feeds(any()) } returns ApiEnvelope(feeds)
                coEvery { api.articles(any(), any(), any(), any(), any(), any(), any(), any()) } returns ApiListResponse(syncedArticles, null, false)
                coEvery { api.article(any(), any()) } returns ApiEnvelope(detail0)

                val sessionStore = mockk<SessionStore>(relaxed = true)
                val owner = ApiSession(1, "https://a.example/api/v1/", UUID.randomUUID().toString())
                every { sessionStore.currentSession() } returns owner
                every { sessionStore.loadedSession() } returns owner
                every { sessionStore.getApiBaseUrl() } returns owner.apiBaseUrl
                every { sessionStore.isCurrentSession(any()) } answers { firstArg<ApiSession>() == owner }

                val networkMonitor = mockk<NetworkMonitor>(relaxed = true)
                val online = MutableStateFlow(true)
                every { networkMonitor.online } returns online
                every { networkMonitor.unmetered } returns online

                val store = LocalStore(db, json)
                val repo = RssRepository(
                    authRemote = AuthRemoteDataSource(api),
                    feedRemote = FeedRemoteDataSource(api),
                    articleRemote = ArticleRemoteDataSource(api),
                    searchRemote = SearchRemoteDataSource(api),
                    settingsRemote = SettingsRemoteDataSource(api),
                    sessionStore = sessionStore,
                    sessionRefreshCoordinator = mockk(relaxed = true),
                    okHttpClient = OkHttpClient(),
                    json = json,
                    localStore = store,
                    offlineReadStore = store,
                    imageRequestContext = context,
                    imageLoader = mockk(relaxed = true),
                    networkMonitor = networkMonitor,
                    refreshScope = bgScope,
                )
                repo.prepareSession()
                store.writeCategories(cats)
                store.writeFeeds(feeds)
                for (i in 0 until 20) {
                    store.writeArticleDetail(sampleDetail(i, mediumHtml))
                }
                repo.categories()
                repo.feeds()

                val record = measureSuspend("android.repo.concurrentUiReadDuringSync", warmup = 1, iterations = 6) {
                    val syncJob = async(Dispatchers.IO) {
                        repo.syncOfflineContent()
                    }
                    val uiReads = (0 until 10).map { idx ->
                        async(Dispatchers.Default) {
                            repo.categories()
                            repo.article("art-${idx % 20}", forceRefresh = false)
                        }
                    }
                    uiReads.awaitAll()
                    syncJob.await()
                }
                metrics += record
            } finally {
                bgJob.cancel()
                db.close()
                context.deleteDatabase(dbName)
            }
        }

        // ─── 13. Network & Utility hot paths: JSON decode, URL rewrite, Media cache, Lifecycle formatting ───
        run {
            val articlesPayload = json.encodeToString(
                ApiListResponse.serializer(ArticleListItem.serializer()),
                ApiListResponse((0 until 100).map { sampleArticle(it) }, "next-cursor", true),
            )
            val detailsPayload = json.encodeToString(
                ListSerializer(ArticleDetail.serializer()),
                (0 until 20).map { sampleDetail(it, mediumHtml.take(8_000)) },
            )
            metrics += measureSync("android.network.jsonDecode100ListAnd20Details", warmup = 2, iterations = 15) {
                val list = json.decodeFromString(ApiListResponse.serializer(ArticleListItem.serializer()), articlesPayload)
                val details = json.decodeFromString(ListSerializer(ArticleDetail.serializer()), detailsPayload)
                assertTrue(list.data.size == 100 && details.size == 20)
            }

            val reqUrl = "http://10.0.2.2:3000/api/v1/articles?limit=30&unreadOnly=true".toHttpUrl()
            metrics += measureSync("android.network.rewriteApiUrl3000", warmup = 2, iterations = 15) {
                repeat(3000) {
                    rewriteApiRequestUrl(reqUrl, "https://rss.example.com/api/v1/", "http://10.0.2.2:3000/api/v1/")
                }
            }

            val mediaDir = File(context.cacheDir, "perf-media-${UUID.randomUUID()}")
            try {
                val mediaCache = OfflineMediaCache(mediaDir)
                val testUrls = (0 until 20).map { "https://cdn.example.com/img-$it.jpg" }
                for (u in testUrls) {
                    mediaCache.putForTestOrSeed(mediaDir, u)
                }
                val detailWithImages = sampleDetail(0, longHtml)
                metrics += measureSync("android.media.extractUrlsAndCacheLookup", warmup = 2, iterations = 15) {
                    repeat(15) {
                        extractArticleMediaUrls(detailWithImages)
                    }
                    repeat(250) { idx ->
                        mediaCache.cachedFile(testUrls[idx % testUrls.size])
                    }
                }
            } finally {
                mediaDir.deleteRecursively()
            }

            val (_, feeds) = sampleCategories(rootCount = 10, childrenPerRoot = 5) // 100 feeds
            val nowMs = 1796830000000L
            metrics += measureSync("android.ui.feedLifecyclePresentation100x20", warmup = 2, iterations = 15) {
                repeat(20) {
                    for (feed in feeds) {
                        feedLifecyclePresentation(feed, nowMs)
                    }
                }
            }
        }

        // Print summary & write JSON when requested
        println("\n=== Android Performance Benchmark (fullMode=$fullMode) ===")
        for (m in metrics) {
            println("${m.name.padEnd(46)} | median=${m.median} ${m.unit} | p95=${m.p95} | meta=${m.meta}")
        }
        if (outPath != null) {
            val outFile = File(outPath)
            outFile.parentFile?.mkdirs()
            outFile.writeText(buildJsonArray(metrics))
            println("[android-bench] Wrote JSON metrics to ${outFile.absolutePath}")
        }
    }

    /** Seeds a cached file entry matching OfflineMediaCache's SHA-256 disk layout for pure lookup benchmarking. */
    private fun OfflineMediaCache.putForTestOrSeed(rootDir: File, url: String) {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
            .digest(url.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        rootDir.mkdirs()
        File(rootDir, "$digest.bin").writeBytes(ByteArray(256) { 1 })
        File(rootDir, "$digest.meta").writeText("image/jpeg\n256\n")
    }

    private fun buildJsonArray(metrics: List<MetricRecord>): String = buildString {
        append("[\n")
        metrics.forEachIndexed { idx, m ->
            append("  {\n")
            append("    \"name\": \"${m.name}\",\n")
            append("    \"unit\": \"${m.unit}\",\n")
            append("    \"median\": ${m.median},\n")
            append("    \"p95\": ${m.p95},\n")
            append("    \"mean\": ${m.mean},\n")
            append("    \"min\": ${m.min},\n")
            append("    \"max\": ${m.max},\n")
            append("    \"samples\": ${m.samples}")
            if (m.meta.isNotEmpty()) {
                append(",\n    \"meta\": { ")
                append(
                    m.meta.entries.joinToString(", ") { (k, v) ->
                        val encoded = if (v is Number) v.toString() else "\"$v\""
                        "\"$k\": $encoded"
                    },
                )
                append(" }")
            }
            append("\n  }")
            if (idx < metrics.lastIndex) append(",")
            append("\n")
        }
        append("]\n")
    }
}
