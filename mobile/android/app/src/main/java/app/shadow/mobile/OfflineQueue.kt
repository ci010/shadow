package app.shadow.mobile

import java.util.concurrent.Executor
import java.util.concurrent.Executors

// One FIFO across bridge/activity instances. Invalidate before scheduling deletion so
// old callbacks (notably a system prompt) cannot return a later pairing's data.
internal class OfflineQueue(private val worker: Executor) {
    @Volatile var generation = 0L
        private set
    private var writer: String? = null

    @Synchronized fun submit(action: Runnable) {
        worker.execute(action)
    }

    @Synchronized fun invalidate(action: Runnable) {
        generation++
        writer = null
        worker.execute(action)
    }

    // Only the online read may authorize writes. Neither unlock nor a late write
    // after clear can arm the store, even if the same scope is paired again.
    @Synchronized fun authorize(ticket: Long, scope: String?) {
        check(generation == ticket)
        writer = scope
    }

    @Synchronized fun checkWrite(ticket: Long, scope: String) {
        check(generation == ticket && writer == scope)
    }

    companion object {
        @JvmField val shared = OfflineQueue(Executors.newSingleThreadExecutor())
    }
}
