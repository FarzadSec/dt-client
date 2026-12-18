package team.datacraft.dtclient.data

import org.json.JSONArray
import org.json.JSONObject

// The panel's app API (Manifold, <subscription link>/app/v1), as the desktop app reads it.
data class Account(
    val username: String,
    val enabled: Boolean,
    val expiryTime: Long,
    val upload: Long,
    val download: Long,
    val total: Long,
    val deviceLimit: Int,
    val devices: Int,
)

// fragment (Manifold 0.27+): the TLS hello of this location's Xray configs goes out in pieces.
data class Location(val id: Int, val name: String, val countryCode: String, val city: String, val timezone: String, val fragment: Boolean = false)

data class Config(val protocol: String, val name: String, val link: String, val locationId: Int?, val outbound: JSONObject?)

data class Notice(val id: Int, val body: String, val level: String, val createdAt: Long)

data class Profile(
    val account: Account,
    val title: String,
    val supportUrl: String,
    val announce: String,
    val locations: List<Location>,
    val configs: List<Config>,
    val notices: List<Notice>,
    val raw: String,
    // Manifold 0.27+: the subscription link on the panel's other addresses, where Renew leads, and
    // whether the panel takes the results of connect attempts.
    val apiMirrors: List<String> = emptyList(),
    val renewUrl: String = "",
    val stats: Boolean = false,
) {
    companion object {
        fun parse(text: String): Profile {
            val o = JSONObject(text)
            val a = o.getJSONObject("account")
            val account = Account(
                username = a.optString("username"),
                enabled = a.optBoolean("enabled"),
                expiryTime = a.optLong("expiryTime"),
                upload = a.optLong("upload"),
                download = a.optLong("download"),
                total = a.optLong("total"),
                deviceLimit = a.optInt("deviceLimit"),
                devices = a.optInt("devices"),
            )
            val locations = (o.optJSONArray("locations") ?: JSONArray()).objects().map {
                Location(it.optInt("id"), it.optString("name"), it.optString("countryCode").uppercase(), it.optString("city"), it.optString("timezone"), it.optBoolean("fragment", false))
            }
            val configs = (o.optJSONArray("configs") ?: JSONArray()).objects().map {
                Config(
                    protocol = it.optString("protocol"),
                    name = it.optString("name"),
                    link = it.optString("link"),
                    locationId = if (it.has("locationId") && !it.isNull("locationId")) it.optInt("locationId") else null,
                    outbound = it.optJSONObject("outbound"),
                )
            }
            val levels = setOf("info", "warning", "critical")
            val notices = (o.optJSONArray("notices") ?: JSONArray()).objects()
                .map { Notice(it.optInt("id"), it.optString("body").trim(), it.optString("level"), it.optLong("createdAt")) }
                .filter { it.body.isNotEmpty() && it.level in levels }
                .sortedByDescending { it.id }
            val mirrors = (o.optJSONArray("apiMirrors") ?: JSONArray()).let { arr -> (0 until arr.length()).map { arr.optString(it).trim() }.filter { it.isNotEmpty() } }
            return Profile(
                account, o.optString("title"), o.optString("supportUrl"), o.optString("announce").trim(), locations, configs, notices, text,
                apiMirrors = mirrors, renewUrl = o.optString("renewUrl"), stats = o.optBoolean("stats", false),
            )
        }
    }
}

fun JSONArray.objects(): List<JSONObject> = (0 until length()).mapNotNull { optJSONObject(it) }

// A subscription signed in on this phone; token and profile are null once its session ended.
data class AccountEntry(val id: String, val subLink: String, val username: String, val token: String?, val profile: String?) {
    val signedIn: Boolean get() = token != null && profile != null
    val title: String get() = profile?.let { runCatching { JSONObject(it).optString("title") }.getOrNull() } ?: ""
    val host: String get() = runCatching { java.net.URI(subLink).host }.getOrNull() ?: ""

    fun toJson(): JSONObject = JSONObject().put("id", id).put("subLink", subLink).put("username", username)
        .put("token", token ?: JSONObject.NULL).put("profile", profile ?: JSONObject.NULL)

    companion object {
        fun idOf(subLink: String, username: String): String {
            val hash = java.security.MessageDigest.getInstance("SHA-256").digest("${subLink.trim()}\n${username.trim().lowercase()}".toByteArray())
            return hash.joinToString("") { "%02x".format(it) }.take(16)
        }

        fun fromJson(o: JSONObject): AccountEntry? {
            val link = o.optString("subLink")
            val name = o.optString("username")
            if (link.isEmpty() || name.isEmpty()) return null
            fun str(k: String) = if (o.isNull(k)) null else o.optString(k).takeIf { it.isNotEmpty() }
            return AccountEntry(o.optString("id").ifEmpty { idOf(link, name) }, link, name, str("token"), str("profile"))
        }
    }
}

