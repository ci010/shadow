package app.shadow.mobile

import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest

internal data class AndroidRelease(
    val version: String, val url: String, val bytes: Long, val digest: String, val notes: String,
) {
    companion object {
        private val stable = Regex("v?((?:0|[1-9][0-9]{0,8})\\.(?:0|[1-9][0-9]{0,8})\\.(?:0|[1-9][0-9]{0,8}))")
        private val sha256 = Regex("sha256:[0-9a-f]{64}")

        fun candidate(tag: String, current: String, name: String, size: Long, hash: String, notes: String): AndroidRelease? {
            val version = stable.matchEntire(tag)?.groupValues?.get(1) ?: return null
            val installed = stable.matchEntire(current)?.groupValues?.get(1) ?: return null
            val delta = version.split('.').zip(installed.split('.')).firstOrNull { it.first != it.second } ?: return null
            if (delta.first.toInt() < delta.second.toInt()) return null
            if (name != "Shadow-$version-android.apk" || size !in 1L..536870912L || !sha256.matches(hash)) return null
            return AndroidRelease(version, "https://github.com/ci010/shadow/releases/download/$tag/$name",
                size, hash.removePrefix("sha256:"), notes.trim().take(600))
        }
    }

    fun copyVerified(input: InputStream, output: OutputStream, progress: (Int) -> Unit) {
        val sha = MessageDigest.getInstance("SHA-256")
        var count = 0L
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val length = input.read(buffer)
            if (length < 0) break
            count += length
            require(count <= bytes)
            sha.update(buffer, 0, length)
            output.write(buffer, 0, length)
            progress((count * 100 / bytes).toInt())
        }
        require(count == bytes && sha.digest().joinToString("") { "%02x".format(it) } == digest)
    }
}
