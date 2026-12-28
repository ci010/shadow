package app.shadow.mobile

import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONArray
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.URL
import javax.net.ssl.HttpsURLConnection

internal object UpdateSource {
    private const val FEED = "https://api.github.com/repos/ci010/shadow/releases?per_page=30"

    private fun <T> read(address: String, consume: (InputStream) -> T): T {
        var url = URL(address)
        repeat(4) {
            require(url.protocol == "https" && url.userInfo == null && url.port == -1 &&
                url.host in setOf("api.github.com", "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"))
            val connection = url.openConnection() as HttpsURLConnection
            try {
                connection.connectTimeout = 10000
                connection.readTimeout = 15000
                connection.useCaches = false
                connection.instanceFollowRedirects = false
                connection.setRequestProperty("User-Agent", "Shadow-Android/${BuildConfig.VERSION_NAME}")
                when (connection.responseCode) {
                    200 -> return connection.inputStream.use(consume)
                    301, 302, 303, 307, 308 -> url = URL(url, connection.getHeaderField("Location"))
                    else -> error("GitHub request failed")
                }
            } finally { connection.disconnect() }
        }
        error("Too many redirects")
    }

    fun latest(): AndroidRelease? = read(FEED) { input ->
        val body = ByteArrayOutputStream()
        val buffer = ByteArray(16384)
        while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            require(body.size() + count <= 4 * 1024 * 1024)
            body.write(buffer, 0, count)
        }
        val releases = JSONArray(body.toString("UTF-8"))
        var best: AndroidRelease? = null
        for (i in 0 until releases.length()) {
            val release = releases.optJSONObject(i) ?: continue
            if (release.optBoolean("draft", true) || release.optBoolean("prerelease", true)) continue
            val assets = release.optJSONArray("assets") ?: continue
            for (index in 0 until assets.length()) {
                val asset = assets.optJSONObject(index) ?: continue
                if (asset.optString("state") != "uploaded") continue
                best = AndroidRelease.candidate(release.optString("tag_name"), best?.version ?: BuildConfig.VERSION_NAME,
                    asset.optString("name"), asset.optLong("size"), asset.optString("digest"),
                    if (release.isNull("body")) "" else release.optString("body")) ?: best
            }
        }
        best
    }

    fun download(release: AndroidRelease, file: File, progress: (Int) -> Unit) = read(release.url) { input ->
        file.outputStream().use { release.copyVerified(input, it, progress) }
    }

    @Suppress("DEPRECATION")
    private fun signers(info: PackageInfo) = if (Build.VERSION.SDK_INT >= 28)
        info.signingInfo?.apkContentsSigners?.toSet() else info.signatures?.toSet()

    @Suppress("DEPRECATION")
    fun verify(pm: PackageManager, file: File, release: AndroidRelease) {
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val installed = pm.getPackageInfo(BuildConfig.APPLICATION_ID, flags)
        val apk = requireNotNull(pm.getPackageArchiveInfo(file.path, flags))
        require(apk.packageName == installed.packageName && apk.versionName == release.version)
        require(PackageInfoCompat.getLongVersionCode(apk) > PackageInfoCompat.getLongVersionCode(installed))
        val expected = signers(installed)
        if (expected.isNullOrEmpty() || signers(apk) != expected) throw SignerMismatch()
    }

    class SignerMismatch : Exception()
}
