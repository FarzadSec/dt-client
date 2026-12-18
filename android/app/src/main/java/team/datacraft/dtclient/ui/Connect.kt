package team.datacraft.dtclient.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import team.datacraft.dtclient.R
import team.datacraft.dtclient.data.ConnState
import team.datacraft.dtclient.data.Errors
import team.datacraft.dtclient.data.LiveSample
import team.datacraft.dtclient.data.Repo
import team.datacraft.dtclient.data.Status
import team.datacraft.dtclient.vpn.VpnState

fun openUrl(context: Context, url: String) {
    if (url.isNotEmpty()) runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
}

// The connect button: a ring when off, a ring that runs while connecting, filled when on. The run is
// the only animation, and only while connecting: an idle infinite transition costs a frame every vsync.
@Composable
fun PowerOrb(status: Status, size: Dp = 148.dp, onClick: () -> Unit) {
    val c = LocalDt.current
    val t = LocalT.current
    val connected = status.state == ConnState.Connected
    val connecting = status.state == ConnState.Connecting
    val label = when {
        connected -> t("disconnect")
        connecting -> t("cancel")
        else -> t("secureMyConnection")
    }
    Box(
        Modifier.size(size).clip(CircleShape).clickable(enabled = status.state != ConnState.Disconnecting, onClick = onClick)
            .semantics { contentDescription = label; role = Role.Button },
        contentAlignment = Alignment.Center,
    ) {
        if (connecting) RunningRing(size) else Canvas(Modifier.fillMaxSize()) {
            val stroke = 5.dp.toPx()
            drawArc(c.cardHigh, 0f, 360f, false, Offset(stroke / 2, stroke / 2), Size(this.size.width - stroke, this.size.height - stroke), style = Stroke(stroke))
            if (connected) drawArc(c.secured, -90f, 360f, false, Offset(stroke / 2, stroke / 2), Size(this.size.width - stroke, this.size.height - stroke), style = Stroke(stroke))
        }
        val core = size * 0.7f
        val fill = if (connected) Brush.linearGradient(listOf(Color(0xFF2FD6C3), Color(0xFF1FB6A6), Color(0xFF1D8FD0))) else Brush.radialGradient(listOf(c.cardHigh, c.card))
        Box(
            Modifier.size(core).clip(CircleShape).background(fill).border(1.dp, if (connected) Color.Transparent else c.line, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(painterResource(R.drawable.ic_power), null, tint = if (connected) c.onButton else if (connecting) c.accent else c.muted, modifier = Modifier.size(core * 0.36f))
        }
    }
}

@Composable
private fun RunningRing(size: Dp) {
    val c = LocalDt.current
    val angle by rememberInfiniteTransition(label = "orb").animateFloat(0f, 360f, infiniteRepeatable(tween(1100, easing = LinearEasing)), label = "orb")
    Canvas(Modifier.size(size)) {
        val stroke = 5.dp.toPx()
        val topLeft = Offset(stroke / 2, stroke / 2)
        val arc = Size(this.size.width - stroke, this.size.height - stroke)
        drawArc(c.cardHigh, 0f, 360f, false, topLeft, arc, style = Stroke(stroke))
        drawArc(c.accent, angle - 90f, 100f, false, topLeft, arc, style = Stroke(stroke, cap = StrokeCap.Round))
    }
}

private val stages = listOf("preparing", "starting", "testing", "securing")

// Where a connect is: four steps, the one under way in motion, and the config tried out of how many.
@Composable
fun ConnectSteps(status: Status) {
    val c = LocalDt.current
    val t = LocalT.current
    val at = stages.indexOf(status.stage.ifEmpty { "preparing" }).coerceAtLeast(0)
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            stages.forEachIndexed { i, _ ->
                Box(Modifier.width(26.dp).height(4.dp).clip(RoundedCornerShape(2.dp)).background(if (i <= at) c.accent.copy(alpha = if (i == at) 0.6f else 1f) else c.cardHigh))
            }
        }
        Spacer(Modifier.height(6.dp))
        val attempt = if (status.attempts > 1 && status.attempt > 0) " · " + t("attemptOf", "n" to iso("${status.attempt}"), "m" to iso("${status.attempts}")) else ""
        Text(t("stage.${stages[at]}") + attempt, color = c.accent, fontSize = 13.sp, fontWeight = FontWeight.Medium)
    }
}

