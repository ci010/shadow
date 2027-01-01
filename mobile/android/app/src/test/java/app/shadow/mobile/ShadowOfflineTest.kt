package app.shadow.mobile

import app.shadow.mobile.OfflineConfirmation.Step
import java.io.File
import org.junit.Rule
import org.junit.rules.TemporaryFolder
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

    @get:Rule val temp = TemporaryFolder()
    private val files get() = OfflineFiles(temp.root) { it.inputStream() }

    @Test fun legacyMigratesEvenWhenAnotherMainWritesFirstAndRemoveIsScoped() {
        val legacy = temp.newFile(OfflineFiles.ALIAS)
        legacy.writeBytes(OfflineEnvelope.seal(scope, "first") { key })
        val second = files.prepareWrite(other)
        second.writeBytes(OfflineEnvelope.seal(other, "second") { key })
        assertFalse(legacy.exists())
        val first = files.resolve(scope)
        assertEquals("first", OfflineEnvelope.open(scope, first.readBytes()) { key })
        File(first.path + ".bak").createNewFile()
        File(first.path + ".new").createNewFile()
        files.remove(scope)
        assertEquals(listOf(second), temp.root.listFiles()!!.toList())
        assertEquals("second", OfflineEnvelope.open(other, second.readBytes()) { key })
        assertThrows(IllegalArgumentException::class.java) { files.remove("../$other") }
    }

    @Test fun legacyCannotReviveRemovedOrSupersededData() {
        val legacy = temp.newFile(OfflineFiles.ALIAS)
        val old = OfflineEnvelope.seal(scope, "old") { key }
        legacy.writeBytes(old)
        files.remove(scope)
        assertFalse(files.resolve(scope).exists())
        files.prepareWrite(scope).writeBytes(OfflineEnvelope.seal(scope, "new") { key })
        legacy.writeBytes(old)
        assertEquals("new", OfflineEnvelope.open(scope, files.resolve(scope).readBytes()) { key })
        assertFalse(legacy.exists())
    }

    @Test fun boundedFilesEvictOldestAndClearIncludesAtomicSidecarsOnlyForOfflineFiles() {
        val unrelated = temp.newFile("${OfflineFiles.ALIAS}.other")
        val first = files.prepareWrite(scope).apply { createNewFile(); assertTrue(setLastModified(1000L)) }
        repeat(OfflineFiles.LIMIT) { files.prepareWrite(it.toString().padStart(64, '0')).createNewFile() }
        assertFalse(first.exists())
        assertEquals(OfflineFiles.LIMIT + 1, temp.root.listFiles()!!.size)
        temp.newFile("${OfflineFiles.ALIAS}.new")
        temp.newFile("${OfflineFiles.ALIAS}.$other.bak")
        files.clear()
        assertEquals(listOf(unrelated), temp.root.listFiles()!!.toList())
    }

    @Test fun removeFencesPendingWritesAndRequiresNewOnlineReadForRemovedWriterOnly() {
        val pending = ArrayDeque<Runnable>()
        val queue = OfflineQueue { pending.addLast(it) }
        val first = queue.generation
        queue.authorize(first, scope)
        queue.submit { assertThrows(IllegalStateException::class.java) { queue.checkWrite(first, scope) } }
        queue.invalidate(scope) {}
        while (pending.isNotEmpty()) pending.removeFirst().run()
        assertThrows(IllegalStateException::class.java) { queue.checkWrite(queue.generation, scope) }
        queue.authorize(queue.generation, other)
        queue.invalidate(scope) {}
        queue.checkWrite(queue.generation, other)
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
