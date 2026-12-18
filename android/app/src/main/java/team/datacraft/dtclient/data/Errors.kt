package team.datacraft.dtclient.data

// The desktop app's error catalog (src/shared/errors.ts): a DT-xxx number support asks for, and what
// the user can do about each error. DT-1xx plan or account, 2xx connecting, 3xx panel or network,
// 4xx this device's VPN, 9xx anything else.
data class ErrorInfo(val code: String, val actions: List<String>)

object Errors {
    private val catalog: Map<String, Pair<Int, List<String>>> = mapOf(
        "plan_expired" to (101 to listOf("renew", "refresh", "support")),
        "plan_traffic" to (102 to listOf("renew", "refresh", "support")),
        "plan_disabled" to (103 to listOf("refresh", "support")),
        "device_limit" to (104 to listOf("support")),
        "bad_login" to (105 to listOf("support")),
        "bad_session" to (106 to listOf("signIn")),
        "app_disabled" to (107 to listOf("support")),
        "no_account" to (108 to listOf("support")),
        "auth_failed" to (109 to listOf("retry", "refresh", "support")),
        "no_config" to (201 to listOf("auto", "location", "refresh")),
        "all_failed" to (202 to listOf("retry", "location", "diagnose", "report")),
        "protocol_failed" to (203 to listOf("auto", "location", "report")),
        "connection_lost" to (204 to listOf("retry", "diagnose", "report")),
        "no_traffic" to (205 to listOf("auto", "location", "diagnose", "report")),
        "stalled" to (206 to listOf("auto", "location", "report")),
        "network" to (301 to listOf("diagnose", "retry")),
        "not_found" to (302 to listOf("support")),
        "bad_response" to (303 to listOf("diagnose", "report")),
        "offline" to (306 to listOf("diagnose", "retry")),
        "vpn_denied" to (408 to listOf("retry")),
    )

    fun info(error: String): ErrorInfo {
        val (num, actions) = catalog[error] ?: (900 to listOf("retry", "report"))
        return ErrorInfo("DT-$num", actions)
    }

    // Why the plan cannot connect at all, from what is left of it (the panel turns an account off when
    // its time or traffic runs out); null when it can.
    fun planBlock(a: Account, now: Long = System.currentTimeMillis()): String? = when {
        a.expiryTime in 1..now -> "plan_expired"
        a.total > 0 && a.upload + a.download >= a.total -> "plan_traffic"
        !a.enabled -> "plan_disabled"
        else -> null
    }

    // A refused login names the account rather than the network; a chosen protocol is the user's to change.
    fun connectError(protocol: String, failures: List<String>): String = when {
        failures.isNotEmpty() && failures.all { it == "auth_failed" } -> "auth_failed"
        protocol != "auto" -> "protocol_failed"
        else -> "all_failed"
    }
}
