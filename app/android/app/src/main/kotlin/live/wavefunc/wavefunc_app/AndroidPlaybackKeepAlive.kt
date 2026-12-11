package live.wavefunc.wavefunc_app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import java.lang.ref.WeakReference

/**
 * Keeps live internet radio playback reliable with the screen off and across
 * aggressive OEM power managers (Lenovo ZUI, Samsung, Xiaomi, etc.):
 *
 * 1. Holds an app-context `PARTIAL_WAKE_LOCK` + `WIFI_MODE_FULL_HIGH_PERF`
 *    `WifiLock` while playing. Critically, `WIFI_MODE_FULL_HIGH_PERF` remains
 *    active with the screen OFF for foreground services, whereas
 *    `WIFI_MODE_FULL_LOW_LATENCY` is deactivated by Android as soon as the
 *    screen turns off.
 * 2. Registers a `ConnectivityManager.NetworkCallback` while active to notify
 *    Dart immediately when Wi-Fi/cellular connectivity returns after a sleep
 *    hiccup or router handoff.
 * 3. Handles Android 13+ runtime `POST_NOTIFICATIONS` requests and exposes
 *    battery-optimization exemption status + 1-tap system request dialog.
 */
object AndroidPlaybackKeepAlive {
    private const val CHANNEL = "live.wavefunc.app/playback_keepalive"
    private const val REQ_POST_NOTIFICATIONS = 5601

    private val mainHandler = Handler(Looper.getMainLooper())
    private var methodChannel: MethodChannel? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var networkLostSinceAcquire = false
    private var activityRef: WeakReference<Activity>? = null
    private var notificationPromptedThisProcess = false

    fun attachActivity(activity: Activity) {
        activityRef = WeakReference(activity)
    }

    fun detachActivity(activity: Activity) {
        if (activityRef?.get() === activity) {
            activityRef = null
        }
    }

    fun register(context: Context, messenger: BinaryMessenger) {
        val appContext = context.applicationContext
        val channel = MethodChannel(messenger, CHANNEL)
        methodChannel = channel
        channel.setMethodCallHandler { call, result ->
            when (call.method) {
                "setActive" -> {
                    val active = call.argument<Boolean>("active") ?: false
                    setLocksActive(appContext, active)
                    result.success(null)
                }

                "requestNotificationPermission" -> {
                    val force = call.argument<Boolean>("force") ?: false
                    val granted = ensureNotificationPermission(appContext, force = force)
                    result.success(granted)
                }

                "isIgnoringBatteryOptimizations" -> {
                    result.success(isIgnoringBatteryOptimizations(appContext))
                }

                "requestIgnoreBatteryOptimizations" -> {
                    result.success(requestIgnoreBatteryOptimizations(appContext))
                }

                else -> result.notImplemented()
            }
        }
    }

    @Synchronized
    fun setLocksActive(context: Context, active: Boolean) {
        if (active) {
            acquireLocks(context)
            registerNetworkCallback(context)
        } else {
            unregisterNetworkCallback(context)
            releaseLocks()
        }
    }

    @Suppress("DEPRECATION")
    private fun acquireLocks(context: Context) {
        try {
            if (wakeLock == null) {
                val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
                wakeLock = pm?.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "live.wavefunc.app:radio_playback",
                )?.apply {
                    setReferenceCounted(false)
                }
            }
            if (wakeLock?.isHeld == false) {
                wakeLock?.acquire()
            }
        } catch (_: Exception) {
            // Best-effort; AudioService also holds its own wake lock.
        }

        try {
            if (wifiLock == null) {
                val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                // Always use WIFI_MODE_FULL_HIGH_PERF: Android disables
                // WIFI_MODE_FULL_LOW_LATENCY as soon as the screen turns off,
                // whereas HIGH_PERF keeps the Wi-Fi radio active for foreground
                // services while the screen is off.
                wifiLock = wm?.createWifiLock(
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF,
                    "live.wavefunc.app:radio_wifi",
                )?.apply {
                    setReferenceCounted(false)
                }
            }
            if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }
        } catch (_: Exception) {
            // Best-effort on devices without Wi-Fi hardware.
        }
    }

    private fun releaseLocks() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Exception) {}
        try {
            if (wifiLock?.isHeld == true) {
                wifiLock?.release()
            }
        } catch (_: Exception) {}
    }

    private fun registerNetworkCallback(context: Context) {
        if (networkCallback != null) return
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return
        networkLostSinceAcquire = false
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onLost(network: Network) {
                networkLostSinceAcquire = true
            }

            override fun onAvailable(network: Network) {
                if (!networkLostSinceAcquire) return
                networkLostSinceAcquire = false
                mainHandler.post {
                    try {
                        methodChannel?.invokeMethod("onNetworkAvailable", null)
                    } catch (_: Exception) {}
                }
            }
        }
        try {
            val request = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerNetworkCallback(request, callback)
            networkCallback = callback
        } catch (_: Exception) {
            networkCallback = null
        }
    }

    private fun unregisterNetworkCallback(context: Context) {
        val cb = networkCallback ?: return
        networkCallback = null
        networkLostSinceAcquire = false
        try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            cm?.unregisterNetworkCallback(cb)
        } catch (_: Exception) {}
    }

    fun isIgnoringBatteryOptimizations(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return true
        }
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return true
        return try {
            pm.isIgnoringBatteryOptimizations(context.packageName)
        } catch (_: Exception) {
            true
        }
    }

    @SuppressLint("BatteryLife")
    fun requestIgnoreBatteryOptimizations(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return true
        }
        if (isIgnoringBatteryOptimizations(context)) {
            return true
        }
        val launcherContext: Context = activityRef?.get() ?: context
        val intents = listOf(
            Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:${context.packageName}")
            },
            Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.parse("package:${context.packageName}")
            },
        )
        for (intent in intents) {
            try {
                if (launcherContext !is Activity) {
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                launcherContext.startActivity(intent)
                return true
            } catch (_: Exception) {
                // Try next fallback settings intent.
            }
        }
        return false
    }

    fun ensureNotificationPermission(context: Context, force: Boolean = false): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return true
        }
        val granted = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
        if (granted) return true

        val activity = activityRef?.get() ?: return false
        if (!force && notificationPromptedThisProcess) return false
        notificationPromptedThisProcess = true
        ActivityCompat.requestPermissions(
            activity,
            arrayOf(Manifest.permission.POST_NOTIFICATIONS),
            REQ_POST_NOTIFICATIONS,
        )
        return false
    }
}
