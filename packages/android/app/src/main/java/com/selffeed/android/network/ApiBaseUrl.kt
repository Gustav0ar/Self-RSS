package com.selffeed.android.network

import com.selffeed.android.BuildConfig
import okhttp3.HttpUrl
import java.net.URI
import java.util.concurrent.ConcurrentHashMap

private const val REQUIRED_API_SEGMENT = "api"
private const val REQUIRED_API_VERSION_SEGMENT = "v1"
private val REQUIRED_API_PATH = listOf(REQUIRED_API_SEGMENT, REQUIRED_API_VERSION_SEGMENT)
private const val MAX_URL_CACHE_ENTRIES = 64

private data class ParsedApiBase(
    val url: HttpUrl,
    val encodedPrefix: String,
)

private val apiBaseCache = ConcurrentHashMap<String, ParsedApiBase>()
private val configuredBaseCache = ConcurrentHashMap<String, ConfiguredApiBaseUrl>()
@Volatile private var lastApiBaseEntry: Pair<String, ParsedApiBase>? = null
@Volatile private var lastConfiguredBaseEntry: Pair<String, ConfiguredApiBaseUrl>? = null

private fun normalizeEncodedPrefix(url: HttpUrl): String {
    val raw = url.encodedPath
    val trimmed = raw.trimEnd('/')
    return if (trimmed == "/") "" else trimmed
}

private fun cachedParsedApiBase(rawBaseUrl: String): ParsedApiBase {
    lastApiBaseEntry?.let { (key, value) -> if (key == rawBaseUrl) return value }
    apiBaseCache[rawBaseUrl]?.let {
        lastApiBaseEntry = rawBaseUrl to it
        return it
    }
    val url = computeApiBaseUrlToHttpUrl(rawBaseUrl)
    val parsed = ParsedApiBase(
        url = url,
        encodedPrefix = normalizeEncodedPrefix(url),
    )
    if (apiBaseCache.size >= MAX_URL_CACHE_ENTRIES) apiBaseCache.clear()
    apiBaseCache[rawBaseUrl] = parsed
    lastApiBaseEntry = rawBaseUrl to parsed
    return parsed
}

private fun cachedConfiguredBase(rawBaseUrl: String): ConfiguredApiBaseUrl {
    lastConfiguredBaseEntry?.let { (key, value) -> if (key == rawBaseUrl) return value }
    configuredBaseCache[rawBaseUrl]?.let {
        lastConfiguredBaseEntry = rawBaseUrl to it
        return it
    }
    val parsed = parseConfiguredApiBaseUrl(rawBaseUrl)
    if (configuredBaseCache.size >= MAX_URL_CACHE_ENTRIES) configuredBaseCache.clear()
    configuredBaseCache[rawBaseUrl] = parsed
    lastConfiguredBaseEntry = rawBaseUrl to parsed
    return parsed
}

fun normalizeApiBaseUrl(rawBaseUrl: String): String = apiBaseUrlFromServerHost(rawBaseUrl)

fun normalizeApiServerHost(rawServerHost: String): String {
    val authority = parseServerHost(rawServerHost)
    val host = formatServerHost(authority.host, authority.port)
    val scheme = authority.scheme ?: return host
    val origin = "$scheme://$host"
    // Keep the existing host-only identity whenever it resolves to the same endpoint.
    return if (apiBaseUrlFromServerHost(host) == apiBaseUrlFromServerHost(origin)) host else origin
}

fun apiBaseUrlFromServerHost(
    serverHost: String,
    defaultBaseUrl: String = BuildConfig.API_BASE_URL,
): String {
    val authority = parseServerHost(serverHost)
    val defaultBase = parseConfiguredApiBaseUrl(defaultBaseUrl)
    val hostKind = hostKind(authority.host)
    val scheme = authority.scheme
        ?: inferredScheme(hostKind = hostKind, explicitPort = authority.port)
        ?: defaultBase.url.scheme
    val port = when {
        authority.port != -1 -> authority.port
        authority.scheme != null || hostKind == HostKind.PUBLIC -> -1
        defaultBase.explicitPort != -1 -> defaultBase.explicitPort
        else -> -1
    }
    val base = buildHttpUrl(
        scheme = scheme,
        host = authority.host,
        port = port,
        pathSegments = defaultBase.pathSegments,
    )
    return base.toString().trimEnd('/') + "/"
}