// An error with its support number, in words, with what can be done about it right there.
@Composable
fun ErrorCard(error: String, protocol: String, renewUrl: String, supportUrl: String, onAction: (String) -> Unit) {
    val c = LocalDt.current
    val t = LocalT.current
    val info = Errors.info(error)
    val plan = error.startsWith("plan_")
    val tone = if (plan) Palette.warn else Palette.bad
    val text = when (error) {
        "stalled" -> t("noticeStalled", "protocol" to protocolName(protocol))
        "no_traffic" -> t("error.no_traffic")
        else -> t.error(error)
    }
    val actions = info.actions.filter {
        when (it) {
            "renew" -> renewUrl.isNotEmpty()
            "support" -> supportUrl.isNotEmpty()
            "auto" -> Repo.settings.value.protocol != "auto"
            "signIn", "diagnose", "report" -> it != "signIn"
            else -> true
        }
    }
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(20.dp)).background(tone.copy(alpha = 0.1f)).border(1.dp, tone.copy(alpha = 0.35f), RoundedCornerShape(20.dp)).padding(14.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(36.dp).clip(RoundedCornerShape(12.dp)).background(tone.copy(alpha = 0.16f)), contentAlignment = Alignment.Center) {
                Icon(painterResource(R.drawable.ic_alert), null, tint = tone, modifier = Modifier.size(18.dp))
            }
            Spacer(Modifier.width(10.dp))
            Text(t("errorTitle.${errorGroup(info.code)}"), color = c.text, fontSize = 15.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
            Ltr {
                Text(info.code, color = c.muted, fontSize = 11.sp, fontWeight = FontWeight.Bold, modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(c.cardHigh).padding(horizontal = 8.dp, vertical = 2.dp))
            }
        }
        Spacer(Modifier.height(8.dp))
        Text(text, color = c.muted, fontSize = 13.sp, lineHeight = 20.sp)
        if (actions.isNotEmpty()) {
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                actions.take(3).forEachIndexed { i, action ->
                    Text(
                        t("action.$action"),
                        color = if (i == 0) c.onButton else c.text,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.clip(RoundedCornerShape(50)).background(if (i == 0) c.button else c.cardHigh).clickable { onAction(action) }.padding(horizontal = 14.dp, vertical = 8.dp),
                    )
                }
            }
        }
    }
}

private fun errorGroup(code: String): String = when (code.getOrNull(3)) {
    '1' -> "plan"
    '2' -> "connect"
    '3' -> "network"
    '4' -> "device"
    else -> "other"
}

@Composable
fun StatsConsent(onAnswer: (Boolean) -> Unit) {
    val c = LocalDt.current
    val t = LocalT.current
    DtCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconTile(R.drawable.ic_pulse, size = 36.dp)
            Spacer(Modifier.width(10.dp))
            Text(t("statsAskTitle"), color = c.text, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(6.dp))
        Text(t("statsAskText"), color = c.muted, fontSize = 12.sp, lineHeight = 18.sp)
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            PrimaryButton(t("statsYes"), Modifier.weight(1f)) { onAnswer(true) }
            SecondaryButton(t("statsNo"), Modifier.weight(1f)) { onAnswer(false) }
        }
    }
}

@Composable
fun UpdateBanner(context: Context) {
    val c = LocalDt.current
    val t = LocalT.current
    val update by Repo.update.collectAsState()
    val (version, url) = update ?: return
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(Brush.horizontalGradient(listOf(Color(0xFF2FD6C3), Color(0xFF1D8FD0)))).clickable { openUrl(context, url) }.padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_download), null, tint = c.onButton, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(10.dp))
        Text(t("updateReady", "version" to iso(version)), color = c.onButton, fontSize = 14.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
        Text(t("download"), color = c.onButton, fontSize = 13.sp, fontWeight = FontWeight.Bold)
    }
}

data class LiveStats(val ping: Int?, val avg: Int?, val jitter: Int?, val loss: Int?, val rx: Long, val tx: Long, val received: Long, val sent: Long, val quality: String)

