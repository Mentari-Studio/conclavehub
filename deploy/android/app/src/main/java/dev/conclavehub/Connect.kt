package dev.conclavehub

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import javax.net.ssl.SSLException

internal const val DEFAULT_PORT = "3155"
private const val PRO_DOMAIN = "conclavehub.com"

/** A scanned "Connect phone or tablet" code: `<server>/q/<code>`. */
internal data class PairLink(val base: String, val code: String)

internal fun parsePairLink(text: String): PairLink? {
    val match = Regex("(https?://.+)/q/([A-Za-z0-9]{6})").matchEntire(text.trim()) ?: return null
    val base = match.groupValues[1].toHttpUrlOrNull() ?: return null
    return PairLink(base.toString().trimEnd('/'), match.groupValues[2])
}

/** Accepts a plain HTTP(S) ConclaveHub server URL scanned from a tunnel or browser QR code. */
internal fun parseScannedServerUrl(text: String): String? {
    val trimmed = text.trim()
    val parsed = trimmed.toHttpUrlOrNull() ?: return null
    if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty() || parsed.query != null || parsed.fragment != null) return null
    // Reject malformed pairing paths like /q/short so broken pair codes are not treated as server base URLs.
    if (Regex(".*/q/[^/]+/?$").matches(parsed.encodedPath)) return null
    return parsed.toString().trimEnd('/')
}

/** The addresses to try for what a person typed. A pasted `http://host:port` wins over the other two fields. */
internal fun ownServerUrls(scheme: String, host: String, port: String): List<String> {
    val typed = host.trim().trimEnd('/')
    if ("://" in typed) return listOfNotNull(typed.toHttpUrlOrNull()?.toString()?.trimEnd('/'))
    val inHost = Regex("(.+):(\\d{1,5})").matchEntire(typed)
    val name = inHost?.groupValues?.get(1) ?: typed
    val number = inHost?.groupValues?.get(2) ?: port.trim()
    val urls = if (number.isEmpty()) listOf("$scheme://$name", "$scheme://$name:$DEFAULT_PORT") else listOf("$scheme://$name:$number")
    return urls.mapNotNull { it.toHttpUrlOrNull()?.toString()?.trimEnd('/') }
}

/** A Pro ID, or the whole address it is part of, becomes the addresses that ID can have. */
internal fun proServerUrls(id: String): List<String> {
    val name = id.trim().lowercase().removePrefix("https://").substringBefore('/')
        .removeSuffix(".$PRO_DOMAIN").removeSuffix("-relay")
    if (!Regex("[a-z0-9][a-z0-9-]{0,56}").matches(name)) return emptyList()
    return listOf("https://$name-relay.$PRO_DOMAIN", "https://$name.$PRO_DOMAIN")
}

/** The first address in the list where ConclaveHub answers. All are tried at once, so a dead one costs no extra wait. */
internal suspend fun Api.findServer(urls: List<String>): Pair<String, JSONObject> = coroutineScope {
    val tries = urls.map { url -> async { runCatching { url to serverState(url).also { it.getBoolean("needsAdmin") } } } }
    val results = tries.map { it.await() }
    results.firstNotNullOfOrNull { it.getOrNull() } ?: throw results.first().exceptionOrNull()!!
}

internal fun connectError(err: Throwable, pro: Boolean = false): String = when {
    pro -> "No ConclaveHub answers for this ID. Check the spelling, and that your server is turned on."
    err is SSLException -> "This server's certificate is not trusted. Try http, or the address from Tailscale."
    err is IOException -> "Could not find ConclaveHub there. Check that it is running, and that both devices are on the same Wi-Fi."
    err is JSONException || err is Unauthorized || err is ApiFailure -> "Something answers there, but it is not ConclaveHub. Check the address and port."
    else -> err.message ?: "Could not connect."
}

/** The other addresses of a home or office network (the /24 around this device). */
internal fun neighbours(own: String): List<String> {
    val prefix = own.substringBeforeLast('.')
    return (1..254).map { "$prefix.$it" }.filter { it != own }
}

private fun wifiAddresses(): List<String> = NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
    .filter { it.isUp && (it.name.startsWith("wlan") || it.name.startsWith("eth")) }
    .flatMap { it.inetAddresses.toList() }
    .filter { it is Inet4Address && it.isSiteLocalAddress }
    .mapNotNull { it.hostAddress }

