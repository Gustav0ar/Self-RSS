package com.selffeed.android.network

import android.annotation.SuppressLint
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Observes validated network connectivity at the process level. Used to:
 * - Pause/resume the SSE read-state stream when connectivity is lost/gained.
 * - Skip retries when the device is known to be offline (faster failure path).
 * - Surface an online indicator to the UI.
 *
 * The StateFlow starts `false` and is updated to `true` only once a network
 * with the INTERNET capability and validated status is observed. We use the
 * [ProcessLifecycleOwner] so callbacks are unregistered when the process is
 * fully torn down.
 */
interface NetworkMonitor {
    val wifi: Boolean get() = false
    val wifiChanges: kotlinx.coroutines.flow.Flow<Boolean> get() = kotlinx.coroutines.flow.emptyFlow()
    val online: StateFlow<Boolean>
    val unmetered: StateFlow<Boolean>
        get() = online

    /** True once at least one validated network has been observed. */
    val hasBeenOnline: Boolean
}

class AndroidNetworkMonitor(
    private val context: Context,
    lifecycleOwner: LifecycleOwner = ProcessLifecycleOwner.get(),
) : NetworkMonitor, DefaultLifecycleObserver {

    private val _online = MutableStateFlow(false)
    override val online: StateFlow<Boolean> = _online.asStateFlow()
    private val _unmetered = MutableStateFlow(false)
    override val unmetered: StateFlow<Boolean> = _unmetered.asStateFlow()
    private val validatedNetworks = mutableMapOf<Network, NetworkCapabilities>()

    private val hasBeenOnlineFlag = AtomicBoolean(false)
    override val hasBeenOnline: Boolean
        get() = hasBeenOnlineFlag.get()

    private val cm: ConnectivityManager =
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

    // A second validated interface may be present while cellular is the default route.
    override val wifi: Boolean
        get() = cm.getNetworkCapabilities(cm.activeNetwork)?.let {
            it.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
                it.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        } == true

    private val defaultWifi = MutableStateFlow(wifi)
    override val wifiChanges = defaultWifi.asStateFlow()
    private val defaultCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            defaultWifi.value = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
                capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        }
        override fun onLost(network: Network) { defaultWifi.value = false }
    }

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            // onCapabilitiesChanged is the source of truth for validated access;
            // onAvailable alone can fire for a captive portal that's still
            // unvalidated.
            log("onAvailable: $network")
        }

        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            val hasInternet = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            val validated = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            synchronized(validatedNetworks) {
                if (hasInternet && validated) validatedNetworks[network] = capabilities
                else validatedNetworks.remove(network)
                recalculateConnectivity()
            }
        }

        override fun onLost(network: Network) {
            log("onLost: $network")
            synchronized(validatedNetworks) {
                validatedNetworks.remove(network)
                recalculateConnectivity()
            }
        }
    }

    init {
        // Seed from current state so we don't emit a false→true transition on
        // launch when the device is already online.
        cm.activeNetwork?.let { network ->
            cm.getNetworkCapabilities(network)?.let { capabilities ->
                if (
                    capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                    capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                ) {
                    validatedNetworks[network] = capabilities
                }
            }
        }
        recalculateConnectivity()

        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        cm.registerNetworkCallback(request, callback)
        cm.registerDefaultNetworkCallback(defaultCallback)

        val registerObserver = Runnable { lifecycleOwner.lifecycle.addObserver(this) }
        val mainLooper = Looper.getMainLooper()
        if (mainLooper == null || Looper.myLooper() == mainLooper) {
            registerObserver.run()
        } else {
            Handler(mainLooper).post(registerObserver)
        }
    }

    override fun onStop(owner: LifecycleOwner) {
        // No-op: keep monitoring so the next app-open knows the real state.
    }

    override fun onDestroy(owner: LifecycleOwner) {
        runCatching { cm.unregisterNetworkCallback(callback) }
        runCatching { cm.unregisterNetworkCallback(defaultCallback) }
    }

    private fun recalculateConnectivity() {
        val capabilities = validatedNetworks.values.toList()
        val online = capabilities.isNotEmpty()
        _online.value = online
        _unmetered.value = capabilities.any { isUnmeteredCapabilities(it) }
        if (online) hasBeenOnlineFlag.set(true)
    }

    internal companion object {
        @SuppressLint("InlinedApi")
        internal fun isUnmeteredCapabilities(
            capabilities: NetworkCapabilities,
            sdkInt: Int = Build.VERSION.SDK_INT,
        ): Boolean {
            val unmetered = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) ||
                (sdkInt >= Build.VERSION_CODES.R &&
                    capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_TEMPORARILY_NOT_METERED))
            val notRoaming = sdkInt < Build.VERSION_CODES.P ||
                capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_ROAMING)
            return unmetered && notRoaming
        }
    }

    private fun log(message: String) {
        if (com.selffeed.android.BuildConfig.DEBUG) {
            Log.d("NetworkMonitor", message)
        }
    }
}