// The figures of the live panel, from the last minute (a sample a second, a test page every 3 s:
// -1 none that second, null timed out) and the whole connection's for the totals.
fun liveStats(samples: List<LiveSample>): LiveStats {
    val recent = samples.takeLast(60)
    val probed = recent.filter { it.ms != -1 }
    val answered = probed.mapNotNull { it.ms }
    val avg = if (answered.isNotEmpty()) answered.average().toInt() else null
    val jitter = if (answered.size > 1) answered.zipWithNext { a, b -> kotlin.math.abs(a - b) }.average().toInt() else null
    val loss = if (probed.isNotEmpty()) ((probed.size - answered.size) * 100 / probed.size) else null
    val quality = when {
        avg == null || loss == null -> if (loss == 100) "poor" else "none"
        avg < 150 && loss < 2 -> "excellent"
        avg < 300 && loss < 6 -> "good"
        avg < 600 && loss < 15 -> "fair"
        else -> "poor"
    }
    val last = recent.lastOrNull()
    return LiveStats(
        ping = recent.lastOrNull { it.ms != -1 }?.ms,
        avg = avg,
        jitter = jitter,
        loss = loss,
        rx = last?.rx ?: 0,
        tx = last?.tx ?: 0,
        received = samples.sumOf { it.rx },
        sent = samples.sumOf { it.tx },
        quality = quality,
    )
}

fun qualityColor(quality: String, c: DtColors): Color = when (quality) {
    "excellent" -> Color(0xFF3AD7A6)
    "good" -> c.accent
    "fair" -> Palette.warn
    "poor" -> Palette.bad
    else -> c.muted
}

// A smooth line through the points that never overshoots them (monotone cubic).
fun smoothPath(points: List<Offset>): Path {
    val path = Path()
    if (points.isEmpty()) return path
    path.moveTo(points[0].x, points[0].y)
    if (points.size == 1) return path
    val n = points.size
    val d = (0 until n - 1).map { i -> (points[i + 1].y - points[i].y) / ((points[i + 1].x - points[i].x).takeIf { it != 0f } ?: 1f) }
    val m = FloatArray(n)
    m[0] = d[0]
    m[n - 1] = d[n - 2]
    for (i in 1 until n - 1) m[i] = if (d[i - 1] * d[i] <= 0f) 0f else (d[i - 1] + d[i]) / 2f
    for (i in 0 until n - 1) {
        val p = points[i]
        val q = points[i + 1]
        val h = (q.x - p.x) / 3f
        path.cubicTo(p.x + h, p.y + m[i] * h, q.x - h, q.y - m[i + 1] * h, q.x, q.y)
    }
    return path
}

// The connection while it is up, under the map: the ping large with its quality, average, jitter and
// loss, the speed and amount each way, and the last minute and a half as a ping curve over the traffic.
@Composable
fun LivePanel(protocol: String) {
    val c = LocalDt.current
    val t = LocalT.current
    val samples by VpnState.live.collectAsState()
    val stats = remember(samples) { liveStats(samples) }
    val q = qualityColor(stats.quality, c)
    DtCard(padding = 14.dp) {
        Row(verticalAlignment = Alignment.Bottom) {
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(painterResource(R.drawable.ic_pulse), null, tint = q, modifier = Modifier.size(14.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(t("livePingShort"), color = c.muted, fontSize = 12.sp)
                }
                Ltr {
                    Row(verticalAlignment = Alignment.Bottom) {
                        Text(stats.ping?.toString() ?: if (stats.loss == 100) t("timeout") else "…", color = q, fontSize = 40.sp, fontWeight = FontWeight.ExtraBold, lineHeight = 42.sp)
                        if (stats.ping != null) Text(" ms", color = c.muted, fontSize = 14.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(bottom = 6.dp))
                    }
                }
            }
            Text(t("quality.${stats.quality}"), color = q, fontSize = 12.sp, fontWeight = FontWeight.Bold, modifier = Modifier.clip(RoundedCornerShape(50)).background(q.copy(alpha = 0.15f)).padding(horizontal = 10.dp, vertical = 4.dp))
        }
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Metric(Modifier.weight(1f), t("avgPing"), stats.avg?.let { "$it ms" } ?: "—")
            Metric(Modifier.weight(1f), t("jitter"), stats.jitter?.let { "$it ms" } ?: "—")
            Metric(Modifier.weight(1f), t("packetLoss"), stats.loss?.let { "$it%" } ?: "—", bad = (stats.loss ?: 0) >= 10)
        }
        Spacer(Modifier.height(10.dp))
        LiveCurve(samples, q, Modifier.fillMaxWidth().height(110.dp))
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Speed(Modifier.weight(1f), R.drawable.ic_download, c.accent, rate(stats.rx), bytes(stats.received))
            Speed(Modifier.weight(1f), R.drawable.ic_download, Palette.warn, rate(stats.tx), bytes(stats.sent), up = true)
        }
        if (protocol.isNotEmpty()) {
            Spacer(Modifier.height(6.dp))
            Text(iso(protocolName(protocol)), color = c.muted, fontSize = 11.sp)
        }
    }
}

