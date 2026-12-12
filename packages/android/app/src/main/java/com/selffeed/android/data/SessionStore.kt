@file:Suppress("DEPRECATION")

package com.selffeed.android.data

import android.content.Context
import android.content.SharedPreferences
import com.selffeed.android.network.ReadingPosition
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.selffeed.android.BuildConfig
import com.selffeed.android.network.ProductAnalyticsEvent
import com.selffeed.android.network.normalizeApiServerHost
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Generation is process-local; ownerId persists across process death and token refresh. */
data class ApiSession(val generation: Long, val apiBaseUrl: String, val ownerId: String)

/**
 * Persists the user's session (access token, refresh cookie, install-scoped
 * client id, API server host) on disk.
 *
 * Implementation: [DataStore]<[Preferences]> (the modern, non-deprecated
 * storage primitive) with per-value AES256/GCM encryption backed by an
 * AndroidKeyStore-wrapped master key. `EncryptedSharedPreferences`
 * remains only as a reader for migrating the previous session format.
 *
 * Encryption model:
 * - The `client_id` is a UUID with no security boundary; stored
 *   plaintext.
 * - The `api_base_url` is user-visible server host configuration; stored
 *   plaintext.
 * - The `access_token` and `refresh_cookie` are encrypted
 *   value-by-value with AES256/GCM. The 12-byte IV is prepended to
 *   the ciphertext so each read is self-contained.
 * - The `session_owner_id` is a non-secret UUID identifying the current
 *   local account session. Schema version 1 adopts existing sessions without
 *   rewriting their stored values.
 * - The DataStore file itself is plaintext (the file format is the
 *   standard `PreferencesMapCompat` proto, public) but every
 *   security-sensitive value is opaque to anyone reading the file.
 *
 * One-time migration: during startup preload we look for the legacy
 * `rss_secure_session` SharedPreferences file and, if present,
 * copy the access token / refresh cookie / client id into the
 * new DataStore, then clear the migrated values from the old store.
 *
 * The token, cookie, client id, and clear APIs remain compatible with
 * the EncryptedSharedPreferences version. The API server base URL is
 * persisted alongside the session so every network call can target the
 * user-selected SelfFeed instance.
 */
