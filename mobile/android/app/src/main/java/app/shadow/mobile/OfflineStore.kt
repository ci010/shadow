package app.shadow.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.DataInputStream
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

internal class OfflineStore(private val context: Context) {
    private companion object {
        const val ALIAS = "app.shadow.mobile.offline.v1"
    }

    private fun file() = AtomicFile(File(checkNotNull(context.noBackupFilesDir), ALIAS))
    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun key(create: Boolean): SecretKey {
        val store = store()
        if (store.containsAlias(ALIAS)) return store.getKey(ALIAS, null) as SecretKey
        check(create)
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .setKeySize(256).build())
        return generator.generateKey()
    }

    private fun paired() = context.getSharedPreferences("shadow_credentials", Context.MODE_PRIVATE).contains("record")

    // openRead recovers any legacy .bak before measuring the actual file.
    private fun record(file: AtomicFile): ByteArray? {
        val input = try { file.openRead() } catch (e: FileNotFoundException) {
            if (file.baseFile.exists()) throw e
            return null
        }
        return input.use {
            val size = it.channel.size()
            require(size in 1L..OfflineEnvelope.MAX_RECORD.toLong())
            ByteArray(size.toInt()).also { bytes -> DataInputStream(it).readFully(bytes) }
        }
    }

    fun read(scope: String): String? {
        if (!paired()) return null
        return OfflineEnvelope.open(scope, record(file()) ?: return null) { key(false) }
    }

    fun write(scope: String, value: Any?) {
        check(paired())
        val bytes = OfflineEnvelope.seal(scope, value) { key(true) }
        val file = file()
        val output = file.startWrite()
        try {
            output.write(bytes)
            file.finishWrite(output)
        } catch (e: Exception) {
            file.failWrite(output)
            throw e
        }
        // AtomicFile may report a failed rename only to logcat.
        check(bytes.contentEquals(record(file)))
    }

    fun clear() {
        try {
            val store = store()
            store.deleteEntry(ALIAS)
            check(!store.containsAlias(ALIAS))
        } finally {
            val file = file()
            file.delete()
            check(listOf("", ".bak", ".new").none { File(file.baseFile.path + it).exists() })
        }
    }
}
