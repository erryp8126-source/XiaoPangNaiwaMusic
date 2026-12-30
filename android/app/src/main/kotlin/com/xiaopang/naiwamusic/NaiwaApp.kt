package com.xiaopang.naiwamusic

import android.app.Application
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.util.Log
import com.xiaopang.naiwamusic.config.AppPrefs
import com.xiaopang.naiwamusic.config.CrashLogManager
import com.xiaopang.naiwamusic.player.MusicPlaybackService
import com.xiaopang.naiwamusic.server.CrossPlatformTrackIdStore
import com.xiaopang.naiwamusic.server.EmbeddedHttpServer
import com.xiaopang.naiwamusic.server.MusicUnblockEngine
import com.xiaopang.naiwamusic.server.NeteaseApiClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.io.File
import java.security.SecureRandom

class NaiwaApp : Application() {
    companion object {
        private const val TAG = "NaiwaApp"
        @Volatile
        lateinit var instance: NaiwaApp
            private set

        private fun generateSessionToken(): String {
            val bytes = ByteArray(32)
            SecureRandom().nextBytes(bytes)
            return bytes.joinToString("") { "%02x".format(it) }
        }
    }

    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    val localAuthToken: String = generateSessionToken()

    lateinit var prefs: AppPrefs
        private set
    lateinit var ncmClient: NeteaseApiClient
        private set
    lateinit var unblockEngine: MusicUnblockEngine
        private set

    @Volatile
    var httpServer: EmbeddedHttpServer? = null
        private set

    @Volatile
    var localServerPort: Int = 30488
        private set

    internal data class Route(val profile: String, val generation: Long)
    private var route: Route? = null
    private var networkHandle: Long? = null

    // Both the background player and the WebView receive network callbacks. Read the
    // current default once under the same lock and never expose the handle or proxy host.
    @Synchronized
    internal fun refreshPlaybackRoute(): Route? {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return null
        val network = cm.activeNetwork ?: return null
        val caps = cm.getNetworkCapabilities(network) ?: return null
        val profile = when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
            cm.defaultProxy != null -> "proxy"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            else -> "other"
        }
        val previous = route
        if (previous?.profile == profile && networkHandle == network.networkHandle) return previous
        networkHandle = network.networkHandle
        route = Route(profile, (previous?.generation ?: 0L) + 1L)
        if (previous != null) {
            unblockEngine.onPlaybackRouteChanged()
            ncmClient.evictIdleConnections()
            MusicPlaybackService.instance?.onPlaybackRouteChanged()
        }
        return route
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        CrashLogManager.install(this)
        prefs = AppPrefs(this)
        ncmClient = NeteaseApiClient(prefs)
        val trackIdStore = CrossPlatformTrackIdStore(File(filesDir, "cross_platform_track_ids.json"))
        unblockEngine = MusicUnblockEngine().apply {
            setSyncHostsProvider { prefs.getSavedSyncHosts() }
            setCrossPlatformTrackIdStore(trackIdStore)
        }

        startEmbeddedServer()

        // 后台预热匿名 MUSIC_A Cookie，加快首屏推荐/搜索速度
        appScope.launch {
            ncmClient.ensureAnonymousToken()
        }
    }

    private fun startEmbeddedServer() {
        for (port in 30488..30498) {
            try {
                val server = EmbeddedHttpServer(this, port, localAuthToken, ncmClient, unblockEngine)
                server.start(10_000, false)
                httpServer = server
                localServerPort = port
                Log.i(TAG, "Embedded Netease API server started at http://127.0.0.1:$port")
                return
            } catch (e: Exception) {
                Log.w(TAG, "Port $port busy, trying next: ${e.message}")
            }
        }
        Log.e(TAG, "Failed to start embedded HTTP server on any port in 30488..30498")
    }
}
