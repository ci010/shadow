package app.shadow.mobile

import app.shadow.mobile.OfflineConfirmation.Step
import javax.crypto.KeyGenerator
import org.junit.Assert.*
import org.junit.Test

class ShadowOfflineTest {
    private val scope = "ab".repeat(32)
    private val other = "01".repeat(32)
    private val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    @Test fun strictScopeAndUtf8ByteLimitBeforeKeyCreation() {
        for (invalid in listOf(null, 1, scope.uppercase(), scope.drop(1), scope + "\n", "g".repeat(64))) {
            assertThrows(IllegalArgumentException::class.java) { OfflineEnvelope.requireScope(invalid) }
        }
        val full = "é".repeat(1024 * 1024)
        val record = OfflineEnvelope.seal(scope, full) { key }
        assertEquals(OfflineEnvelope.MAX_RECORD, record.size)
        assertEquals(full, OfflineEnvelope.open(scope, record) { key })
        for (invalid in listOf(null, true, full + "a")) {
            assertThrows(IllegalArgumentException::class.java) { OfflineEnvelope.seal(scope, invalid) { error("key") } }
        }
        assertThrows(IllegalArgumentException::class.java) { OfflineEnvelope.open(scope, record + 0.toByte()) { key } }
        assertThrows(IllegalArgumentException::class.java) { OfflineEnvelope.open(scope, ByteArray(91)) { key } }
    }

    @Test fun freshIvAndScopeBoundRoundTrip() {
        val value = "离线 🗂️"
        val record = OfflineEnvelope.seal(scope, value) { key }
        val second = OfflineEnvelope.seal(scope, value) { key }
        assertFalse(record.copyOfRange(64, 76).contentEquals(second.copyOfRange(64, 76)))
        assertEquals(value, OfflineEnvelope.open(scope, record) { key })
        assertNull(OfflineEnvelope.open(other, record) { error("wrong partition") })
        assertEquals("", OfflineEnvelope.open(scope, OfflineEnvelope.seal(scope, "") { key }) { key })
    }

    @Test fun replacementKeyAndMislabeledRecordFailClosed() {
        val record = OfflineEnvelope.seal(scope, "cached") { key }
        val replacement = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        assertThrows(javax.crypto.AEADBadTagException::class.java) { OfflineEnvelope.open(scope, record) { replacement } }
        other.toByteArray().copyInto(record)
        assertThrows(javax.crypto.AEADBadTagException::class.java) { OfflineEnvelope.open(other, record) { key } }
    }

    @Test fun writesRequireOnlineReadAndClearRevokesQueuedAndLateWork() {
        val pending = ArrayDeque<Runnable>()
        val queue = OfflineQueue { pending.addLast(it) }
        val first = queue.generation
        assertThrows(IllegalStateException::class.java) { queue.checkWrite(first, scope) }
        queue.authorize(first, scope)
        queue.checkWrite(first, scope)
        assertThrows(IllegalStateException::class.java) { queue.checkWrite(first, other) }
        var deleted = false
        queue.submit { assertThrows(IllegalStateException::class.java) { queue.checkWrite(first, scope) } }
        queue.invalidate { deleted = true }
        queue.submit {
            assertTrue(deleted)
            assertThrows(IllegalStateException::class.java) { queue.authorize(first, scope) }
            assertThrows(IllegalStateException::class.java) { queue.checkWrite(queue.generation, scope) }
            queue.authorize(queue.generation, other)
            queue.checkWrite(queue.generation, other)
        }
        while (pending.isNotEmpty()) pending.removeFirst().run()
        assertTrue(deleted)
    }

    @Test fun systemCancelAndResumeNeverAuthorize() {
        val prompt = OfflineConfirmation(1)
        prompt.pause()
        assertEquals(Step.WAIT, prompt.step(1, foreground = true, secure = true))
        prompt.result(false)
        assertEquals(Step.DENY, prompt.step(1, foreground = false, secure = true))
        assertEquals(Step.DENY, prompt.step(1, foreground = true, secure = true))
    }

    @Test fun approvalRequiresSecureForegroundSameGenerationAndNoSubsequentPause() {
        val prompt = OfflineConfirmation(1)
        prompt.pause()
        prompt.result(true)
        assertEquals(Step.WAIT, prompt.step(1, foreground = false, secure = true))
        assertEquals(Step.DENY, prompt.step(1, foreground = true, secure = false))
        assertEquals(Step.DENY, prompt.step(2, foreground = true, secure = true))
        assertEquals(Step.READ, prompt.step(1, foreground = true, secure = true))
        prompt.pause()
        assertEquals(Step.DENY, prompt.step(1, foreground = true, secure = true))
    }
}
