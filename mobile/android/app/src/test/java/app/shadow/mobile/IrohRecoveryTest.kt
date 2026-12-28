package app.shadow.mobile

import org.junit.Assert.assertEquals
import org.junit.Test

class IrohRecoveryTest {
    @Test fun noRebuildForIdleOrHealthyDirectPathEvenWithOfflineHome() {
        val policy = IrohRecovery()
        for (i in 0L..720) {
            val traffic = if (i < 360) null else i to i
            assertEquals(Repair.WAIT, policy.check(i * 5_000, RelayHealth.TIMEOUT, true, traffic))
        }
        policy.dialFailed(3_610_000)
        policy.dialFailed(3_620_000)
        policy.connected(5, 6)
        assertEquals(Repair.WAIT, policy.check(3_660_000, RelayHealth.STARTING, true, 5L to 6L))
    }

    @Test fun failedDialsSurviveOscillatingHomeAndRespectBackoffAndConnectivity() {
        val policy = IrohRecovery()
        fun check(now: Long, available: Boolean = true) = policy.check(now, RelayHealth.STARTING, available, null)
        policy.dialFailed(0)
        assertEquals(Repair.WAIT, check(15_000))
        policy.dialFailed(20_000)
        assertEquals(Repair.WAIT, policy.check(29_999, RelayHealth.TIMEOUT, true, null))
        assertEquals(Repair.WAIT, check(30_000, false))
        assertEquals(Repair.REBIND, check(31_000))
        assertEquals(Repair.WAIT, check(31_001))
        policy.dialFailed(32_000)
        policy.dialFailed(48_000)
        assertEquals(Repair.REBIND, check(62_000))
        policy.dialFailed(63_000)
        policy.dialFailed(83_000)
        assertEquals(Repair.WAIT, check(95_000))
        assertEquals(Repair.REBIND, check(122_000))
        policy.dialFailed(130_000)
        policy.dialFailed(145_000)
        assertEquals(Repair.WAIT, check(300_000)) // no demand after sleep
        policy.dialFailed(300_000)
        assertEquals(Repair.WAIT, check(300_001))
    }

    @Test fun stalledExistingStreamEvenWithoutOutgoingDatagrams() {
        val policy = IrohRecovery()
        policy.connected(1, 1)
        policy.dialFailed(0)
        policy.dialFailed(16_000)
        assertEquals(Repair.REBIND, policy.check(30_000, RelayHealth.ONLINE, true, 1L to 1L))
    }

    @Test fun firstPacketAfterSleepAndNetworkChangeGetsTimeToReceiveAnAnswer() {
        val policy = IrohRecovery()
        fun sample(ms: Long, tx: Long, rx: Long = 0) = policy.check(ms, RelayHealth.TIMEOUT, true, tx to rx)
        assertEquals(Repair.WAIT, sample(0, 1))
        assertEquals(Repair.WAIT, sample(120_000, 2))
        assertEquals(Repair.WAIT, sample(130_000, 3))
        assertEquals(Repair.WAIT, sample(140_000, 4))
        policy.linkChanged()
        assertEquals(Repair.WAIT, sample(150_000, 5))
        assertEquals(Repair.WAIT, sample(160_000, 6, 1))
        for (i in 0L..5) assertEquals(Repair.WAIT, sample(165_000 + i * 5_000, 7 + i, 1))
        assertEquals(Repair.REBIND, sample(195_000, 13, 1))
    }

    @Test fun admissionAndProtocolErrorsAreNotTransportOutages() {
        val policy = IrohRecovery()
        policy.dialFailed(0)
        policy.dialFailed(5_000)
        assertEquals(Repair.WAIT, policy.check(35_000, RelayHealth.INCOMPATIBLE, true, null))
        assertEquals(Repair.REINSTALL, policy.check(40_000, RelayHealth.DENIED, true, null))
        assertEquals(Repair.WAIT, policy.check(41_000, RelayHealth.DENIED, true, null))
        assertEquals(Repair.REINSTALL, policy.check(45_000, RelayHealth.MISSING, true, null))
        assertEquals(Repair.WAIT, policy.check(50_000, RelayHealth.DENIED, true, null))
    }

    @Test fun diagnosticsAreFixedClassesNotRawNetworkErrors() {
        assertEquals(RelayHealth.DNS, relayHealth(false, false, false, "private.invalid: DNS lookup"))
        assertEquals(RelayHealth.TLS, relayHealth(false, false, false, "private certificate failure"))
        assertEquals(RelayHealth.TIMEOUT, relayHealth(false, false, false, "timed out"))
        assertEquals(RelayHealth.OTHER, relayHealth(false, false, false, "sensitive message"))
        assertEquals(RelayHealth.DENIED, relayHealth(false, true, false, "authentication denied"))
        assertEquals(RelayHealth.ONLINE, relayHealth(true, false, false, null))
    }
}