private fun parseConfiguredApiBaseUrl(rawBaseUrl: String): ConfiguredApiBaseUrl {
    val trimmed = rawBaseUrl.trim()
    if (trimmed.isBlank()) throw invalidApiBaseUrl()

    val candidate = if (trimmed.contains("://")) trimmed else "https://$trimmed"
    val uri = runCatching { URI(candidate) }.getOrElse { throw invalidApiBaseUrl(it) }
    val scheme = uri.scheme?.lowercase() ?: throw invalidApiBaseUrl()
    val host = uri.host?.takeIf { it.isNotBlank() } ?: throw invalidApiBaseUrl()

    if (scheme != "http" && scheme != "https") {
        throw IllegalArgumentException("Server URL must use HTTP or HTTPS.")
    }
    if (!uri.userInfo.isNullOrBlank()) {
        throw IllegalArgumentException("Server URL must not include credentials.")
    }

    val pathSegments = configuredApiPathSegments(uri.path.orEmpty())
    val url = buildHttpUrl(scheme = scheme, host = host, port = uri.port, pathSegments = pathSegments)
    return ConfiguredApiBaseUrl(
        url = url,
        explicitPort = uri.port,
        pathSegments = pathSegments,
        encodedPrefix = normalizeEncodedPrefix(url),
    )
}

fun apiEndpointUrl(baseUrl: String, endpointPath: String): HttpUrl {
    val base = cachedParsedApiBase(baseUrl).url
    val builder = base.newBuilder()
    endpointPath.pathSegments().forEach { builder.addPathSegment(it) }
    return builder.build()
}

private fun matchesEncodedPrefix(path: String, prefix: String): Boolean {
    if (prefix.isEmpty()) return true
    if (!path.startsWith(prefix)) return false
    return path.length == prefix.length || path[prefix.length] == '/'
}

private fun buildRewrittenUrl(targetUrl: HttpUrl, original: HttpUrl, encodedPath: String): HttpUrl {
    // Start from targetUrl (already canonicalized scheme/host/port) so OkHttp skips
    // re-running expensive IDNA/punycode host canonicalization on every request.
    val builder = targetUrl.newBuilder().encodedPath(encodedPath)
    original.encodedQuery?.let { builder.encodedQuery(it) }
    original.encodedFragment?.let { builder.encodedFragment(it) }
    return builder.build()
}

fun rewriteApiRequestUrl(
    original: HttpUrl,
    configuredBaseUrl: String,
    defaultBaseUrl: String = BuildConfig.API_BASE_URL,
): HttpUrl {
    val targetBase = cachedParsedApiBase(configuredBaseUrl)
    val defaultBase = cachedConfiguredBase(defaultBaseUrl)
    val origPath = original.encodedPath
    val targetPrefix = targetBase.encodedPrefix
    val targetUrl = targetBase.url

    // Fast path 1: already targeting the configured origin and base prefix.
    if (original.scheme == targetUrl.scheme &&
        original.host == targetUrl.host &&
        original.port == targetUrl.port &&
        matchesEncodedPrefix(origPath, targetPrefix)
    ) {
        return original
    }

    val defaultPrefix = defaultBase.encodedPrefix
    // Fast path 2: same API path prefix (e.g. /api/v1 -> /api/v1), swap origin without path decoding.
    if (defaultPrefix == targetPrefix && matchesEncodedPrefix(origPath, defaultPrefix)) {
        return buildRewrittenUrl(targetUrl, original, origPath)
    }

    // Fast path 3: encoded path prefix swap without decoding/allocating pathSegments lists.
    val relativeSuffix = when {
        defaultPrefix.isNotEmpty() && matchesEncodedPrefix(origPath, defaultPrefix) ->
            origPath.substring(defaultPrefix.length)
        targetPrefix.isNotEmpty() && matchesEncodedPrefix(origPath, targetPrefix) ->
            origPath.substring(targetPrefix.length)
        else -> origPath
    }
    val newEncodedPath = if (relativeSuffix.isEmpty() || relativeSuffix == "/") {
        if (targetPrefix.isEmpty()) "/" else targetPrefix
    } else if (relativeSuffix.startsWith('/')) {
        targetPrefix + relativeSuffix
    } else {
        "$targetPrefix/$relativeSuffix"
    }
    return buildRewrittenUrl(targetUrl, original, newEncodedPath)
}

