package app.shadow.mobile

internal data class LinkFacts(
    val wifi: Boolean,
    val cellular: Boolean,
    val nonVpn: Boolean,
    val suspended: Boolean,
    val internet: Boolean,
    val validated: Boolean,
) {
    fun defaultAllowed(restricted: Boolean) = wifi && nonVpn && !suspended && !restricted
    fun candidateAllowed() = cellular && nonVpn && !suspended && internet
    fun ready() = candidateAllowed() && validated
}

/** One-shot lease. A replacement Network is not a continuation of the old tunnel. */
internal class CellularPolicy<N : Any>(private val wifi: N, waitForBlockedStatus: Boolean) {
    private var wifiSeen = false
    private var wifiAllowed = !waitForBlockedStatus
    private var cellAllowed = !waitForBlockedStatus
    private var cell: N? = null
    private var bound = false
    var lost = false
        private set

    fun available(default: Boolean, network: N) {
        if (default) {
            wifiSeen = true
        } else if (cell == null) {
            cell = network
        }
        if (network != (if (default) wifi else cell)) invalidate()
    }

    fun blocked(default: Boolean, network: N, blocked: Boolean) {
        if (blocked || network != (if (default) wifi else cell)) invalidate()
        else if (default) wifiAllowed = true else cellAllowed = true
    }

    fun changed(default: Boolean, network: N, link: LinkFacts) {
        val allowed = if (default) network == wifi && link.defaultAllowed(false)
            else network == cell && link.candidateAllowed() && (!bound || link.validated)
        if (!allowed) invalidate()
    }

    fun candidate(): N? = if (!lost && wifiSeen && wifiAllowed && cellAllowed) cell else null

    fun markBound() {
        check(candidate() != null && !bound)
        bound = true
    }

    fun invalidate() { lost = true }
}
