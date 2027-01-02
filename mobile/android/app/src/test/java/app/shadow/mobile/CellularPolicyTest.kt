package app.shadow.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CellularPolicyTest {
    private val wifi = LinkFacts(wifi = true, cellular = false, nonVpn = true,
        suspended = false, internet = false, validated = false)
    private val cell = wifi.copy(wifi = false, cellular = true, internet = true, validated = true)

    @Test fun localWifiIsEnoughButVpnAndRestrictionsAreNot() {
        assertTrue(wifi.defaultAllowed(false))
        assertFalse(wifi.defaultAllowed(true))
        assertFalse(wifi.copy(nonVpn = false).defaultAllowed(false))
        assertFalse(wifi.copy(suspended = true).defaultAllowed(false))
        assertFalse(cell.defaultAllowed(false))
    }

    @Test fun cellularRequiresValidatedInternet() {
        assertTrue(cell.ready())
        assertFalse(cell.copy(nonVpn = false).ready())
        assertFalse(cell.copy(internet = false).ready())
        assertFalse(cell.copy(validated = false).ready())
        assertFalse(cell.copy(suspended = true).ready())
        assertFalse(cell.copy(cellular = false).ready())
    }

    @Test fun waitForBothUnblockedSignalsWhenSupported() {
        val policy = CellularPolicy(1, true)
        policy.available(false, 2)
        policy.blocked(false, 2, false)
        policy.available(true, 1)
        assertNull(policy.candidate())
        policy.blocked(true, 1, false)
        assertEquals(2, policy.candidate())
        policy.blocked(false, 2, true)
        policy.blocked(false, 2, false)
        assertTrue(policy.lost)
        assertNull(policy.candidate())
    }

    private fun lease() = CellularPolicy(1, false).apply {
        available(true, 1)
        available(false, 2)
        changed(false, 2, cell.copy(validated = false))
        assertFalse(lost)
        changed(false, 2, cell)
        markBound()
    }

    @Test fun noHandoffOrValidationLossAfterBinding() {
        assertTrue(lease().apply { changed(false, 2, cell.copy(validated = false)) }.lost)
        assertTrue(lease().apply { changed(true, 1, wifi.copy(nonVpn = false)) }.lost)
        assertTrue(lease().apply { available(true, 3) }.lost)
        assertTrue(lease().apply { available(false, 3) }.lost)
        assertTrue(lease().apply { blocked(true, 1, true) }.lost)
        assertNull(lease().apply { invalidate(); available(false, 2) }.candidate())
    }
}
