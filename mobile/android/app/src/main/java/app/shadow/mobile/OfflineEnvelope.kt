package app.shadow.mobile

import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// The alias/file name versions the format: scope digest (ASCII), IV, ciphertext and tag.
internal object OfflineEnvelope {
    private const val SCOPE = 64
    private const val IV = 12
    private const val HEADER = SCOPE + IV
    private const val TAG = 16
    private const val LIMIT = 2 * 1024 * 1024
    const val MIN_RECORD = HEADER + TAG
    const val MAX_RECORD = HEADER + LIMIT + TAG
    private val digest = Regex("[0-9a-f]{64}")

    fun scopeHeader(input: java.io.DataInputStream): String? {
        val header = ByteArray(SCOPE)
        input.readFully(header)
        return header.decodeToString().takeIf(digest::matches)
    }

    fun requireScope(value: Any?): String {
        require(value is String && digest.matches(value))
        return value
    }

    fun seal(scope: String, value: Any?, key: () -> SecretKey): ByteArray {
        val aad = requireScope(scope).toByteArray()
        require(value is String && value.length <= LIMIT)
        val bytes = value.encodeToByteArray(throwOnInvalidSequence = true)
        try {
            require(bytes.size <= LIMIT)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key()) // Fresh provider-generated IV, never caller input.
            cipher.updateAAD(aad)
            check(cipher.iv.size == IV)
            return aad + cipher.iv + cipher.doFinal(bytes)
        } finally {
            bytes.fill(0)
        }
    }

    fun open(scope: String, record: ByteArray, key: () -> SecretKey): String? {
        val aad = requireScope(scope).toByteArray()
        require(record.size in MIN_RECORD..MAX_RECORD)
        if (!aad.contentEquals(record.copyOfRange(0, SCOPE))) return null
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG * 8, record, SCOPE, IV))
        cipher.updateAAD(aad)
        val bytes = cipher.doFinal(record, HEADER, record.size - HEADER)
        return try { bytes.decodeToString(throwOnInvalidSequence = true) } finally { bytes.fill(0) }
    }
}
