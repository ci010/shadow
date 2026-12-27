package app.shadow.mobile

import org.junit.Assert.*
import org.junit.Test

class ChatLimitTest {
    @Test fun onlyExplicitPositiveChoicesOrBestEffort() {
        for (bad in listOf(0L, -2L, 1000L, Long.MAX_VALUE)) {
            assertThrows(IllegalArgumentException::class.java) { ChatLimit(bad) }
        }
        val best = ChatLimit(-1)
        best.background(123)
        assertNull(best.deadline)
        assertTrue(best.foreground(Long.MAX_VALUE))
    }
    @Test fun repeatedStopAndDelayedResumeRespectTheOriginalDeadline() {
        for (ms in listOf(30_000L, 60_000L, 300_000L, 900_000L, 1_800_000L, 3_600_000L, 7_200_000L)) {
            val limit = ChatLimit(ms)
            assertNull(limit.deadline)
            limit.background(1)
            limit.background(501)
            assertTrue(limit.foreground(ms))
            assertNull(limit.deadline)
            limit.background(ms)
            limit.background(ms + 100)
            assertFalse(limit.foreground(ms * 2))
            assertTrue(limit.expired(ms * 3))
        }
    }
}
