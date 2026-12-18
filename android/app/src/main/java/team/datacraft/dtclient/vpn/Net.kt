package team.datacraft.dtclient.vpn

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.telephony.TelephonyManager
import java.security.MessageDigest
import team.datacraft.dtclient.data.NetInfo

// The network the phone is on. The app is left out of its own VPN, so the active network here is the
// one under the tunnel: a new Wi-Fi, mobile data or another SIM each give a new key.
object Net {
    private fun hash(text: String): String = MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }.take(16)

    private fun carrier(context: Context, kind: String): String {
        if (kind != "cellular") return ""
        val tm = context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager ?: return ""
        return runCatching { tm.networkOperatorName ?: "" }.getOrDefault("").trim().take(48)
    }

    private fun operatorCode(context: Context): String {
        val tm = context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager ?: return ""
        return runCatching { tm.networkOperator ?: "" }.getOrDefault("")
    }

    fun current(context: Context): NetInfo {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return NetInfo("", "other", "")
        if (Build.VERSION.SDK_INT < 23) {
            @Suppress("DEPRECATION")
            val info = cm.activeNetworkInfo ?: return NetInfo("", "other", "")
            @Suppress("DEPRECATION")
            val kind = when (info.type) {
                ConnectivityManager.TYPE_WIFI -> "wifi"
                ConnectivityManager.TYPE_MOBILE -> "cellular"
                ConnectivityManager.TYPE_ETHERNET -> "ethernet"
                else -> "other"
            }
            @Suppress("DEPRECATION")
            val extra = info.extraInfo ?: ""
            return NetInfo(hash("$kind|$extra|${if (kind == "cellular") operatorCode(context) else ""}"), kind, carrier(context, kind))
        }
        val network: Network = cm.activeNetwork ?: return NetInfo("", "other", "")
        val caps = cm.getNetworkCapabilities(network)
        val link = cm.getLinkProperties(network)
        val kind = when {
            caps == null -> "other"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }
        val gateways = link?.routes?.mapNotNull { it.gateway?.hostAddress }?.filter { it != "0.0.0.0" && it != "::" }?.sorted()?.joinToString(",") ?: ""
        val dns = link?.dnsServers?.mapNotNull { it.hostAddress }?.sorted()?.joinToString(",") ?: ""
        val identity = listOf(kind, link?.interfaceName ?: "", gateways, dns, link?.domains ?: "", if (kind == "cellular") operatorCode(context) else "")
        return NetInfo(hash(identity.joinToString("|")), kind, carrier(context, kind))
    }
}