@Composable
private fun Metric(modifier: Modifier, label: String, value: String, bad: Boolean = false) {
    val c = LocalDt.current
    Column(modifier.clip(RoundedCornerShape(12.dp)).background(c.cardHigh).padding(horizontal = 10.dp, vertical = 7.dp)) {
        Text(label, color = c.muted, fontSize = 11.sp)
        Ltr { Text(value, color = if (bad) Palette.bad else c.text, fontSize = 14.sp, fontWeight = FontWeight.Bold) }
    }
}

@Composable
private fun Speed(modifier: Modifier, icon: Int, tint: Color, value: String, total: String, up: Boolean = false) {
    val c = LocalDt.current
    Row(modifier.clip(RoundedCornerShape(12.dp)).background(c.cardHigh).padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(28.dp).clip(RoundedCornerShape(9.dp)).background(tint.copy(alpha = 0.16f)), contentAlignment = Alignment.Center) {
            Icon(painterResource(icon), null, tint = tint, modifier = Modifier.size(16.dp).graphicsLayer { rotationZ = if (up) 180f else 0f })
        }
        Spacer(Modifier.width(8.dp))
        Ltr {
            Column {
                Text(value, color = c.text, fontSize = 13.sp, fontWeight = FontWeight.Bold, maxLines = 1)
                Text(total, color = c.muted, fontSize = 11.sp, maxLines = 1)
            }
        }
    }
}

// The ping as a smooth curve with a fill fading down, red ticks where the test page timed out, and the
// traffic as a band along the bottom; 90 seconds wide, the newest on the right.
@Composable
private fun LiveCurve(samples: List<LiveSample>, color: Color, modifier: Modifier) {
    val c = LocalDt.current
    val shown = samples.takeLast(90)
    Canvas(modifier.clip(RoundedCornerShape(14.dp)).background(c.background.copy(alpha = 0.55f))) {
        val span = 90
        val w = size.width
        val h = size.height
        val band = h * 0.28f
        val top = h - band - 6f
        fun x(i: Int) = (i + (span - shown.size)) * (w / (span - 1))
        val pings = shown.mapIndexedNotNull { i, s -> if (s.ms == -1) null else i to s.ms }
        val ok = pings.mapNotNull { (i, ms) -> ms?.let { i to it } }
        val peakMs = maxOf(150, ok.maxOfOrNull { it.second } ?: 0) * 1.15f
        fun py(ms: Int) = 8f + (1f - minOf(1f, ms / peakMs)) * (top - 12f)
        for (g in listOf(1f / 3f, 2f / 3f)) {
            val y = py((peakMs * g).toInt())
            drawLine(c.line, Offset(0f, y), Offset(w, y), strokeWidth = 1f, pathEffect = PathEffect.dashPathEffect(floatArrayOf(6f, 8f)))
        }
        val peak = maxOf(32 * 1024L, shown.maxOfOrNull { maxOf(it.rx, it.tx) } ?: 0L).toFloat()
        if (shown.size > 1) {
            val down = smoothPath(shown.mapIndexed { i, s -> Offset(x(i), h - 2f - (s.rx / peak) * (band - 4f)) })
            down.lineTo(x(shown.size - 1), h)
            down.lineTo(x(0), h)
            down.close()
            drawPath(down, c.accent.copy(alpha = 0.28f))
            val up = smoothPath(shown.mapIndexed { i, s -> Offset(x(i), h - 2f - (s.tx / peak) * (band - 4f)) })
            drawPath(up, Palette.warn, style = Stroke(width = 1.5.dp.toPx()))
        }
        if (ok.size > 1) {
            val pts = ok.map { (i, ms) -> Offset(x(i), py(ms)) }
            val area = smoothPath(pts)
            area.lineTo(pts.last().x, top)
            area.lineTo(pts.first().x, top)
            area.close()
            drawPath(area, Brush.verticalGradient(listOf(color.copy(alpha = 0.4f), Color.Transparent), startY = 0f, endY = top))
            drawPath(smoothPath(pts), color, style = Stroke(width = 2.5.dp.toPx(), cap = StrokeCap.Round))
            drawCircle(color, radius = 4.dp.toPx(), center = pts.last())
        }
        for ((i, ms) in pings) if (ms == null) drawLine(Palette.bad, Offset(x(i), top - 10f), Offset(x(i), top), strokeWidth = 3.dp.toPx(), cap = StrokeCap.Round)
    }
}
