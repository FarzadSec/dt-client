package team.datacraft.dtclient.vpn

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Intent
import android.graphics.drawable.Icon
import android.net.VpnService
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import androidx.annotation.RequiresApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import team.datacraft.dtclient.R
import team.datacraft.dtclient.data.ConnState
import team.datacraft.dtclient.data.Repo
import team.datacraft.dtclient.data.Status
import team.datacraft.dtclient.ui.MainActivity
import team.datacraft.dtclient.ui.Strings

// The Quick Settings tile: one tap connects to the last location, another disconnects.
@RequiresApi(Build.VERSION_CODES.N)
class DtTile : TileService() {
    private val scope = CoroutineScope(Dispatchers.Main)
    private var watching: Job? = null

    override fun onStartListening() {
        super.onStartListening()
        watching?.cancel()
        watching = scope.launch { VpnState.status.collect { show(it) } }
    }

    override fun onStopListening() {
        watching?.cancel()
        watching = null
        super.onStopListening()
    }

    override fun onClick() {
        super.onClick()
        val status = VpnState.status.value
        when {
            status.state == ConnState.Connected || status.state == ConnState.Connecting -> DtVpnService.disconnect(this)
            !Repo.signedIn.value || VpnService.prepare(this) != null -> openApp()
            else -> DtVpnService.connect(this, Repo.settings.value.locationId)
        }
    }

    // Signing in and the VPN permission need the app's screen.
    @SuppressLint("StartActivityAndCollapseDeprecated")
    private fun openApp() {
        val intent = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (Build.VERSION.SDK_INT >= 34) {
            startActivityAndCollapse(PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE))
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(intent)
        }
    }

    private fun show(status: Status) {
        val tile = qsTile ?: return
        val t = Strings(Repo.settings.value.language)
        tile.label = t("tileLabel")
        tile.icon = Icon.createWithResource(this, R.drawable.ic_stat_dt)
        tile.state = when (status.state) {
            ConnState.Connected, ConnState.Connecting -> Tile.STATE_ACTIVE
            else -> Tile.STATE_INACTIVE
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tile.subtitle = when (status.state) {
                ConnState.Connected -> t("secured")
                ConnState.Connecting -> t("connecting")
                ConnState.Disconnecting -> t("disconnecting")
                else -> t("notSecured")
            }
        }
        tile.updateTile()
    }
}
