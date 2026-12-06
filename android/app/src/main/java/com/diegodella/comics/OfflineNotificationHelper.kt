package com.diegodella.comics

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import kotlin.math.abs

class OfflineNotificationHelper(private val context: Context) {

    init {
        ensureChannels()
    }

    private fun ensureChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

            val offlineChannel = NotificationChannel(
                CHANNEL_OFFLINE,
                "Descargas offline",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Progreso de cómics guardados para leer sin conexión"
                setShowBadge(false)
            }

            val uploadChannel = NotificationChannel(
                CHANNEL_UPLOADS,
                "Subidas a tu servidor",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Progreso al compartir o subir cómics a COMICS"
                setShowBadge(false)
            }

            mgr.createNotificationChannel(offlineChannel)
            mgr.createNotificationChannel(uploadChannel)
        }
    }

    private fun canNotify(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        }
        return true
    }

    private fun openAppIntent(route: String): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            action = ACTION_OPEN_ROUTE
            putExtra(EXTRA_ROUTE, route)
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getActivity(context, abs(route.hashCode()), intent, flags)
    }

    private fun notificationId(prefix: String, key: String): Int =
        1000 + abs("$prefix:$key".hashCode() % 50000)

    fun showOfflineProgress(comicId: String, title: String, done: Int, total: Int, pct: Int) {
        if (!canNotify()) return
        val safeTitle = title.ifBlank { "Cómic" }
        val subtitle = if (total > 0) "$done / $total págs · $pct%" else "$pct%"

        val notif = NotificationCompat.Builder(context, CHANNEL_OFFLINE)
            .setSmallIcon(R.drawable.ic_notification_comics)
            .setContentTitle("Guardando offline: $safeTitle")
            .setContentText(subtitle)
            .setProgress(100, pct.coerceIn(0, 100), false)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setContentIntent(openAppIntent("/?view=offline"))
            .build()

        NotificationManagerCompat.from(context).notify(notificationId("offline", comicId), notif)
    }

    fun showOfflineComplete(comicId: String, title: String) {
        if (!canNotify()) return
        val safeTitle = title.ifBlank { "Cómic" }

        val notif = NotificationCompat.Builder(context, CHANNEL_OFFLINE)
            .setSmallIcon(R.drawable.ic_notification_comics)
            .setContentTitle("Listo para leer sin conexión")
            .setContentText(safeTitle)
            .setOngoing(false)
            .setAutoCancel(true)
            .setContentIntent(openAppIntent("/?view=offline"))
            .build()

        NotificationManagerCompat.from(context).notify(notificationId("offline", comicId), notif)
    }

    fun showOfflineError(comicId: String, title: String, error: String) {
        if (!canNotify()) return
        val safeTitle = title.ifBlank { "Cómic" }

        val notif = NotificationCompat.Builder(context, CHANNEL_OFFLINE)
            .setSmallIcon(R.drawable.ic_notification_comics)
            .setContentTitle("Error al guardar $safeTitle")
            .setContentText(error.ifBlank { "Revisá la conexión con tu servidor" })
            .setOngoing(false)
            .setAutoCancel(true)
            .setContentIntent(openAppIntent("/?view=offline"))
            .build()

        NotificationManagerCompat.from(context).notify(notificationId("offline", comicId), notif)
    }

    fun cancelOffline(comicId: String) {
        NotificationManagerCompat.from(context).cancel(notificationId("offline", comicId))
    }

    fun showUploadProgress(uploadKey: String, fileName: String, pct: Int) {
        if (!canNotify()) return
        val notif = NotificationCompat.Builder(context, CHANNEL_UPLOADS)
            .setSmallIcon(R.drawable.ic_notification_comics)
            .setContentTitle("Subiendo a COMICS")
            .setContentText("$fileName · $pct%")
            .setProgress(100, pct.coerceIn(0, 100), pct <= 0)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setContentIntent(openAppIntent("/?view=library"))
            .build()

        NotificationManagerCompat.from(context).notify(notificationId("upload", uploadKey), notif)
    }

    fun showUploadDone(uploadKey: String, fileName: String, message: String) {
        if (!canNotify()) return
        val notif = NotificationCompat.Builder(context, CHANNEL_UPLOADS)
            .setSmallIcon(R.drawable.ic_notification_comics)
            .setContentTitle(message)
            .setContentText(fileName)
            .setOngoing(false)
            .setAutoCancel(true)
            .setContentIntent(openAppIntent("/?view=library"))
            .build()

        NotificationManagerCompat.from(context).notify(notificationId("upload", uploadKey), notif)
    }

    companion object {
        const val CHANNEL_OFFLINE = "comics_offline_downloads"
        const val CHANNEL_UPLOADS = "comics_uploads"
        const val ACTION_OPEN_ROUTE = "com.diegodella.comics.OPEN_ROUTE"
        const val EXTRA_ROUTE = "route"
    }
}