enum class ConnState { Disconnected, Connecting, Connected, Disconnecting }

data class Status(
    val state: ConnState = ConnState.Disconnected,
    val locationId: Int? = null,
    val serverId: Int? = null,
    val configName: String = "",
    val protocol: String = "",
    val since: Long = 0,
    val error: String = "",
    // stalled: the protocol stopped passing traffic; switched: Auto moved to another protocol for that.
    val notice: String = "",
    // While connecting: preparing, starting, testing or securing, and the config tried out of how many.
    val stage: String = "",
    val attempt: Int = 0,
    val attempts: Int = 0,
)

// One config a connect tried, for the network memory and the panel's connection stats.
data class AttemptResult(val at: Long, val protocol: String, val link: String, val locationId: Int?, val ok: Boolean, val ms: Long, val error: String = "")

// A second of the connection: bytes per second each way, and the test page's round trip through it
// (null: timed out; -1: none measured that second).
data class LiveSample(val at: Long, val rx: Long, val tx: Long, val ms: Int? = -1)

data class Settings(
    val language: String = "fa",
    val theme: String = "dark",
    val protocol: String = "auto",
    val iranDirect: Boolean = true,
    val adBlock: Boolean = false,
    val dns: String = "",
    val splitApps: Set<String> = emptySet(),
    val locationId: Int? = null,
    val dismissedNotices: Set<String> = emptySet(),
    val seenNoticeId: Int = 0,
    val seenAnnounce: String = "",
    val recents: List<Int> = emptyList(),
    // Apps (package names) and sites that must not be used while the VPN is off.
    val lockEnabled: Boolean = false,
    val lockApps: Set<String> = emptySet(),
    val lockSites: List<String> = emptyList(),
    // Connect results go to the panel without the account (null: not asked yet).
    val shareStats: Boolean? = null,
) {
    fun toJson(): String = JSONObject()
        .put("language", language).put("theme", theme).put("protocol", protocol)
        .put("iranDirect", iranDirect).put("adBlock", adBlock).put("dns", dns)
        .put("splitApps", JSONArray(splitApps.toList()))
        .put("locationId", locationId ?: JSONObject.NULL)
        .put("dismissedNotices", JSONArray(dismissedNotices.toList()))
        .put("seenNoticeId", seenNoticeId).put("seenAnnounce", seenAnnounce)
        .put("recents", JSONArray(recents))
        .put("lockEnabled", lockEnabled)
        .put("lockApps", JSONArray(lockApps.toList()))
        .put("lockSites", JSONArray(lockSites))
        .put("shareStats", shareStats ?: JSONObject.NULL)
        .toString()

    companion object {
        fun parse(text: String?): Settings {
            if (text.isNullOrEmpty()) return Settings()
            return runCatching {
                val o = JSONObject(text)
                fun strings(key: String): Set<String> = o.optJSONArray(key)?.let { arr -> (0 until arr.length()).map { arr.optString(it) }.toSet() } ?: emptySet()
                Settings(
                    language = o.optString("language", "fa"),
                    theme = o.optString("theme", "dark"),
                    protocol = o.optString("protocol", "auto"),
                    iranDirect = o.optBoolean("iranDirect", true),
                    adBlock = o.optBoolean("adBlock", false),
                    dns = o.optString("dns"),
                    splitApps = strings("splitApps"),
                    locationId = if (o.isNull("locationId")) null else o.optInt("locationId"),
                    dismissedNotices = strings("dismissedNotices"),
                    seenNoticeId = o.optInt("seenNoticeId"),
                    seenAnnounce = o.optString("seenAnnounce"),
                    recents = o.optJSONArray("recents")?.let { arr -> (0 until arr.length()).map { arr.optInt(it) } } ?: emptyList(),
                    lockEnabled = o.optBoolean("lockEnabled", false),
                    lockApps = strings("lockApps"),
                    lockSites = o.optJSONArray("lockSites")?.let { arr -> (0 until arr.length()).map { arr.optString(it) }.filter { it.isNotEmpty() } } ?: emptyList(),
                    shareStats = if (!o.has("shareStats") || o.isNull("shareStats")) null else o.optBoolean("shareStats"),
                )
            }.getOrDefault(Settings())
        }
    }
}
