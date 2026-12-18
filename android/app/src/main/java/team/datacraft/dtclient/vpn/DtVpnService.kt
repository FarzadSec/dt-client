package team.datacraft.dtclient.vpn

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.system.OsConstants
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import java.io.File
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.URL
import team.datacraft.dtclient.data.AppLog
import team.datacraft.dtclient.data.AttemptResult
import team.datacraft.dtclient.data.Errors
import team.datacraft.dtclient.data.NetInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import team.datacraft.dtclient.R
import team.datacraft.dtclient.core.Core
import team.datacraft.dtclient.data.Config
import team.datacraft.dtclient.data.ConnState
import team.datacraft.dtclient.data.Repo
import team.datacraft.dtclient.data.Settings
import team.datacraft.dtclient.data.Status
import team.datacraft.dtclient.ui.MainActivity

// Xray runs the panel's outbound behind a local SOCKS port; hev-socks5-tunnel carries the VPN
// interface's packets to it. OpenVPN runs as its own process and is handed the VPN interface (OpenVpn.kt).
// The app itself is left out of the VPN, so the engines' own connections leave directly.
class DtVpnService : VpnService() {
    companion object {
        const val ACTION_CONNECT = "team.datacraft.dtclient.CONNECT"
        const val ACTION_DISCONNECT = "team.datacraft.dtclient.DISCONNECT"
        private const val EXTRA_LOCATION = "location"
        private const val FASTEST = -1
        private const val MTU = 8500
        private const val NOTICE_CHANNEL = "notices"
        private const val OPENVPN_TIMEOUT_MS = 35_000L
        private const val TAG = "DtVpn"
        private val RETRY_DELAYS = listOf(2, 5, 10, 20, 40)

        fun connect(context: Context, locationId: Int?) {
            context.startService(Intent(context, DtVpnService::class.java).setAction(ACTION_CONNECT).putExtra(EXTRA_LOCATION, locationId ?: FASTEST))
        }

        fun disconnect(context: Context) {
            context.startService(Intent(context, DtVpnService::class.java).setAction(ACTION_DISCONNECT))
        }

        const val ACTION_LOCK = "team.datacraft.dtclient.LOCK"
        @Volatile var instance: DtVpnService? = null
        @Volatile private var skipUntil = 0L

        // The lock follows the settings: on while the VPN is off and something is locked (VPN permission given).
        fun lock(context: Context) {
            if (VpnService.prepare(context) != null) return
            runCatching { context.startService(Intent(context, DtVpnService::class.java).setAction(ACTION_LOCK)) }
        }

        // Lifts the lock for some minutes; it comes back by itself if the VPN is still off then.
        fun skipLock(context: Context, minutes: Int) {
            skipUntil = System.currentTimeMillis() + minutes * 60_000L
            VpnState.lockHit.value = null
            instance?.let { svc -> svc.scope.launch { svc.applyLock() } }
            android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ lock(context) }, minutes * 60_000L + 1000)
        }
    }

    internal val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val guard by lazy { Guard(this) }
    private var monitor: Job? = null
    // What the connection up now was asked with, for Auto's switch when it stops passing traffic.
    @Volatile private var askedLocation: Int? = null
    private var tun: ParcelFileDescriptor? = null
    @Volatile private var openvpn: OpenVpn? = null
    // The connection that is up, until stopEngines takes it down, and the tunnel address OpenVPN was given.
    @Volatile private var connectedTo: Status? = null
    @Volatile private var openvpnAddress: String? = null
    private var work: Job? = null
    private var refresher: Job? = null
    @Volatile private var xraySocksPort: Int? = null
    // Why the last engine start failed (auth_failed, no_answer, engine_failed…), for the stats and the error.
    @Volatile private var failure = ""
    // The connect the user asked for, until they disconnect: a drop is tried again, up to 5 times.
    @Volatile private var wanted: Int? = null
    @Volatile private var wantsConnection = false
    @Volatile private var retries = 0
    private var retry: Job? = null
    @Volatile private var networkAtConnect = NetInfo("", "other", "")
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    // The lock on when the VPN is off and something is locked; otherwise off (and the service stops
    // when it has nothing else to do).
    internal fun applyLock() {
        val off = VpnState.status.value.state == ConnState.Disconnected && tun == null && openvpn == null
        val want = off && Guard.wanted(Repo.settings.value) && System.currentTimeMillis() >= skipUntil
        if (want) {
            if (!guard.start(Repo.settings.value)) AppLog.w(TAG, "the lock could not start")
        } else {
            guard.stop()
            if (off) stopSelf()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_LOCK) {
            if (work?.isActive != true) scope.launch { applyLock() }
            // Not restarted by the system on its own: a restart without the intent would connect.
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_DISCONNECT) {
            AppLog.i(TAG, "disconnecting")
            wantsConnection = false
            retry?.cancel()
            unwatchNetwork()
            work?.cancel()
            work = scope.launch {
                set(Status(ConnState.Disconnecting, VpnState.status.value.locationId))
                stopEngines()
                set(Status(ConnState.Disconnected, VpnState.status.value.locationId))
                runCatching { Repo.flushStats() }
                applyLock()
            }
            return START_NOT_STICKY
        }
        // ACTION_CONNECT from the app, or the system starting an always-on VPN.
        val requested = intent?.takeIf { it.hasExtra(EXTRA_LOCATION) }?.getIntExtra(EXTRA_LOCATION, FASTEST)
        val locationId = when (requested) {
            null -> Repo.settings.value.locationId
            FASTEST -> null
            else -> requested
        }
        work?.cancel()
        retry?.cancel()
        retries = 0
        wanted = locationId
        wantsConnection = true
        watchNetwork()
        work = scope.launch { connect(locationId) }
        return START_STICKY
    }

    override fun onRevoke() {
        AppLog.w(TAG, "Android took the VPN away (another VPN started, or the permission was revoked)")
        wantsConnection = false
        retry?.cancel()
        unwatchNetwork()
        guard.stop()
        scope.launch {
            stopEngines()
            set(Status(ConnState.Disconnected, error = "connection_lost"))
            stopSelf()
        }
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        unwatchNetwork()
        guard.stop()
        monitor?.cancel()
        refresher?.cancel()
        openvpn?.let { runCatching { it.stop() } }
        openvpn = null
        runCatching { if (TProxyService.TProxyIsRunning()) TProxyService.TProxyStopService() }
        runCatching { tun?.close() }
        runCatching { Core.stop() }
        if (VpnState.status.value.state != ConnState.Disconnected) set(Status(ConnState.Disconnected))
        scope.cancel()
        super.onDestroy()
    }

    private fun set(status: Status) {
        VpnState.status.value = status
    }

    // Called off the main thread: once the tunnel is down, the panel hears that this device left the
    // connection it was on, so its seat is free at once and not only after WireGuard's quiet.
    private fun stopEngines() {
        val left = connectedTo
        val address = openvpnAddress
        connectedTo = null
        openvpnAddress = null
        monitor?.cancel()
        monitor = null
        VpnState.live.value = emptyList()
        refresher?.cancel()
        openvpn?.let { runCatching { it.stop() } }
        openvpn = null
        runCatching { if (TProxyService.TProxyIsRunning()) TProxyService.TProxyStopService() }
        runCatching { tun?.close() }
        tun = null
        runCatching { Core.stop() }
        left?.takeIf { it.protocol.isNotEmpty() }?.let { conn ->
            Repo.tellPanelLeft(conn.protocol, conn.serverId, if (conn.protocol == "openvpn") address else null)
        }
    }

    // geoip.dat and geosite.dat ship in the APK and are copied once per version.
    private fun assetDir(): String {
        val dir = File(filesDir, "xray").apply { mkdirs() }
        val marker = File(dir, "version")
        val version = packageManager.getPackageInfo(packageName, 0).lastUpdateTime.toString()
        if (marker.takeIf { it.exists() }?.readText() != version) {
            for (name in listOf("geoip.dat", "geosite.dat")) {
                assets.open(name).use { input -> File(dir, name).outputStream().use { input.copyTo(it) } }
            }
            marker.writeText(version)
        }
        return dir.absolutePath
    }

    private fun freePort(): Int = ServerSocket(0).use { it.localPort }

    // The config works only if an empty page comes back through it.
    private fun probe(port: Int): Boolean = runCatching {
        val conn = URL("https://www.gstatic.com/generate_204").openConnection(Proxy(Proxy.Type.SOCKS, InetSocketAddress("127.0.0.1", port))) as HttpURLConnection
        conn.connectTimeout = 10_000
        conn.readTimeout = 10_000
        try {
            val code = conn.responseCode
            if (code != 204) AppLog.w(TAG, "the test page answered $code")
            code == 204
        } finally {
            conn.disconnect()
        }
    }.onFailure { AppLog.w(TAG, "test page: $it") }.getOrDefault(false)

    private suspend fun connect(locationId: Int?, avoid: String = "") {
        stopEngines()
        // The lock gives way: the VPN takes its place.
        guard.stop()
        val profile = Repo.profile.value
        val settings = Repo.settings.value
        if (profile == null) {
            set(Status(ConnState.Disconnected, locationId, error = "no_config"))
            return
        }
        Errors.planBlock(profile.account)?.let { blocked ->
            AppLog.i(TAG, "not connecting: $blocked")
            wantsConnection = false
            set(Status(ConnState.Disconnected, locationId, error = blocked))
            applyLock()
            return
        }
        val network = Net.current(this)
        networkAtConnect = network
        val preferred = Repo.knownGood(network.key, locationId, profile.configs.map { it.link })
        val list = Candidates.forLocation(profile, locationId, settings.protocol, Repo.pings.value, avoid, preferred)
        AppLog.i(TAG, "connect to ${locationId?.let { "location $it" } ?: "the fastest location"}, protocol ${settings.protocol}: ${list.size} config(s) to try${if (preferred != null && list.firstOrNull()?.link == preferred) " (the one that worked on this network first)" else ""}")
        if (list.isEmpty()) {
            set(Status(ConnState.Disconnected, locationId, error = "no_config"))
            return
        }
        set(Status(ConnState.Connecting, locationId, stage = "preparing", attempts = list.size))
        val dns = XrayConfig.dnsServers(settings.dns)
        Core.setAssetDir(assetDir())
        val failures = mutableListOf<String>()
        for ((i, config) in list.withIndex()) {
            if (!scope.isActive) return
            val trying = Status(ConnState.Connecting, locationId, config.locationId, config.name, config.protocol, stage = "starting", attempt = i + 1, attempts = list.size)
            set(trying)
            AppLog.i(TAG, "(${i + 1}/${list.size}) trying ${config.protocol} \"${config.name}\" of location ${config.locationId ?: "-"}")
            val started = System.currentTimeMillis()
            failure = ""
            val fragment = profile.locations.any { it.id == config.locationId && it.fragment }
            val attempt = try {
                if (config.protocol == "openvpn") startOpenVpn(config, settings) else startXray(config, settings, dns, fragment) { set(trying.copy(stage = "testing")) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                AppLog.e(TAG, "failed", e)
                failure = "engine_failed"
                Attempt.Failed
            }
            val ms = System.currentTimeMillis() - started
            AppLog.i(TAG, "${if (attempt == Attempt.Started) "connected" else "did not connect"} ($ms ms${if (failure.isNotEmpty()) ", $failure" else ""})")
            if (attempt != Attempt.Denied) {
                val result = AttemptResult(started, config.protocol, config.link, config.locationId, attempt == Attempt.Started, ms, if (attempt == Attempt.Started) "" else failure.ifEmpty { "start_failed" })
                if (result.ok) Repo.saveKnownGood(network.key, locationId, config.link)
                Repo.record(result, network)
            }
            when (attempt) {
                Attempt.Failed -> {
                    failures += failure.ifEmpty { "start_failed" }
                    continue
                }
                Attempt.Denied -> {
                    set(Status(ConnState.Disconnected, locationId, error = "vpn_denied"))
                    return
                }
                Attempt.Started -> {
                    set(trying.copy(stage = "securing"))
                    Repo.updateSettings { it.copy(locationId = locationId) }
                    val notice = if (avoid.isNotEmpty() && config.protocol != avoid) "switched" else ""
                    val up = Status(ConnState.Connected, locationId, config.locationId, config.name, config.protocol, System.currentTimeMillis(), notice = notice)
                    connectedTo = up
                    askedLocation = locationId
                    retries = 0
                    set(up)
                    startRefresher()
                    startMonitor(config)
                    return
                }
            }
        }
        AppLog.i(TAG, "no config connected")
        val notice = if ("no_answer" in failures) "no_traffic" else ""
        set(Status(ConnState.Disconnected, locationId, error = Errors.connectError(settings.protocol, failures), notice = notice))
        if (retries > 0) scheduleRetry(locationId) else applyLock()
    }

    // A dropped connection comes back by itself up to 5 times, 2 to 40 seconds apart; a new network
    // tries at once (watchNetwork).
    private fun scheduleRetry(locationId: Int?) {
        if (!wantsConnection || retries >= RETRY_DELAYS.size) {
            applyLock()
            return
        }
        val delaySeconds = RETRY_DELAYS[retries++]
        AppLog.i(TAG, "trying again in $delaySeconds s (try $retries of ${RETRY_DELAYS.size})")
        retry?.cancel()
        retry = scope.launch {
            delay(delaySeconds * 1000L)
            if (wantsConnection && VpnState.status.value.state == ConnState.Disconnected) {
                work?.cancel()
                work = scope.launch { connect(locationId) }
            }
        }
    }

    // On a new network a retry waiting goes at once, and a connection still up is checked a moment later
    // (routes settle): if nothing passes through it, it is made again, the new network's own config first.
    private fun watchNetwork() {
        if (Build.VERSION.SDK_INT < 24 || networkCallback != null) return
        val manager = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            private var current: Network? = null

            override fun onAvailable(network: Network) {
                val previous = current
                current = network
                if (previous == null || previous == network || !wantsConnection) return
                scope.launch { onNetworkChanged() }
            }
        }
        if (runCatching { manager.registerDefaultNetworkCallback(callback) }.isSuccess) networkCallback = callback
    }

    private fun unwatchNetwork() {
        val callback = networkCallback ?: return
        networkCallback = null
        runCatching { (getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager)?.unregisterNetworkCallback(callback) }
    }

    private suspend fun onNetworkChanged() {
        val status = VpnState.status.value
        AppLog.i(TAG, "the network changed (${Net.current(this).kind})")
        if (retry?.isActive == true || (status.state == ConnState.Disconnected && status.error == "connection_lost")) {
            retry?.cancel()
            retries = 0
            work?.cancel()
            work = scope.launch { connect(wanted) }
            return
        }
        if (status.state != ConnState.Connected || openvpn != null) return
        delay(3000)
        val socks = xraySocksPort ?: return
        if (VpnState.status.value.state != ConnState.Connected) return
        val probe = HttpProbe(socks)
        if ((0 until 3).any { probe.once(6000) != null }) {
            AppLog.i(TAG, "traffic still passes after the network changed")
            return
        }
        AppLog.w(TAG, "nothing passes after the network changed; connecting again")
        work?.cancel()
        work = scope.launch { connect(askedLocation) }
    }

    // While connected: a sample a second of the traffic each way (the app's own bytes: the engines run in
    // it) and every 3 s the round trip of the test page through Xray, or of OpenVPN's server. Traffic that
    // stops passing makes Auto move to another protocol, and a chosen one shows a warning.
    private fun startMonitor(config: Config) {
        monitor?.cancel()
        val socks = xraySocksPort
        val ovpn = if (config.protocol == "openvpn") OpenVpnProfile.decode(config.link)?.let { OpenVpnProbe.target(it) } else null
        monitor = scope.launch {
            val probe = HttpProbe(socks)
            var last = Traffic.totals()
            var tick = 0
            var failures = 0
            var rxAtFailure = 0L
            var stalled = false
            var quietSince = System.currentTimeMillis()
            var lastIn = -1L
            VpnState.live.value = emptyList()
            while (isActive) {
                delay(1000)
                val now = Traffic.totals()
                val rx = if (now != null && last != null) (now.first - last.first).coerceAtLeast(0) else 0L
                val tx = if (now != null && last != null) (now.second - last.second).coerceAtLeast(0) else 0L
                last = now
                var ms: Int? = -1
                if (tick++ % 3 == 0) {
                    ms = if (config.protocol == "openvpn") ovpn?.let { t -> OpenVpnProbe.handshakeMs(t, 3000, protect = { protect(it) }, protectTcp = { protect(it) }) } else probe.once(5000)
                    if (ms != null) {
                        failures = 0
                        if (stalled && config.protocol != "openvpn") {
                            stalled = false
                            VpnState.status.value.takeIf { it.notice == "stalled" }?.let { set(it.copy(notice = "")) }
                        }
                    } else {
                        if (failures == 0) rxAtFailure = now?.first ?: 0L
                        failures++
                    }
                }
                // OpenVPN: the server's keepalive alone brings bytes in every 10 s; none for 40 s is a stall.
                val bytesIn = openvpn?.bytesIn ?: -1L
                if (bytesIn >= 0 && bytesIn != lastIn) {
                    lastIn = bytesIn
                    quietSince = System.currentTimeMillis()
                    if (stalled && config.protocol == "openvpn") {
                        stalled = false
                        VpnState.status.value.takeIf { it.notice == "stalled" }?.let { set(it.copy(notice = "")) }
                    }
                }
                VpnState.live.value = (VpnState.live.value + team.datacraft.dtclient.data.LiveSample(System.currentTimeMillis(), rx, tx, ms)).takeLast(120)
                val cameIn = (now?.first ?: 0L) - rxAtFailure
                val stall = if (config.protocol == "openvpn") lastIn >= 0 && System.currentTimeMillis() - quietSince > 40_000 else failures >= 3 && cameIn < 16 * 1024
                if (stall && !stalled) {
                    stalled = true
                    val current = VpnState.status.value
                    if (Repo.settings.value.protocol == "auto" && current.state == ConnState.Connected) {
                        AppLog.w(TAG, "${config.protocol} stopped passing traffic; Auto tries another protocol")
                        val location = askedLocation
                        work = scope.launch { connect(location, config.protocol) }
                        return@launch
                    }
                    AppLog.w(TAG, "${config.protocol} stopped passing traffic")
                    if (current.state == ConnState.Connected) set(current.copy(notice = "stalled"))
                }
            }
        }
    }

    private enum class Attempt { Started, Failed, Denied }

    private val logDir: File get() = File(filesDir, "logs").apply { mkdirs() }
    private val xrayLog: File get() = File(logDir, "xray.log")

    // Xray's own log file goes into the app's log after each step; Xray keeps appending to it.
    private fun drainXrayLog() {
        runCatching {
            val f = xrayLog
            if (!f.exists()) return
            val text = f.readText()
            if (text.isNotBlank()) AppLog.write("xray", text)
            RandomAccessFile(f, "rw").use { it.setLength(0) }
        }
    }

    // The system's resolver, before the tunnel is up (and the app is outside it anyway): IPv4 when
    // there is one, IPv6 otherwise. Xray then never asks its own tunnel where its server is.
    private fun resolve(names: List<String>): Map<String, List<String>> {
        val out = ConcurrentHashMap<String, List<String>>()
        val workers = names.map { name ->
            thread(isDaemon = true, name = "resolve") {
                val all = runCatching { InetAddress.getAllByName(name).toList() }.getOrNull() ?: return@thread
                val v4 = all.filterIsInstance<Inet4Address>().mapNotNull { it.hostAddress }
                val v6 = all.filterIsInstance<Inet6Address>().mapNotNull { it.hostAddress?.substringBefore('%') }
                val ips = (v4.ifEmpty { v6 }).distinct()
                if (ips.isNotEmpty()) out[name] = ips
            }
        }
        val deadline = System.currentTimeMillis() + 6_000
        for (w in workers) w.join(maxOf(1L, deadline - System.currentTimeMillis()))
        return HashMap(out)
    }

    private fun startXray(config: Config, settings: Settings, dns: List<String>, fragment: Boolean, testing: () -> Unit): Attempt {
        val outbound = XrayConfig.proxyOutboundFor(config.protocol, config.link, config.outbound)
        if (outbound == null) {
            AppLog.w(TAG, "${config.name}: no outbound to run")
            failure = "unsupported"
            return Attempt.Failed
        }
        if (fragment) AppLog.i(TAG, "the TLS hello goes out in pieces (TLS fragment, set on the panel)")
        val names = XrayConfig.serverNames(outbound)
        val hosts = resolve(names)
        for (name in names) AppLog.i(TAG, hosts[name]?.let { "$name is ${it.joinToString(", ")}" } ?: "$name did not resolve; Xray will try it itself")
        val port = freePort()
        xraySocksPort = port
        runCatching { xrayLog.delete() }
        fun run(level: String): Boolean {
            val json = XrayConfig.build(outbound, port, settings.iranDirect, settings.adBlock, dns, hosts, level, xrayLog.absolutePath, fragment)
            return runCatching { Core.start(json) }.onFailure { AppLog.w(TAG, "Xray refused the config: ${it.message}") }.isSuccess
        }
        // Tested with Xray's detailed log, which then shows only the test page's connection.
        if (!run("info")) {
            drainXrayLog()
            failure = "engine_failed"
            return Attempt.Failed
        }
        testing()
        val started = System.currentTimeMillis()
        val answered = probe(port)
        drainXrayLog()
        if (!answered) {
            AppLog.w(TAG, "no answer through this config (test page https://www.gstatic.com/generate_204, ${System.currentTimeMillis() - started} ms)")
            failure = "no_answer"
            runCatching { Core.stop() }
            drainXrayLog()
            return Attempt.Failed
        }
        AppLog.i(TAG, "the test page answered through it in ${System.currentTimeMillis() - started} ms")
        // Run again with the short log before the user's traffic goes through it.
        if (!run("warning")) return Attempt.Failed
        drainXrayLog()
        val fd = establish(dns, settings.splitApps, XrayConfig.carriesIpv6(outbound))
        if (fd == null) {
            AppLog.w(TAG, "Android did not give the VPN interface (permission revoked or another VPN is always-on)")
            runCatching { Core.stop() }
            return Attempt.Denied
        }
        tun = fd
        val hevConfig = File(filesDir, "tunnel.yml")
        hevConfig.writeText(
            """
            tunnel:
              mtu: $MTU
              ipv4: 172.19.0.1
              ipv6: 'fdfe:dcba:9876::1'
            socks5:
              port: $port
              address: 127.0.0.1
              udp: 'udp'
            misc:
              task-stack-size: 81920
              log-file: '${File(logDir, "tunnel.log").absolutePath}'
              log-level: warn
            """.trimIndent(),
        )
        runCatching { File(logDir, "tunnel.log").delete() }
        if (!TProxyService.TProxyStartService(hevConfig.absolutePath, fd.fd)) {
            AppLog.w(TAG, "the packet tunnel (hev-socks5-tunnel) did not start")
            failure = "tunnel_failed"
            stopEngines()
            return Attempt.Failed
        }
        return Attempt.Started
    }

    // OpenVPN brings the tunnel up itself and asks for the VPN interface on the way (openTun).
    private suspend fun startOpenVpn(config: Config, settings: Settings): Attempt {
        xraySocksPort = null
        val profile = OpenVpnProfile.decode(config.link)
        if (profile == null) {
            AppLog.w(TAG, "${config.name}: not an OpenVPN profile")
            return Attempt.Failed
        }
        OpenVpnProfile.unsafeDirective(profile)?.let {
            AppLog.w(TAG, "${config.name}: the profile has '$it', which the app does not run")
            return Attempt.Failed
        }
        val session = OpenVpn(this, object : OpenVpn.Host {
            override fun protect(fd: Int): Boolean = this@DtVpnService.protect(fd)
            override fun openTun(spec: OpenVpn.TunSpec): ParcelFileDescriptor? = establishOpenVpn(spec, settings)
        })
        // Once up, OpenVPN reconnects by itself; the status follows, and only its exit ends the connection.
        session.onReconnecting = { VpnState.status.value.takeIf { it.state == ConnState.Connected }?.let { set(it.copy(state = ConnState.Connecting)) } }
        session.onReconnected = { VpnState.status.value.takeIf { it.state == ConnState.Connecting }?.let { set(it.copy(state = ConnState.Connected)) } }
        session.onLost = {
            scope.launch {
                if (openvpn === session) {
                    AppLog.w(TAG, "the OpenVPN connection ended")
                    val locationId = VpnState.status.value.locationId
                    stopEngines()
                    set(Status(ConnState.Disconnected, locationId, error = "connection_lost"))
                    scheduleRetry(wanted)
                }
            }
        }
        openvpn = session
        val outcome = session.start(profile, OPENVPN_TIMEOUT_MS)
        AppLog.i(TAG, "${config.name}: OpenVPN $outcome")
        return when (outcome) {
            OpenVpn.Outcome.Connected -> Attempt.Started
            OpenVpn.Outcome.VpnDenied -> {
                openvpn = null
                Attempt.Denied
            }
            OpenVpn.Outcome.AuthFailed -> {
                openvpn = null
                failure = "auth_failed"
                Attempt.Failed
            }
            else -> {
                openvpn = null
                failure = "timeout"
                Attempt.Failed
            }
        }
    }

    private fun establishOpenVpn(spec: OpenVpn.TunSpec, settings: Settings): ParcelFileDescriptor? {
        openvpnAddress = spec.address?.address
        val builder = Builder().setSession("DT Connect").setMtu(spec.mtu)
        spec.address?.let { builder.addAddress(it.address, it.prefix) }
        spec.address6?.let { builder.addAddress(it.address, it.prefix) }
        for (route in spec.routes + spec.routes6) runCatching { builder.addRoute(route.address, route.prefix) }
        // With every route in the tunnel and no IPv6 in it, Android blocks IPv6 rather than let it leave
        // around the tunnel; an IPv6 DNS server would let it through, so it is left out then.
        val everything = spec.routes.any { it.prefix <= 1 }
        val dns = if (settings.dns.isNotBlank()) XrayConfig.dnsServers(settings.dns) else spec.dns.ifEmpty { XrayConfig.defaultDns }
        for (server in dns) {
            if (everything && spec.address6 == null && server.contains(':')) continue
            runCatching { builder.addDnsServer(server) }
        }
        spec.domain?.let { runCatching { builder.addSearchDomain(it) } }
        if (!everything && spec.address6 == null) runCatching { builder.allowFamily(OsConstants.AF_INET6) }
        runCatching { builder.addDisallowedApplication(packageName) }
        for (app in settings.splitApps) runCatching { builder.addDisallowedApplication(app) }
        if (Build.VERSION.SDK_INT >= 29) builder.setMetered(false)
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        builder.setConfigureIntent(open)
        return runCatching { builder.establish() }.getOrNull()
    }

    private fun establish(dns: List<String>, splitApps: Set<String>, ipv6: Boolean): ParcelFileDescriptor? {
        val builder = Builder()
            .setSession("DT Connect")
            .setMtu(MTU)
            .addAddress("172.19.0.1", 30)
            .addRoute("0.0.0.0", 0)
        // With no IPv6 address, route or DNS server Android blocks IPv6, so apps fall back to IPv4 at once:
        // the tunnel accepted IPv6 connections it could not carry, and sites that tried IPv6 first hung.
        if (ipv6) runCatching { builder.addAddress("fdfe:dcba:9876::1", 126).addRoute("::", 0) }
        for (server in dns.filter { ipv6 || !it.contains(':') }.ifEmpty { XrayConfig.defaultDns }) runCatching { builder.addDnsServer(server) }
        runCatching { builder.addDisallowedApplication(packageName) }
        for (app in splitApps) runCatching { builder.addDisallowedApplication(app) }
        if (Build.VERSION.SDK_INT >= 29) builder.setMetered(false)
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        builder.setConfigureIntent(open)
        return runCatching { builder.establish() }.getOrNull()
    }

    // While connected the profile is fetched every 10 minutes by the clock (a phone that slept catches up
    // when it wakes); a new warning or critical notice is a notification too.
    private fun startRefresher() {
        refresher?.cancel()
        refresher = scope.launch {
            var lastTry = 0L
            while (isActive) {
                delay(30_000)
                val now = System.currentTimeMillis()
                if (now - Repo.fetchedAt.value < Repo.REFRESH_MS || now - lastTry < 2 * 60_000) continue
                lastTry = now
                Repo.flushStats()
                val known = Repo.profile.value?.notices?.maxOfOrNull { it.id } ?: 0
                if (Repo.refresh() == null) {
                    Repo.profile.value?.notices?.filter { it.id > known && it.level != "info" }?.forEach { notify(it.id, it.level, it.body) }
                }
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun notify(id: Int, level: String, body: String) {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(NOTICE_CHANNEL) == null) {
            manager.createNotificationChannel(NotificationChannel(NOTICE_CHANNEL, if (Repo.settings.value.language == "fa") "اعلان‌ها" else "Notices", NotificationManager.IMPORTANCE_HIGH))
        }
        val fa = Repo.settings.value.language == "fa"
        val title = if (level == "critical") (if (fa) "اطلاعیه مهم" else "Important notice") else (if (fa) "اطلاعیه" else "Notice")
        val open = PendingIntent.getActivity(this, id, Intent(this, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(this, NOTICE_CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_dt)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        runCatching { NotificationManagerCompat.from(this).notify(1000 + id, notification) }
    }
}