private fun computeApiBaseUrlToHttpUrl(rawBaseUrl: String): HttpUrl {
    val normalized = normalizeApiBaseUrl(rawBaseUrl)
    val uri = URI(normalized)
    return buildHttpUrl(
        scheme = uri.scheme.lowercase(),
        host = uri.host,
        port = uri.port,
        pathSegments = uri.path.orEmpty().pathSegments(),
    )
}

private fun parseServerHost(rawServerHost: String): ServerHost {
    val trimmed = rawServerHost.trim().trimEnd('/')
    if (trimmed.isBlank()) throw invalidServerHost()

    val hasExplicitScheme = trimmed.contains("://")
    val candidate = if (trimmed.contains("://")) {
        trimmed
    } else {
        "http://${trimmed.substringBefore('/').substringBefore('?').substringBefore('#')}"
    }
    val uri = runCatching { URI(candidate) }.getOrElse { throw invalidServerHost(it) }
    val scheme = uri.scheme?.lowercase()
    if (scheme != null && scheme != "http" && scheme != "https") {
        throw IllegalArgumentException("Server must use HTTP or HTTPS.")
    }
    if (!uri.userInfo.isNullOrBlank()) {
        throw IllegalArgumentException("Server must not include credentials.")
    }

    val host = uri.host?.takeIf { it.isNotBlank() } ?: throw invalidServerHost()
    return ServerHost(
        scheme = if (hasExplicitScheme) scheme else null,
        host = host.lowercase(),
        port = uri.port,
    )
}

private fun formatServerHost(host: String, port: Int): String {
    val displayHost = if (host.contains(":") && !host.startsWith("[")) "[$host]" else host
    return if (port != -1) "$displayHost:$port" else displayHost
}

private fun configuredApiPathSegments(path: String): List<String> {
    val segments = path.pathSegments()
    return segments.ifEmpty { REQUIRED_API_PATH }
}

private fun inferredScheme(hostKind: HostKind, explicitPort: Int): String? =
    when {
        hostKind == HostKind.PUBLIC && explicitPort == -1 -> "https"
        hostKind == HostKind.PUBLIC && explicitPort == 443 -> "https"
        hostKind == HostKind.PUBLIC && explicitPort == 80 -> "http"
        hostKind != HostKind.PUBLIC -> "http"
        else -> null
    }

private fun hostKind(host: String): HostKind =
    when {
        host == "localhost" -> HostKind.LOCAL
        host == "10.0.2.2" -> HostKind.LOCAL
        host.isPrivateIpv4Host() -> HostKind.LOCAL
        host.contains(":") -> HostKind.LOCAL
        else -> HostKind.PUBLIC
    }

private fun String.isPrivateIpv4Host(): Boolean {
    val parts = split(".").mapNotNull { it.toIntOrNull() }
    if (parts.size != 4 || parts.any { it !in 0..255 }) return false
    return when {
        parts[0] == 10 -> true
        parts[0] == 127 -> true
        parts[0] == 192 && parts[1] == 168 -> true
        parts[0] == 172 && parts[1] in 16..31 -> true
        else -> false
    }
}

private fun buildHttpUrl(
    scheme: String,
    host: String,
    port: Int,
    pathSegments: List<String>,
): HttpUrl {
    val builder = HttpUrl.Builder()
        .scheme(scheme)
        .host(host)
    if (port != -1) builder.port(port)
    pathSegments.forEach { builder.addPathSegment(it) }
    return builder.build()
}

private fun String.pathSegments(): List<String> =
    trim('/').split('/').filter { it.isNotBlank() }

private fun List<String>.startsWithSegments(prefix: List<String>): Boolean =
    prefix.isNotEmpty() && size >= prefix.size && take(prefix.size) == prefix

private fun invalidApiBaseUrl(cause: Throwable? = null): IllegalArgumentException =
    IllegalArgumentException("Enter a valid server URL.", cause)

private fun invalidServerHost(cause: Throwable? = null): IllegalArgumentException =
    IllegalArgumentException("Enter a valid server, for example 10.0.22.22:3000.", cause)

private data class ServerHost(
    val scheme: String?,
    val host: String,
    val port: Int,
)

private data class ConfiguredApiBaseUrl(
    val url: HttpUrl,
    val explicitPort: Int,
    val pathSegments: List<String>,
    val encodedPrefix: String,
)

private enum class HostKind {
    LOCAL,
    PUBLIC,
}
