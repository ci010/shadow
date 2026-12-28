package app.shadow.mobile

// All deadlines use elapsedRealtime: sleep counts, a wall-clock change does not.
internal enum class RelayHealth { NONE, MISSING, STARTING, ONLINE, DENIED, INCOMPATIBLE, DNS, TLS, TIMEOUT, CLOSED, OTHER }

internal fun relayHealth(connected: Boolean, denied: Boolean, incompatible: Boolean, error: String?): RelayHealth {
    if (connected) return RelayHealth.ONLINE
    if (incompatible) return RelayHealth.INCOMPATIBLE
    if (denied) return RelayHealth.DENIED
    val text = error?.lowercase() ?: return RelayHealth.STARTING
    return when {
        listOf("dns", "resolv", "lookup").any(text::contains) -> RelayHealth.DNS
        listOf("tls", "certificate", "issuer").any(text::contains) -> RelayHealth.TLS
        listOf("timeout", "timed out", "deadline").any(text::contains) -> RelayHealth.TIMEOUT
        listOf("reset", "closed", "broken pipe", "eof").any(text::contains) -> RelayHealth.CLOSED
        else -> RelayHealth.OTHER
    }
}

internal enum class Repair { WAIT, REINSTALL, REBIND }

/** A phone is a dialer, not a server. A dead home by itself is never a reason
 * to interrupt a working direct path, or to keep a background phone dialing.
 * Only count real failed dials or sustained outgoing traffic without replies. */
internal class IrohRecovery {
    private var failureSince: Long? = null
    private var failures = 0
    private var retryAt = 0L
    private var backoff = 30_000L
    private var installAt = 0L
    private var installDelay = 5_000L
    private var lastTx = 0L
    private var lastRx = 0L
    private var silentSince: Long? = null
    private var lastTxAt = -120_000L
    private var lastAttempt = -120_000L

    @Synchronized fun linkChanged() { silentSince = null }

    @Synchronized fun dialFailed(now: Long) {
        if (now - lastAttempt > 90_000) clearFailures()
        lastAttempt = now
        if (failureSince == null) failureSince = now
        failures++
    }

    @Synchronized fun connected(tx: Long, rx: Long) {
        lastTx = tx
        lastRx = rx
        clearFailures()
    }

    private fun clearFailures() {
        failureSince = null
        failures = 0
        silentSince = null
    }

    @Synchronized fun check(now: Long, health: RelayHealth, available: Boolean, traffic: Pair<Long, Long>?): Repair {
        if (traffic != null) {
            val (tx, rx) = traffic
            if (rx != lastRx) {
                clearFailures()
                backoff = 30_000L
                retryAt = 0
            } else if (tx > lastTx) {
                if (silentSince == null || now - lastTxAt > 15_000) silentSince = now
                lastTxAt = now
            }
            lastTx = tx
            lastRx = rx
        }
        if (!available || health == RelayHealth.INCOMPATIBLE) return Repair.WAIT
        if (health == RelayHealth.MISSING || health == RelayHealth.DENIED) {
            if (now < installAt) return Repair.WAIT
            installAt = now + installDelay
            installDelay = minOf(60_000L, installDelay * 2)
            return Repair.REINSTALL
        }
        if (health == RelayHealth.ONLINE || health == RelayHealth.NONE) {
            installAt = 0
            installDelay = 5_000L
        }
        if (now < retryAt) return Repair.WAIT
        val failed = failures >= 2 && now - lastAttempt <= 90_000 && now - (failureSince ?: now) >= 30_000L
        val silent = traffic != null && now - (silentSince ?: now) >= 30_000L && now - lastTxAt <= 10_000
        if (!silent && !failed) return Repair.WAIT
        retryAt = now + backoff
        backoff = minOf(120_000L, backoff * 2)
        clearFailures()
        return Repair.REBIND
    }
}
