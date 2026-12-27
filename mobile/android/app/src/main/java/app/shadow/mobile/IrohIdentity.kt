package app.shadow.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal object IrohIdentity {
    private const val ALIAS = "app.shadow.mobile.iroh.v1"

    // Serialize across activity recreations. Keep this identity separate from replaceable credentials.
    @Synchronized
    fun load(context: Context, create: Boolean): ByteArray {
        val file = AtomicFile(File(context.noBackupFilesDir, ALIAS))
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        if (!file.baseFile.exists()) {
            check(create)
            val key = if (store.containsAlias(ALIAS)) store.getKey(ALIAS, null) as SecretKey else {
                val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
                generator.init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256).build())
                generator.generateKey()
            }
            cipher.init(Cipher.ENCRYPT_MODE, key)
            cipher.updateAAD(ALIAS.toByteArray())
            val seed = ByteArray(32).also(SecureRandom()::nextBytes)
            val ciphertext = try { cipher.doFinal(seed) } finally { seed.fill(0) }
            check(cipher.iv.size == 12)
            val stream = file.startWrite()
            try {
                stream.write(cipher.iv)
                stream.write(ciphertext)
                file.finishWrite(stream)
            } catch (e: Exception) {
                file.failWrite(stream)
                throw e
            }
        }
        val envelope = file.readFully()
        check(envelope.size == 12 + 32 + 16)
        cipher.init(Cipher.DECRYPT_MODE, store.getKey(ALIAS, null), GCMParameterSpec(128, envelope, 0, 12))
        cipher.updateAAD(ALIAS.toByteArray())
        return cipher.doFinal(envelope, 12, envelope.size - 12)
    }
}