class SessionStore internal constructor(
    context: Context,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val legacyPreferencesFactory: LegacyPreferencesFactory? = null,
    private val dataStore: DataStore<Preferences> = context.applicationContext.sessionDataStore,
) {
    private val appContext = context.applicationContext

    private val cacheLock = Any()
    private val sessionMutationMutex = Mutex()
    private var sessionGeneration = 0L
    private var sessionOwnerId = UUID.randomUUID().toString()

    // Cached session values. `preload()` is the single disk-read boundary;
    // synchronous networking callbacks only consult these in-memory values.
    @Volatile private var cachedAccessToken: String? = null
    @Volatile private var cachedRefreshCookie: String? = null
    @Volatile private var cachedClientId: String? = null
    @Volatile private var cachedApiBaseUrl: String? = null
    @Volatile private var cachedFeedRefreshRequestId: String? = null
    @Volatile private var cachedLastAuthenticatedAt: Long? = null
    @Volatile private var accessTokenLoaded = false
    @Volatile private var refreshCookieLoaded = false
    @Volatile private var apiBaseUrlLoaded = false
    @Volatile private var preloaded = false

    private val masterKey: MasterKey by lazy {
        MasterKey.Builder(appContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
    }

    @Volatile private var cachedSecretKey: SecretKey? = null
    private val keyLock = Any()

    /**
     * Loads all session data from DataStore into memory caches.
     * Call this early at app startup (e.g., from AppViewModel init or Application).
     * All getter methods return cached values after this is called.
     */
    suspend fun preload() = withContext(ioDispatcher) {
        sessionMutationMutex.withLock { preloadLocked() }
    }

    private suspend fun preloadLocked() {
        if (preloaded && accessTokenLoaded && refreshCookieLoaded && apiBaseUrlLoaded) {
            return
        }
        var prefs = dataStore.data.first()
        val storedVersion = prefs[KEY_SCHEMA_VERSION] ?: 0L
        check(storedVersion in 0..SESSION_SCHEMA_VERSION) { "Unsupported session schema version: $storedVersion" }
        try {
            if (migrateLegacyIfPresent()) {
                prefs = dataStore.data.first()
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            Log.w(TAG, "Legacy session migration failed", error)
        }
        val needsSchemaInit = (prefs[KEY_SCHEMA_VERSION] ?: 0L) < SESSION_SCHEMA_VERSION
        val needsClientId = prefs[KEY_CLIENT_ID].isNullOrBlank()
        val pendingClientId = if (needsClientId) cachedClientId ?: UUID.randomUUID().toString() else null
        if (needsSchemaInit || needsClientId) {
            prefs = dataStore.edit { mutable ->
                val version = mutable[KEY_SCHEMA_VERSION] ?: 0L
                check(version in 0..SESSION_SCHEMA_VERSION) { "Unsupported session schema version: $version" }
                if (version == 0L) {
                    // Version 1 adds ownership metadata without rewriting credentials or queued events.
                    mutable[KEY_OWNER_ID] = UUID.randomUUID().toString()
                    mutable[KEY_SCHEMA_VERSION] = 1L
                }
                if (version < 2L) {
                    // Version 2 adds a per-session position journal. Preserve credentials,
                    // client/owner IDs and all existing queued analytics.
                    mutable[KEY_READING_POSITIONS] = "{}"
                    mutable[KEY_SCHEMA_VERSION] = 2L
                }
                if (version < 3L) {
                    // Pending opens are independent of the v2 scroll journal.
                    mutable[KEY_PENDING_OPENS] = "{}"
                    mutable[KEY_SCHEMA_VERSION] = 3L
                }
                if (mutable[KEY_CLIENT_ID].isNullOrBlank() && pendingClientId != null) {
                    mutable[KEY_CLIENT_ID] = pendingClientId
                }
                check(!mutable[KEY_OWNER_ID].isNullOrBlank()) { "Missing session owner" }
            }
        } else {
            check(!prefs[KEY_OWNER_ID].isNullOrBlank()) { "Missing session owner" }
        }
        val accessToken = decrypt(prefs[KEY_ACCESS_TOKEN])
        val refreshCookie = decrypt(prefs[KEY_REFRESH_COOKIE])
        val clientId = cachedClientId
            ?: prefs[KEY_CLIENT_ID]?.takeIf(String::isNotBlank)
            ?: pendingClientId
            ?: UUID.randomUUID().toString()
        val apiBaseUrl = normalizeStoredApiBaseUrl(prefs[KEY_API_BASE_URL])
        synchronized(cacheLock) {
            sessionOwnerId = requireNotNull(prefs[KEY_OWNER_ID])
            if (!accessTokenLoaded) {
                cachedAccessToken = accessToken
                accessTokenLoaded = true
            }
            if (!refreshCookieLoaded) {
                cachedRefreshCookie = refreshCookie
                refreshCookieLoaded = true
            }
            if (cachedClientId == null) {
                cachedClientId = clientId
            }
            if (!apiBaseUrlLoaded) {
                cachedApiBaseUrl = apiBaseUrl
                apiBaseUrlLoaded = true
            }
            cachedFeedRefreshRequestId = prefs[KEY_FEED_REFRESH_REQUEST_ID]
            cachedLastAuthenticatedAt = prefs[KEY_LAST_AUTHENTICATED_AT]
            preloaded = true
        }
    }

    fun getAccessToken(): String? = cachedAccessToken

    /** Starts a login/register attempt without allowing the previous account's requests to authenticate it. */
    suspend fun beginAuthentication(): ApiSession = withContext(ioDispatcher) {
        preload()
        sessionMutationMutex.withLock {
            val ownerId = UUID.randomUUID().toString()
            dataStore.edit { prefs ->
                prefs.remove(KEY_ACCESS_TOKEN)
                prefs.remove(KEY_REFRESH_COOKIE)
                prefs.remove(KEY_LAST_AUTHENTICATED_AT)
                prefs.remove(KEY_FEED_REFRESH_REQUEST_ID)
                prefs.remove(KEY_PRODUCT_ANALYTICS_EVENTS)
                prefs.remove(KEY_READING_POSITIONS)
                prefs.remove(KEY_PENDING_OPENS)
                prefs[KEY_OWNER_ID] = ownerId
            }
            synchronized(cacheLock) {
                sessionGeneration += 1
                sessionOwnerId = ownerId
                cachedAccessToken = null
                cachedRefreshCookie = null
                cachedLastAuthenticatedAt = null
                cachedFeedRefreshRequestId = null
                accessTokenLoaded = true
                refreshCookieLoaded = true
                ApiSession(sessionGeneration, getApiBaseUrl(), sessionOwnerId)
            }
        }
    }

    fun currentSession(): ApiSession = synchronized(cacheLock) {
        ApiSession(sessionGeneration, getApiBaseUrl(), sessionOwnerId)
    }

    /** An operation captures this before suspending; null is only the initial preload state. */
    fun loadedSession(): ApiSession? = synchronized(cacheLock) {
        if (preloaded) ApiSession(sessionGeneration, getApiBaseUrl(), sessionOwnerId) else null
    }

    fun isCurrentSession(session: ApiSession): Boolean = synchronized(cacheLock) {
        preloaded && session.generation == sessionGeneration && session.apiBaseUrl == getApiBaseUrl() &&
            session.ownerId == sessionOwnerId
    }

    fun getAccessTokenIfCurrent(session: ApiSession): String? = synchronized(cacheLock) {
        if (isCurrentSession(session)) cachedAccessToken else null
    }

    suspend fun setAccessToken(token: String?) {
        preload()
        setAccessTokenIfCurrent(currentSession(), token)
    }

    suspend fun setAccessTokenIfCurrent(session: ApiSession, token: String?): Boolean = withContext(ioDispatcher) {
        preload()
        sessionMutationMutex.withLock {
            if (!isCurrentSession(session)) return@withLock false
            val encrypted = token?.let(::encrypt)
            dataStore.edit { prefs ->
                if (encrypted == null) prefs.remove(KEY_ACCESS_TOKEN) else prefs[KEY_ACCESS_TOKEN] = encrypted
            }
            synchronized(cacheLock) {
                cachedAccessToken = token
                accessTokenLoaded = true
            }
            true
        }
    }

    fun getRefreshCookie(): String? = cachedRefreshCookie

    fun getRefreshCookieIfCurrent(session: ApiSession): String? = synchronized(cacheLock) {
        if (isCurrentSession(session)) cachedRefreshCookie else null
    }

    suspend fun setRefreshCookie(rawCookie: String?) {
        preload()
        setRefreshCookieIfCurrent(currentSession(), rawCookie)
    }

    suspend fun setRefreshCookieIfCurrent(session: ApiSession, rawCookie: String?): Boolean = withContext(ioDispatcher) {
        preload()
        sessionMutationMutex.withLock {
            if (!isCurrentSession(session)) return@withLock false
            val encrypted = rawCookie?.let(::encrypt)
            dataStore.edit { prefs ->
                if (encrypted == null) prefs.remove(KEY_REFRESH_COOKIE) else prefs[KEY_REFRESH_COOKIE] = encrypted
            }
            synchronized(cacheLock) {
                cachedRefreshCookie = rawCookie
                refreshCookieLoaded = true
            }
            true
        }
    }

    fun getClientId(): String {
        cachedClientId?.let { return it }
        return UUID.randomUUID().toString().also { cachedClientId = it }
    }

    fun getApiBaseUrl(): String = cachedApiBaseUrl ?: defaultApiBaseUrl()

    fun getFeedRefreshRequestId(): String? = cachedFeedRefreshRequestId

    fun hasValidOfflineAccessLease(now: Long = System.currentTimeMillis()): Boolean =
        cachedLastAuthenticatedAt?.let { authenticatedAt ->
            authenticatedAt <= now + OFFLINE_CLOCK_SKEW_MS &&
                now - authenticatedAt <= OFFLINE_ACCESS_LEASE_MS
        } == true

    suspend fun recordAuthenticated(now: Long = System.currentTimeMillis()) = withContext(ioDispatcher) {
        preload()
        dataStore.edit { it[KEY_LAST_AUTHENTICATED_AT] = now }
        cachedLastAuthenticatedAt = now
    }

    suspend fun setFeedRefreshRequestId(requestId: String?) = withContext(ioDispatcher) {
        preload()
        dataStore.edit { prefs ->
            if (requestId.isNullOrBlank()) {
                prefs.remove(KEY_FEED_REFRESH_REQUEST_ID)
            } else {
                prefs[KEY_FEED_REFRESH_REQUEST_ID] = requestId
            }
        }
        cachedFeedRefreshRequestId = requestId?.takeIf(String::isNotBlank)
    }

    suspend fun enqueueProductAnalyticsEvent(type: String): ProductAnalyticsEvent =
        withContext(ioDispatcher) {
            preload()
            val event = ProductAnalyticsEvent(
                id = UUID.randomUUID().toString(),
                type = type,
                occurredOn = LocalDate.now(ZoneOffset.UTC).toString(),
            )
            dataStore.edit { prefs ->
                val pending = decodeProductAnalyticsEvents(prefs[KEY_PRODUCT_ANALYTICS_EVENTS])
                prefs[KEY_PRODUCT_ANALYTICS_EVENTS] =
                    encodeProductAnalyticsEvents(
                        (pending + event).takeLast(MAX_PENDING_ANALYTICS_EVENTS),
                    )
            }
            event
        }

    suspend fun pendingProductAnalyticsEvents(): List<ProductAnalyticsEvent> =
        withContext(ioDispatcher) {
            decodeProductAnalyticsEvents(dataStore.data.first()[KEY_PRODUCT_ANALYTICS_EVENTS])
        }

    suspend fun removeProductAnalyticsEvents(ids: Set<String>) = withContext(ioDispatcher) {
        preload()
        if (ids.isEmpty()) return@withContext
        dataStore.edit { prefs ->
            val remaining = decodeProductAnalyticsEvents(prefs[KEY_PRODUCT_ANALYTICS_EVENTS])
                .filterNot { it.id in ids }
            if (remaining.isEmpty()) {
                prefs.remove(KEY_PRODUCT_ANALYTICS_EVENTS)
            } else {
                prefs[KEY_PRODUCT_ANALYTICS_EVENTS] = encodeProductAnalyticsEvents(remaining)
            }
        }
    }

    suspend fun setApiBaseUrl(rawBaseUrl: String): String = withContext(ioDispatcher) {
        preload()
        sessionMutationMutex.withLock {
            val normalized = normalizeApiServerHost(rawBaseUrl)
            val previous = getApiBaseUrl()
            val changed = previous != normalized
            val ownerId = if (changed) UUID.randomUUID().toString() else sessionOwnerId
            dataStore.edit { prefs ->
                prefs[KEY_API_BASE_URL] = normalized
                prefs[KEY_OWNER_ID] = ownerId
                if (changed) {
                    prefs.remove(KEY_ACCESS_TOKEN)
                    prefs.remove(KEY_REFRESH_COOKIE)
                    prefs.remove(KEY_FEED_REFRESH_REQUEST_ID)
                    prefs.remove(KEY_PRODUCT_ANALYTICS_EVENTS)
                    prefs.remove(KEY_READING_POSITIONS)
                    prefs.remove(KEY_PENDING_OPENS)
                    prefs.remove(KEY_LAST_AUTHENTICATED_AT)
                }
            }
            synchronized(cacheLock) {
                cachedApiBaseUrl = normalized
                apiBaseUrlLoaded = true
                if (changed) {
                    sessionGeneration += 1
                    sessionOwnerId = ownerId
                    cachedAccessToken = null
                    cachedRefreshCookie = null
                    cachedFeedRefreshRequestId = null
                    cachedLastAuthenticatedAt = null
                    accessTokenLoaded = true
                    refreshCookieLoaded = true
                }
            }
            normalized
        }
    }

    suspend fun clear() = withContext(ioDispatcher) {
        preload()
        sessionMutationMutex.withLock {
            val ownerId = UUID.randomUUID().toString()
            val clientId = cachedClientId ?: getClientId()
            val apiBaseUrl = getApiBaseUrl()
            val legacyMigrationMarker = dataStore.data.first()[KEY_LEGACY_SESSION_MIGRATED]
            dataStore.edit { prefs ->
                prefs.clear()
                prefs[KEY_CLIENT_ID] = clientId
                prefs[KEY_API_BASE_URL] = apiBaseUrl
                prefs[KEY_OWNER_ID] = ownerId
                prefs[KEY_SCHEMA_VERSION] = SESSION_SCHEMA_VERSION
                if (legacyMigrationMarker != null) {
                    prefs[KEY_LEGACY_SESSION_MIGRATED] = legacyMigrationMarker
                }
            }
            synchronized(cacheLock) {
                sessionGeneration += 1
                sessionOwnerId = ownerId
                cachedAccessToken = null
                cachedRefreshCookie = null
                cachedClientId = clientId
                cachedApiBaseUrl = apiBaseUrl
                cachedFeedRefreshRequestId = null
                cachedLastAuthenticatedAt = null
                accessTokenLoaded = true
                refreshCookieLoaded = true
                apiBaseUrlLoaded = true
                preloaded = true
            }
        }
    }

    /**
     * Encrypts a plaintext value with AES256/GCM. The format is
     * `iv (12 bytes) || ciphertext || gcm tag (16 bytes)`, encoded as
     * base64 for storage. A new IV is generated for every call, so
     * the same plaintext produces different ciphertexts each time.
     */
    private fun encrypt(plaintext: String): String {
        val key = masterKeyKey()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        // The IV is generated internally by the cipher; for storage
        // we re-init the cipher with the same IV to produce a
        // self-contained blob.
        val blob = ByteArray(iv.size + ciphertext.size)
        System.arraycopy(iv, 0, blob, 0, iv.size)
        System.arraycopy(ciphertext, 0, blob, iv.size, ciphertext.size)
        return Base64.encodeToString(blob, Base64.NO_WRAP)
    }

    private fun decrypt(payload: String?): String? {
        if (payload.isNullOrBlank()) return null
        val blob = runCatching { Base64.decode(payload, Base64.NO_WRAP) }.getOrNull() ?: return null
        if (blob.size <= GCM_IV_LENGTH) return null
        val iv = blob.copyOfRange(0, GCM_IV_LENGTH)
        val ciphertext = blob.copyOfRange(GCM_IV_LENGTH, blob.size)
        return runCatching {
            val key = masterKeyKey()
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_LENGTH, iv))
            String(cipher.doFinal(ciphertext), Charsets.UTF_8)
        }
            .onFailure { Log.w(TAG, "Stored session value could not be decrypted", it) }
            .getOrNull()
    }

    /**
     * Derive a stable AES-256 key from the master key alias. The
     * master key is a 256-bit AES key, so we can use it directly
     * without an extra HKDF step. (Internally `MasterKey` uses
     * `AES256_GCM` with HKDF-4KB, so the key bound to the alias
     * is already a usable AES-256 key.)
     */
    private fun masterKeyKey(): SecretKey {
        cachedSecretKey?.let { return it }
        return synchronized(keyLock) {
            cachedSecretKey?.let { return@synchronized it }
            // Force androidx.security to create the alias before reading it
            // directly. Some devices return null for an alias that has not
            // been materialized yet, and casting that null crashes OkHttp
            // when the refresh cookie is persisted after login.
            runCatching { ensureMasterKeyExists() }
                .onFailure { Log.w(TAG, "MasterKey initialization failed; falling back to direct key generation", it) }
            val alias = MASTER_KEY_ALIAS
            val ks = java.security.KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val existing = ks.getEntry(alias, null)
            val resolved = if (existing is java.security.KeyStore.SecretKeyEntry) {
                existing.secretKey
            } else {
                if (existing != null) {
                    Log.w(TAG, "Unexpected AndroidKeyStore entry for $alias; regenerating session key")
                    ks.deleteEntry(alias)
                } else {
                    Log.w(TAG, "AndroidKeyStore entry for $alias was missing; generating session key")
                }
                generateMasterKey(alias)
            }
            cachedSecretKey = resolved
            resolved
        }
    }

    private fun generateMasterKey(alias: String): SecretKey {
        val keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        keyGenerator.init(
            KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return keyGenerator.generateKey()
    }

    private fun ensureMasterKeyExists() {
        // Accessing the lazy value runs MasterKey.Builder.build(), which
        // creates the AndroidKeyStore alias when it is absent. The keyAlias
        // accessor is not public in all androidx.security versions, so the
        // app keeps using the documented default alias constant below.
        masterKey.toString()
    }

    private suspend fun migrateLegacyIfPresent(): Boolean {
        val legacyFile = legacySessionPreferencesFile(appContext)
        if (!legacyFile.exists()) return false
        Log.d(TAG, "Migrating legacy session from ${legacyFile.absolutePath}")
        val existing = dataStore.data.first()
        if (existing[KEY_LEGACY_SESSION_MIGRATED] == "true") {
            return false
        }

        if (existing[KEY_ACCESS_TOKEN] != null || existing[KEY_REFRESH_COOKIE] != null) {
            dataStore.edit { prefs ->
                prefs[KEY_LEGACY_SESSION_MIGRATED] = "true"
            }
            return true
        }

        val legacy = legacyPreferencesFactory?.invoke(appContext)
            ?: openLegacyEncryptedPreferences(appContext, masterKey)
        val accessToken = legacy.getString("access_token", null)
        val refreshCookie = legacy.getString("refresh_cookie", null)
        val clientId = legacy.getString("client_id", null)
        dataStore.edit { prefs ->
            if (accessToken != null) prefs[KEY_ACCESS_TOKEN] = encrypt(accessToken)
            if (refreshCookie != null) prefs[KEY_REFRESH_COOKIE] = encrypt(refreshCookie)
            if (clientId != null) prefs[KEY_CLIENT_ID] = clientId
            prefs[KEY_LEGACY_SESSION_MIGRATED] = "true"
        }
        synchronized(cacheLock) {
            cachedAccessToken = accessToken
            cachedRefreshCookie = refreshCookie
            cachedClientId = clientId
            accessTokenLoaded = true
            refreshCookieLoaded = true
        }
        legacy.edit().clear().apply()
        return true
    }

    private fun normalizeStoredApiBaseUrl(rawBaseUrl: String?): String =
        rawBaseUrl
            ?.let { runCatching { normalizeApiServerHost(it) }.getOrNull() }
            ?: defaultApiBaseUrl()

    private fun defaultApiBaseUrl(): String = normalizeApiServerHost(BuildConfig.API_BASE_URL)

    @Serializable
    internal data class Bookmark(val position: ReadingPosition, val pending: Boolean)

    private fun positions(prefs: Preferences): Map<String, Bookmark> =
        Json.decodeFromString(prefs[KEY_READING_POSITIONS] ?: "{}")

    internal suspend fun pendingOpens(): Map<String, Long> =
        Json.decodeFromString(dataStore.data.first()[KEY_PENDING_OPENS] ?: "{}")

    internal suspend fun recordOpen(id: String, at: Long, delivered: Boolean = false) {
        dataStore.edit { prefs ->
            val rows = Json.decodeFromString<MutableMap<String, Long>>(prefs[KEY_PENDING_OPENS] ?: "{}")
            if (delivered) {
                if (rows[id] != at) return@edit
                rows.remove(id)
            } else {
                rows[id] = at
                // Only the most recent 50 distinct opens can appear in History.
                if (rows.size > 50) rows.remove(rows.minBy { it.value }.key)
            }
            prefs[KEY_PENDING_OPENS] = Json.encodeToString(rows)
        }
    }

    internal suspend fun readingPositions() = withContext(ioDispatcher) {
        positions(dataStore.data.first())
    }

    internal suspend fun storePosition(
        id: String,
        position: ReadingPosition?,
        pending: Boolean,
        expected: Long? = null,
    ) = withContext(ioDispatcher) {
        dataStore.edit { prefs ->
            val rows = positions(prefs).toMutableMap()
            val current = rows[id]
            if (expected != null && current?.position?.recordedAt != expected) return@edit
            if (expected == null && !pending && current?.pending == true) return@edit
            // Acknowledgements use server time. Only compare edits from the same clock.
            if (expected == null && position != null && current?.pending == pending &&
                (current.position.recordedAt ?: 0) > (position.recordedAt ?: 0)
            ) return@edit
            rows.remove(id)
            if (position != null) rows[id] = Bookmark(position, pending)
            val synced = rows.filterValues { !it.pending }.keys
            for (old in synced.take((synced.size - 500).coerceAtLeast(0))) rows.remove(old)
            prefs[KEY_READING_POSITIONS] = Json.encodeToString(rows)
        }
        Unit
    }

    private fun decodeProductAnalyticsEvents(value: String?): List<ProductAnalyticsEvent> =
        value.orEmpty().lineSequence().mapNotNull { line ->
            val parts = line.split(':', limit = 3)
            if (parts.size != 3) return@mapNotNull null
            val (id, type, occurredOn) = parts
            if (type !in PRODUCT_ANALYTICS_EVENT_TYPES) return@mapNotNull null
            ProductAnalyticsEvent(id, type, occurredOn)
        }.toList()

    private fun encodeProductAnalyticsEvents(events: List<ProductAnalyticsEvent>): String =
        events.joinToString("\n") { "${it.id}:${it.type}:${it.occurredOn}" }

    companion object {
        private const val TAG = "SessionStore"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_IV_LENGTH = 12
        private const val GCM_TAG_LENGTH = 128
        private const val MASTER_KEY_ALIAS = "_androidx_security_master_key_"
        private const val MAX_PENDING_ANALYTICS_EVENTS = 50
        private const val OFFLINE_ACCESS_LEASE_MS = 7L * 24 * 60 * 60 * 1000
        private const val OFFLINE_CLOCK_SKEW_MS = 5L * 60 * 1000
        private val PRODUCT_ANALYTICS_EVENT_TYPES =
            setOf("app_opened", "offline_restore", "article_completed")

        private const val SESSION_SCHEMA_VERSION = 3L
        private val KEY_SCHEMA_VERSION = longPreferencesKey("session_schema_version")
        private val KEY_OWNER_ID = stringPreferencesKey("session_owner_id")
        private val KEY_ACCESS_TOKEN = stringPreferencesKey("access_token")
        private val KEY_REFRESH_COOKIE = stringPreferencesKey("refresh_cookie")
        private val KEY_CLIENT_ID = stringPreferencesKey("client_id")
        private val KEY_API_BASE_URL = stringPreferencesKey("api_base_url")
        private val KEY_FEED_REFRESH_REQUEST_ID = stringPreferencesKey("feed_refresh_request_id")
        private val KEY_PENDING_OPENS = stringPreferencesKey("pending_article_opens")
        private val KEY_READING_POSITIONS = stringPreferencesKey("reading_positions")
        private val KEY_PRODUCT_ANALYTICS_EVENTS = stringPreferencesKey("product_analytics_events")
        private val KEY_LAST_AUTHENTICATED_AT = longPreferencesKey("last_authenticated_at")
        private val KEY_LEGACY_SESSION_MIGRATED = stringPreferencesKey("legacy_session_migrated")
    }
}

private typealias LegacyPreferencesFactory = (Context) -> SharedPreferences

@Suppress("DEPRECATION")
private fun openLegacyEncryptedPreferences(context: Context, masterKey: MasterKey): SharedPreferences =
    EncryptedSharedPreferences.create(
        context,
        "rss_secure_session",
        masterKey,
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

internal fun legacySessionPreferencesFile(context: Context): java.io.File =
    java.io.File(context.applicationContext.filesDir.parentFile, "shared_prefs/rss_secure_session.xml")

/**
 * Top-level DataStore delegate for the session. The `preferencesDataStore`
 * extension can't be declared at file-level twice; centralizing it here
 * ensures a single [DataStore] per process.
 */
private val Context.sessionDataStore: DataStore<Preferences> by preferencesDataStore(
    name = "rss_secure_session",
)
