package com.selffeed.android.network

import android.content.Context
import android.os.Build
import android.util.Log
import androidx.annotation.WorkerThread
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import com.selffeed.android.BuildConfig
import com.selffeed.android.data.SessionStore
import com.selffeed.android.data.ApiSession
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.Authenticator
import okhttp3.Cache
import okhttp3.CertificatePinner
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.brotli.BrotliInterceptor
import okhttp3.logging.HttpLoggingInterceptor
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import java.io.File
import java.io.IOException
import javax.net.ssl.SSLPeerUnverifiedException
import java.util.concurrent.TimeUnit

sealed interface SessionRefreshResult {
    data class Success(val accessToken: String, val user: User? = null) : SessionRefreshResult
    data object Rejected : SessionRefreshResult
    data class Unavailable(val error: Throwable? = null) : SessionRefreshResult
}

class SessionRefreshCoordinator(
    private val sessionStore: SessionStore,
    private val json: Json,
    private val refreshClientFactory: () -> OkHttpClient = ::createRefreshClient,
) {
    private val refreshes = Mutex()
    private val responseSerializer = ApiEnvelope.serializer(RefreshData.serializer())
    private val refreshClient: OkHttpClient by lazy(refreshClientFactory)
    private val sessionRefreshClients by lazy { SessionBoundClientCache(refreshClient, sessionStore) }

    @Volatile
    private var lastRejection: Pair<ApiSession, Long>? = null

    /** OkHttp's Authenticator is synchronous and invokes this adapter on its worker thread. */
    @WorkerThread
    fun refreshAccessToken(session: ApiSession = sessionStore.currentSession()): SessionRefreshResult =
        runBlocking { refresh(session) }

    /** Main-safe refresh with cancellable lock admission and ownership of the entire HTTP call. */
    suspend fun refresh(session: ApiSession): SessionRefreshResult = withContext(Dispatchers.IO) {
        refreshes.withLock {
            if (!sessionStore.isCurrentSession(session)) return@withLock staleSession()
            val refreshCookie = runCatching { sessionStore.getRefreshCookieIfCurrent(session) }
                .getOrElse { error -> return@withLock SessionRefreshResult.Unavailable(error) }
            if (refreshCookie.isNullOrBlank()) {
                return@withLock SessionRefreshResult.Unavailable(IOException("No refresh cookie is stored"))
            }

            val request = Request.Builder()
                .url(apiEndpointUrl(session.apiBaseUrl, "auth/refresh"))
                .post("{}".toRequestBody("application/json".toMediaType()))
                .header("X-Self-Feed-Client-Id", sessionStore.getClientId())
                .header("X-Self-Feed-Device-Name", androidDeviceName())
                .header("User-Agent", androidUserAgent())
                .build()
            val call = sessionRefreshClients.clientFor(session).newCall(request)
            try {
                coroutineScope {
                    val response = async(Dispatchers.IO) {
                        call.execute().use { response ->
                            currentCoroutineContext().ensureActive()
                            if (!sessionStore.isCurrentSession(session)) return@use staleSession()
                            when {
                                response.code == 401 -> {
                                    markRejected(session)
                                    SessionRefreshResult.Rejected
                                }
                                !response.isSuccessful -> SessionRefreshResult.Unavailable(
                                    IOException("Refresh failed with HTTP ${response.code}"),
                                )
                                else -> {
                                    val body = response.body.string()
                                    currentCoroutineContext().ensureActive()
                                    val parsed = json.decodeFromString(responseSerializer, body)
                                    currentCoroutineContext().ensureActive()
                                    val token = parsed.data.tokens.accessToken
                                    if (!sessionStore.setAccessTokenIfCurrent(session, token)) return@use staleSession()
                                    lastRejection = null
                                    SessionRefreshResult.Success(token, parsed.data.user)
                                }
                            }
                        }
                    }
                    try {
                        response.await()
                    } catch (cancelled: CancellationException) {
                        // Cancelling await must close the socket before waiting for its IO child.
                        // This also covers a body read blocked after headers have arrived.
                        call.cancel()
                        throw cancelled
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                SessionRefreshResult.Unavailable(error)
            }
        }
    }

    private fun staleSession() = SessionRefreshResult.Unavailable(IOException("Session changed"))

    fun hasRecentRefreshRejection(windowMs: Long = RECENT_REFRESH_REJECTION_WINDOW_MS): Boolean {
        val (session, rejectedAt) = lastRejection ?: return false
        if (!sessionStore.isCurrentSession(session)) return false
        val ageMs = System.currentTimeMillis() - rejectedAt
        return ageMs in 0..windowMs
    }

    private fun markRejected(session: ApiSession) {
        lastRejection = session to System.currentTimeMillis()
    }

    private companion object {
        const val REFRESH_CONNECT_TIMEOUT_SECONDS = 5L
        const val REFRESH_READ_TIMEOUT_SECONDS = 10L
        const val REFRESH_WRITE_TIMEOUT_SECONDS = 10L
        const val REFRESH_CALL_TIMEOUT_SECONDS = 15L
        const val RECENT_REFRESH_REJECTION_WINDOW_MS = 10_000L

        fun createRefreshClient(): OkHttpClient = OkHttpClient.Builder()
            .apply { TokenAuthenticator.certificatePinner?.let(::certificatePinner) }
            .connectTimeout(REFRESH_CONNECT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(REFRESH_READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .writeTimeout(REFRESH_WRITE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .callTimeout(REFRESH_CALL_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
    }
}

class PersistedRefreshCookieJar(
    private val sessionStore: SessionStore,
    private val session: ApiSession = sessionStore.currentSession(),
) : CookieJar {
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        configuredOriginFor(url) ?: return
        val refresh = cookies.firstOrNull { it.name == REFRESH_COOKIE_NAME && it.matches(url) }
        if (refresh != null) {
            runCatching {
                runBlocking(Dispatchers.IO) {
                    sessionStore.setRefreshCookieIfCurrent(session, refresh.toString())
                }
            }
                .onFailure { logCookieJarError("Failed to persist refresh cookie", it) }
        }
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        val origin = configuredOriginFor(url) ?: return emptyList()
        val rawCookie = runCatching {
            sessionStore.getRefreshCookieIfCurrent(session)
        }
            .onFailure { logCookieJarError("Failed to read refresh cookie", it) }
            .getOrNull()
            ?: return emptyList()
        // Host-only cookies omit Domain when serialized. Restore that host from
        // the persisted API server, never from a redirect's destination.
        val cookie = Cookie.parse(origin, rawCookie) ?: return emptyList()
        return if (cookie.expiresAt < System.currentTimeMillis()) {
            runCatching {
                runBlocking(Dispatchers.IO) {
                    sessionStore.setRefreshCookieIfCurrent(session, null)
                }
            }
                .onFailure { logCookieJarError("Failed to clear expired refresh cookie", it) }
            emptyList()
        } else if (cookie.matches(url)) {
            listOf(cookie)
        } else {
            emptyList()
        }
    }

    private fun configuredOriginFor(url: HttpUrl): HttpUrl? {
        val origin = runCatching { apiEndpointUrl(session.apiBaseUrl, "") }.getOrNull()
            ?: return null
        return origin.takeIf {
            it.scheme == url.scheme && it.host == url.host && it.port == url.port
        }
    }

    companion object {
        private const val TAG = "PersistedRefreshCookieJar"
        private const val REFRESH_COOKIE_NAME = "rss_refresh_token"

        private fun logCookieJarError(message: String, throwable: Throwable) {
            runCatching { Log.e(TAG, message, throwable) }
        }
    }
}

class ApiBaseUrlInterceptor(
    private val sessionStore: SessionStore,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val original = chain.request()
        // Direct SSE calls also need a session tag for authenticated retries.
        val session = original.tag(ApiSession::class.java) ?: sessionStore.currentSession()
        val configuredBaseUrl = session.apiBaseUrl
        val rewrittenUrl = rewriteApiRequestUrl(
            original = original.url,
            configuredBaseUrl = configuredBaseUrl,
        )
        return chain.proceed(original.newBuilder().tag(ApiSession::class.java, session).url(rewrittenUrl).build())
    }
}

class TokenAuthenticator(
    private val sessionStore: SessionStore,
    private val sessionRefreshCoordinator: SessionRefreshCoordinator,
) : Authenticator {
    override fun authenticate(route: okhttp3.Route?, response: okhttp3.Response): Request? {
        if (responseCount(response) >= 2) return null
        if (response.request.url.encodedPath.endsWith("/auth/refresh")) return null
        if (response.request.url.encodedPath.endsWith("/auth/logout")) return null
        val session = response.request.tag(ApiSession::class.java) ?: return null
        if (!sessionStore.isCurrentSession(session)) return null

        val currentToken = sessionStore.getAccessTokenIfCurrent(session)
        val requestToken = response.request.header("Authorization")
            ?.removePrefix("Bearer ")
        if (!currentToken.isNullOrBlank() && currentToken != requestToken) {
            return response.request.newBuilder()
                .header("Authorization", "Bearer $currentToken")
                .build()
        }

        return when (val refresh = sessionRefreshCoordinator.refreshAccessToken(session)) {
            is SessionRefreshResult.Success -> if (sessionStore.isCurrentSession(session)) response.request.newBuilder()
                .header("Authorization", "Bearer ${refresh.accessToken}")
                .build() else null
            SessionRefreshResult.Rejected,
            is SessionRefreshResult.Unavailable,
            -> null
        }
    }

    private fun responseCount(response: okhttp3.Response): Int {
        var count = 1
        var prior = response.priorResponse
        while (prior != null) {
            count++
            prior = prior.priorResponse
        }
        return count
    }

    companion object {
        /**
         * Builds a [CertificatePinner] from BuildConfig pins if configured.
         * Returns null in debug builds or if no pins are configured.
         *
         * Pins are configured as pipe-separated SHA-256 hashes with the "sha256/" prefix:
         * "sha256/AAA...|sha256/BBB..."
         *
         * Certificate pinning prevents MITM attacks by verifying the server's certificate
         * matches one of the pinned public key hashes. If pinning fails, the connection
         * is rejected with a clear security error.
         *
         * For rotation: always keep at least one backup pin. Deploy new cert with its
         * pin as backup first, then promote to primary after full rollout.
         */
        private fun buildCertificatePinner(): CertificatePinner? {
            if (BuildConfig.DEBUG) {
                // Disable pinning in debug to allow local development with self-signed certs
                return null
            }

            val primaryPins = BuildConfig.CERTIFICATE_PINS
            val backupPins = BuildConfig.BACKUP_CERTIFICATE_PINS

            if (primaryPins.isBlank() && backupPins.isBlank()) {
                // No pins configured - log a warning in release builds
                Log.w(TAG, "Certificate pinning not configured. Set CERTIFICATE_PINS in build.gradle.kts for production.")
                return null
            }

            if (primaryPins.isBlank()) {
                Log.w(TAG, "Primary certificate pins not configured. Set CERTIFICATE_PINS in build.gradle.kts.")
                return null
            }

            return CertificatePinner.Builder()
                .apply {
                    val productionApiHostname = BuildConfig.API_BASE_URL.toHttpUrlOrNull()?.host
                    if (productionApiHostname.isNullOrBlank()) {
                        Log.w(TAG, "Certificate pinning disabled because API_BASE_URL has no valid host")
                        return null
                    }
                    // Primary domain pinning
                    add(
                        productionApiHostname,
                        *primaryPins.split("|").filter { it.isNotBlank() }.toTypedArray(),
                    )

                    // Backup pins for certificate rotation
                    if (backupPins.isNotBlank()) {
                        val backupList = backupPins.split("|").filter { it.isNotBlank() }
                        add(productionApiHostname, *backupList.toTypedArray())
                    }
                }
                .build()
        }

        private const val TAG = "TokenAuthenticator"
        val certificatePinner: CertificatePinner? by lazy { buildCertificatePinner() }

        fun logCertificatePinningFailure(e: SSLPeerUnverifiedException) {
            // Log security-critical event with details for forensic analysis.
            // Do NOT log sensitive data like certificate contents - only the hostname.
            Log.e(TAG, "Certificate pinning failure: ${e.message}", e)
        }
    }
}

object NetworkModule {
    /**
     * Compile-time `kotlinx.serialization` JSON codec used by Retrofit,
     * Room offline caches, and the SSE stream. Eliminates runtime reflection
     * and Moshi keep rules while honoring mixed boolean encodings via
     * [FlexibleBooleanSerializer].
     */
    @OptIn(ExperimentalSerializationApi::class)
    fun provideJson(): Json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        encodeDefaults = true
        coerceInputValues = true
    }

    fun provideOkHttpClient(
        context: Context,
        sessionStore: SessionStore,
        sessionRefreshCoordinator: SessionRefreshCoordinator,
    ): OkHttpClient {
        val logging = HttpLoggingInterceptor().apply {
            level = if (BuildConfig.DEBUG) HttpLoggingInterceptor.Level.BASIC else HttpLoggingInterceptor.Level.NONE
        }

        val cache = Cache(
            File(context.cacheDir, "http-cache"),
            HTTP_CACHE_SIZE_BYTES,
        )

        val authenticator = TokenAuthenticator(sessionStore, sessionRefreshCoordinator)

        return OkHttpClient.Builder()
            .apply {
                TokenAuthenticator.certificatePinner?.let { pinner ->
                    certificatePinner(pinner)
                }
            }
            .cookieJar(PersistedRefreshCookieJar(sessionStore))
            .addInterceptor { chain ->
                try {
                    chain.proceed(chain.request())
                } catch (e: SSLPeerUnverifiedException) {
                    TokenAuthenticator.logCertificatePinningFailure(e)
                    throw e
                }
            }
            .addInterceptor(ApiBaseUrlInterceptor(sessionStore))
            .addInterceptor { chain ->
                val request = chain.request()
                val accessToken = request.tag(ApiSession::class.java)?.let(sessionStore::getAccessTokenIfCurrent)
                val requestBuilder = request.newBuilder()

                if (!accessToken.isNullOrBlank() && request.header("Authorization") == null) {
                    requestBuilder.header("Authorization", "Bearer $accessToken")
                }

                requestBuilder.header("X-Self-Feed-Client-Id", sessionStore.getClientId())
                requestBuilder.header("X-Self-Feed-Device-Name", androidDeviceName())
                requestBuilder.header("User-Agent", androidUserAgent())

                if (request.body != null && request.header("Content-Type") == null) {
                    requestBuilder.header("Content-Type", "application/json")
                }

                chain.proceed(requestBuilder.build())
            }
            .authenticator(authenticator)
            .addInterceptor(BrotliInterceptor)
            .addInterceptor(logging)
            .connectTimeout(CONNECT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .writeTimeout(WRITE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .callTimeout(CALL_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .cache(cache)
            .pingInterval(PING_INTERVAL_SECONDS, TimeUnit.SECONDS)
            .build()
    }

    fun provideApi(client: OkHttpClient, json: Json, sessionStore: SessionStore): RssApi {
        val sessionClients = SessionBoundClientCache(client, sessionStore)
        val retrofit = Retrofit.Builder()
            .baseUrl(BuildConfig.API_BASE_URL)
            .callFactory { request ->
                // Retrofit creates the call before OkHttp queues it. Bind both the
                // destination and cookie storage here, before logout can clear them.
                val session = request.tag(ApiSession::class.java) ?: sessionStore.currentSession()
                val boundRequest = request.newBuilder()
                    .tag(ApiSession::class.java, session)
                    .url(rewriteApiRequestUrl(request.url, session.apiBaseUrl))
                    .build()
                sessionClients.clientFor(session).newCall(boundRequest)
            }
            .addConverterFactory(json.asConverterFactory("application/json; charset=UTF8".toMediaType()))
            .build()

        return retrofit.create(RssApi::class.java)
    }

    private const val HTTP_CACHE_SIZE_BYTES = 10L * 1024 * 1024
    private const val CONNECT_TIMEOUT_SECONDS = 10L
    private const val READ_TIMEOUT_SECONDS = 15L
    private const val WRITE_TIMEOUT_SECONDS = 15L
    private const val CALL_TIMEOUT_SECONDS = 30L
    private const val PING_INTERVAL_SECONDS = 30L
    private const val TAG = "NetworkModule"
}

/**
 * Caches the derived [OkHttpClient] bound to the active [ApiSession]'s cookie jar
 * so steady-state requests reuse one client instead of rebuilding on every call.
 */
private class SessionBoundClientCache(
    private val baseClient: OkHttpClient,
    private val sessionStore: SessionStore,
) {
    @Volatile
    private var entry: Pair<ApiSession, OkHttpClient>? = null

    fun clientFor(session: ApiSession): OkHttpClient {
        entry?.let { (cachedSession, cachedClient) ->
            if (cachedSession == session) return cachedClient
        }
        return synchronized(this) {
            entry?.let { (cachedSession, cachedClient) ->
                if (cachedSession == session) return@synchronized cachedClient
            }
            val created = baseClient.newBuilder()
                .cookieJar(PersistedRefreshCookieJar(sessionStore, session))
                .build()
            entry = session to created
            created
        }
    }
}

private val cachedDeviceName: String by lazy {
    val manufacturer = Build.MANUFACTURER.orEmpty().replaceFirstChar { it.titlecase() }
    val model = Build.MODEL.orEmpty()
    val name = listOf(manufacturer, model)
        .filter { it.isNotBlank() }
        .distinct()
        .joinToString(" ")
        .trim()
    if (name.isBlank()) "Android app" else "Android app on $name"
}

private val cachedUserAgent: String by lazy {
    "SelfFeed Android/${BuildConfig.VERSION_NAME} (Android ${Build.VERSION.RELEASE}; ${Build.MODEL})"
}

private fun androidDeviceName(): String = cachedDeviceName

private fun androidUserAgent(): String = cachedUserAgent

/**
 * Tolerates the API's mixed boolean encodings (`true`/`false`, `1`/`0`,
 * `"true"`/`"1"`/`"yes"`/`"y"`, or `null` -> `false`) while emitting standard
 * JSON booleans on write.
 */
object FlexibleBooleanSerializer : KSerializer<Boolean> {
    override val descriptor: SerialDescriptor =
        PrimitiveSerialDescriptor("FlexibleBoolean", PrimitiveKind.BOOLEAN)

    override fun deserialize(decoder: Decoder): Boolean {
        val jsonDecoder = decoder as? JsonDecoder ?: return decoder.decodeBoolean()
        return when (val element = jsonDecoder.decodeJsonElement()) {
            is JsonNull -> false
            is JsonPrimitive -> {
                if (element.isString) {
                    when (element.content.trim().lowercase()) {
                        "true", "1", "yes", "y" -> true
                        else -> false
                    }
                } else {
                    element.booleanOrNull
                        ?: element.longOrNull?.let { it != 0L }
                        ?: element.doubleOrNull?.let { it != 0.0 }
                        ?: false
                }
            }
            else -> false
        }
    }

    override fun serialize(encoder: Encoder, value: Boolean) {
        encoder.encodeBoolean(value)
    }
}
