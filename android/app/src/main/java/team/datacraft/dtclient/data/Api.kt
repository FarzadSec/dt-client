package team.datacraft.dtclient.data

import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.GZIPOutputStream
import org.json.JSONArray
import org.json.JSONObject

// code is the panel's error code (bad_login, device_limit, ...) or network / bad_response.
class ApiException(val code: String, val status: Int = 0) : Exception(code)

data class DeviceInfo(val deviceId: String, val deviceName: String, val os: String, val osVersion: String, val appVersion: String)

object Api {
    @Volatile var clockSkewMs: Long? = null

    // The subscription's app API on its own address, then on the panel's backup addresses (the
    // profile's apiMirrors), six at most.
    fun bases(subLink: String, mirrors: List<String>): List<String> {
        val out = mutableListOf(base(subLink))
        for (mirror in mirrors) runCatching { base(mirror) }.getOrNull()?.let { if (it !in out) out += it }
        return out.take(6)
    }

    // A block page, a dead address or a server error: the same request may get through elsewhere. The
    // panel's own answers (bad_session, device_limit…) are the same on every address.
    private fun triesElsewhere(e: ApiException) = e.code == "network" || e.code == "bad_response" || e.code == "not_found" || e.status >= 500

    // The address that last answered for each subscription, tried first the next time.
    private val lastAnswered = ConcurrentHashMap<String, String>()

    fun <T> use(bases: List<String>, request: (String) -> T): T {
        val first = bases.first()
        val last = lastAnswered[first]
        val order = if (last != null && last in bases) listOf(last) + bases.filter { it != last } else bases
        var failure = ApiException("network")
        for (b in order) {
            try {
                val answer = request(b)
                lastAnswered[first] = b
                return answer
            } catch (e: ApiException) {
                failure = e
                if (!triesElsewhere(e)) throw e
                AppLog.w("DtApi", "${runCatching { URI(b).host }.getOrNull()}: ${e.code}; trying the next address")
            }
        }
        throw failure
    }

    // POST /stats (Manifold 0.27+): a batch of connect results. A panel without them answers 404/405 or
    // stats_off, which is stats_unsupported here.
    fun stats(base: String, token: String, deviceId: String, userAgent: String, events: JSONArray): Int {
        try {
            return call("$base/stats", "POST", userAgent, mapOf("Authorization" to "Bearer $token", "X-HWID" to deviceId), JSONObject().put("events", events).toString(), timeoutMs = 20_000).optInt("stored")
        } catch (e: ApiException) {
            if (e.status == 404 || e.status == 405 || e.status == 501 || e.code == "stats_off") throw ApiException("stats_unsupported", e.status)
            throw e
        }
    }

    // The app API answers under the subscription link itself, on any of its paths.
    fun base(subLink: String): String {
        val uri = runCatching { URI(subLink.trim()) }.getOrNull() ?: throw ApiException("bad_link")
        val scheme = uri.scheme?.lowercase()
        if (scheme != "https" && scheme != "http") throw ApiException("bad_link")
        val path = (uri.rawPath ?: "").trimEnd('/')
        if (path.split('/').none { it.isNotEmpty() } || uri.rawAuthority.isNullOrEmpty()) throw ApiException("bad_link")
        return "$scheme://${uri.rawAuthority}$path/app/v1"
    }

    private fun call(url: String, method: String, userAgent: String, headers: Map<String, String> = emptyMap(), body: String? = null, timeoutMs: Int = 15_000): JSONObject {
        val conn = try {
            (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                useCaches = false
                setRequestProperty("User-Agent", userAgent)
                setRequestProperty("Accept", "application/json")
                headers.forEach { (k, v) -> setRequestProperty(k, v) }
                if (body != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    outputStream.use { it.write(body.toByteArray()) }
                }
            }
        } catch (e: Exception) {
            AppLog.w("DtApi", "$method ${url.substringAfterLast('/')}: $e")
            throw ApiException("network")
        }
        try {
            val status = try {
                conn.responseCode
            } catch (e: Exception) {
                AppLog.w("DtApi", "$method ${url.substringAfterLast('/')}: $e")
                throw ApiException("network")
            }
            // The panel's clock against the phone's: a big gap breaks VMess and TLS (the network check).
            if (conn.date > 0) clockSkewMs = System.currentTimeMillis() - conn.date
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
            val json = runCatching { JSONObject(text) }.getOrNull()
            if (status !in 200..299) {
                val code = json?.optString("error")?.takeIf { it.isNotEmpty() } ?: if (status == 404) "not_found" else "bad_response"
                throw ApiException(code, status)
            }
            return json ?: throw ApiException("bad_response", status)
        } finally {
            conn.disconnect()
        }
    }

