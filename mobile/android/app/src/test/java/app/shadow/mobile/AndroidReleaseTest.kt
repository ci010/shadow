package app.shadow.mobile

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream

class AndroidReleaseTest {
    private val digest = "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    private fun candidate(tag: String = "v0.10.0", current: String = "0.9.9", name: String = "Shadow-0.10.0-android.apk",
        size: Long = 3, hash: String = digest) = AndroidRelease.candidate(tag, current, name, size, hash, "notes")

    @Test fun onlyNewStableAndroidAssetsWithIntegrityData() {
        assertEquals("https://github.com/ci010/shadow/releases/download/v0.10.0/Shadow-0.10.0-android.apk", candidate()?.url)
        assertNotNull(candidate(tag = "0.10.0"))
        assertNull(candidate(current = "0.10.0"))
        assertNull(candidate(current = "1.0.0"))
        assertNull(candidate(tag = "0.10.0-beta"))
        assertNull(candidate(tag = "v0.10.0/../bad"))
        assertNull(candidate(name = "Shadow-0.10.0-android.aab"))
        assertNull(candidate(name = "Shadow-0.9.9-android.apk"))
        assertNull(candidate(hash = ""))
        assertNull(candidate(size = 0))
        assertNull(candidate(size = Long.MAX_VALUE))
    }

    @Test fun exactSizeAndDigestRequired() {
        val asset = requireNotNull(candidate())
        val output = ByteArrayOutputStream()
        var percent = 0
        asset.copyVerified("abc".byteInputStream(), output) { percent = it }
        assertEquals("abc", output.toString())
        assertEquals(100, percent)
        for (invalid in listOf("ab", "abd", "abcd")) {
            assertThrows(IllegalArgumentException::class.java) {
                asset.copyVerified(invalid.byteInputStream(), ByteArrayOutputStream()) {}
            }
        }
    }
}