internal fun buildDiscoveredUrl(host: String, port: Int, https: Boolean, basePath: String): String? {
    val cleanHost = host.trim().trim('[', ']')
    if (cleanHost.isEmpty() || port !in 1..65535) return null
    val formattedHost = if (':' in cleanHost) "[$cleanHost]" else cleanHost
    val scheme = if (https) "https" else "http"
    val cleanPath = basePath.trim().trimEnd('/').let { if (it.isEmpty() || it == "/") "" else if (it.startsWith("/")) it else "/$it" }
    return "$scheme://$formattedHost:$port$cleanPath".toHttpUrlOrNull()?.toString()?.trimEnd('/')
}

/**
 * Looks for ConclaveHub on this Wi-Fi via Android NSD/mDNS (`_conclavehub._tcp.`)
 * in parallel with the legacy /24 port 3155 scan so custom ports and HTTPS work seamlessly.
 */
internal suspend fun Api.discover(context: Context? = null, onFound: (String) -> Unit) = coroutineScope {
    val knock: CoroutineDispatcher = Dispatchers.IO.limitedParallelism(64)
    val seen = java.util.Collections.synchronizedSet(mutableSetOf<String>())
    fun emit(url: String) {
        if (seen.add(url)) onFound(url)
    }

    val mdnsJob = if (context != null) launch(Dispatchers.IO) {
        val nsd = runCatching { context.getSystemService(NsdManager::class.java) }.getOrNull() ?: return@launch
        val pending = Channel<NsdServiceInfo>(Channel.UNLIMITED)
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {}
            override fun onServiceFound(service: NsdServiceInfo) {
                if (service.serviceType.contains("_conclavehub._tcp")) pending.trySend(service)
            }
            override fun onServiceLost(service: NsdServiceInfo) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) { pending.close() }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
        }
        val started = runCatching {
            nsd.discoverServices("_conclavehub._tcp.", NsdManager.PROTOCOL_DNS_SD, listener)
        }.isSuccess
        if (!started) return@launch
        val resolveLock = Mutex()
        try {
            withTimeoutOrNull(4500L) {
                for (service in pending) {
                    val resolved = resolveLock.withLock {
                        val result = kotlinx.coroutines.CompletableDeferred<NsdServiceInfo?>()
                        @Suppress("DEPRECATION")
                        runCatching {
                            nsd.resolveService(service, object : NsdManager.ResolveListener {
                                override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {
                                    result.complete(null)
                                }
                                override fun onServiceResolved(info: NsdServiceInfo) {
                                    result.complete(info)
                                }
                            })
                        }.onFailure { result.complete(null) }
                        withTimeoutOrNull(1500L) { result.await() }
                    } ?: continue
                    @Suppress("DEPRECATION")
                    val host = resolved.host?.hostAddress ?: continue
                    val attrs = resolved.attributes
                    val https = attrs["https"]?.toString(Charsets.UTF_8) == "1"
                    val basePath = attrs["path"]?.toString(Charsets.UTF_8).orEmpty()
                    val url = buildDiscoveredUrl(host, resolved.port, https, basePath) ?: continue
                    if (runCatching { serverState(url).getBoolean("needsAdmin") }.isSuccess) emit(url)
                }
            }
        } finally {
            pending.close()
            runCatching { nsd.stopServiceDiscovery(listener) }
        }
    } else null

    val hosts = withContext(Dispatchers.IO) { runCatching { wifiAddresses() }.getOrDefault(emptyList()) }.flatMap(::neighbours)
    val knockJob = launch {
        coroutineScope {
            hosts.forEach { host ->
                launch {
                    val open = withContext(knock) {
                        runCatching { Socket().use { it.connect(InetSocketAddress(host, DEFAULT_PORT.toInt()), 700) } }.isSuccess
                    }
                    if (!open) return@launch
                    val url = "http://$host:$DEFAULT_PORT"
                    if (runCatching { serverState(url).getBoolean("needsAdmin") }.isSuccess) emit(url)
                }
            }
        }
    }
    knockJob.join()
    mdnsJob?.join()
}