    fun login(base: String, username: String, device: DeviceInfo, userAgent: String): String {
        val body = JSONObject()
            .put("username", username)
            .put("deviceId", device.deviceId)
            .put("deviceName", device.deviceName)
            .put("os", device.os)
            .put("osVersion", device.osVersion)
            .put("appVersion", device.appVersion)
        val token = call("$base/login", "POST", userAgent, body = body.toString()).optString("token")
        if (token.isEmpty()) throw ApiException("bad_response", 200)
        return token
    }

    // No cache between the app and the panel may answer for it: a profile is always fetched anew.
    private val fresh = mapOf("Cache-Control" to "no-cache", "Pragma" to "no-cache")

    // The accounts a subscription link belongs to, from its information page (<link>?format=info), so a
    // customer signs in with the link alone. The first is the subscription's own.
    fun subscriptionAccounts(subLink: String, userAgent: String): List<String> {
        val raw = subLink.trim().substringBefore('#')
        val url = raw + (if (raw.contains('?')) "&" else "?") + "format=info"
        if (!SignIn.isSubLink(raw)) throw ApiException("bad_link")
        val json = call(url, "GET", userAgent, fresh)
        val emails = json.optJSONArray("emails") ?: throw ApiException("bad_response", 200)
        val names = (0 until emails.length()).mapNotNull { emails.optString(it).trim().takeIf { e -> e.isNotEmpty() } }.distinct()
        if (names.isEmpty()) throw ApiException("no_account", 200)
        return names
    }

    fun profile(base: String, token: String, deviceId: String, userAgent: String): Profile {
        val json = call("$base/profile?t=${System.currentTimeMillis()}", "GET", userAgent, mapOf("Authorization" to "Bearer $token", "X-HWID" to deviceId) + fresh)
        if (!json.has("account") || !json.has("configs")) throw ApiException("bad_response", 200)
        return Profile.parse(json.toString())
    }

    // POST /report (Manifold 0.20+): the panel files the log under the session's account and answers its number.
    // The JSON goes gzipped, since a log is large and compresses well.
    fun report(base: String, token: String, deviceId: String, userAgent: String, body: JSONObject): String? {
        val packed = ByteArrayOutputStream().also { out -> GZIPOutputStream(out).use { it.write(body.toString().toByteArray()) } }.toByteArray()
        val conn = try {
            (URL("$base/report").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 20_000
                readTimeout = 90_000
                doOutput = true
                setFixedLengthStreamingMode(packed.size)
                setRequestProperty("User-Agent", userAgent)
                setRequestProperty("Accept", "application/json")
                setRequestProperty("Authorization", "Bearer $token")
                setRequestProperty("X-HWID", deviceId)
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("Content-Encoding", "gzip")
                outputStream.use { it.write(packed) }
            }
        } catch (e: Exception) {
            AppLog.w("DtApi", "POST report: $e")
            throw ApiException("network")
        }
        try {
            val status = try {
                conn.responseCode
            } catch (e: Exception) {
                AppLog.w("DtApi", "POST report: $e")
                throw ApiException("network")
            }
            val text = (if (status in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            val json = runCatching { JSONObject(text) }.getOrNull()
            // A panel without the endpoint answers 404 or 405, or a page that is not this API's.
            if (status == 404 || status == 405 || status == 501) throw ApiException("report_unsupported", status)
            if (status !in 200..299) throw ApiException(json?.optString("error")?.takeIf { it.isNotEmpty() } ?: "bad_response", status)
            if (json == null || !(json.has("id") || json.has("ok"))) throw ApiException("report_unsupported", status)
            return json.opt("id")?.takeIf { it != JSONObject.NULL }?.toString()
        } finally {
            conn.disconnect()
        }
    }

    // POST /disconnected: this device has left the protocol it used at that location. WireGuard tells the
    // server nothing when a peer goes, so without this the panel holds the account's seat until the peer
    // has been quiet for a while. OpenVPN's goodbye takes the server five seconds, so its tunnel address
    // goes along: it names the session among an account's several, for the panel to close it.
    // A panel without the endpoint answers 404 or 405, which is fine.
    fun disconnected(base: String, token: String, deviceId: String, userAgent: String, protocol: String, locationId: Int?, address: String?) {
        val body = JSONObject().put("protocol", protocol).put("locationId", locationId ?: JSONObject.NULL)
        if (address != null) body.put("address", address)
        try {
            call("$base/disconnected", "POST", userAgent, mapOf("Authorization" to "Bearer $token", "X-HWID" to deviceId), body.toString(), timeoutMs = 5_000)
        } catch (e: ApiException) {
            if (e.status != 404 && e.status != 405 && e.status != 501) throw e
        }
    }

    fun logout(base: String, token: String, deviceId: String, userAgent: String) {
        call("$base/logout", "POST", userAgent, mapOf("Authorization" to "Bearer $token", "X-HWID" to deviceId), "{}")
    }
}
