package app.shadow.mobile

import java.net.SocketTimeoutException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class IrohPolicyTest {
    @Test fun onlyPrivateIPv4AndCanonicalPorts() {
        for (address in listOf("10.0.2.2:1", "127.0.0.1:43972", "172.16.0.1:65535", "172.31.0.1:1", "192.168.1.1:80")) {
            assertTrue(address, IrohTarget.privateSocket(address))
        }
        for (address in listOf("172.32.0.1:80", "172.15.0.1:1", "8.8.8.8:80", "localhost:80", "[::1]:80",
            "10.0.0.256:80", "010.0.0.1:1", "127.0.0.2:80", "10.1.1.1:0", "10.1.1.1:01", "10.1.1.1:65536")) {
            assertFalse(address, IrohTarget.privateSocket(address))
        }
    }

    @Test fun authenticatedPathOptimizationRequiresConfiguredRelay() {
        val lan = IrohTarget("a".repeat(64), listOf("10.0.2.2:43972"), null)
        val mobile = lan.copy(relay = IrohTarget.privateRelay("https://relay.example"))
        val mapped = "203.0.113.1:45000"
        assertFalse(IrohTarget.privateSocket(mapped))
        assertEquals("offline", lan.selectedPath(true, false, mapped))
        assertEquals("direct", mobile.selectedPath(true, false, mapped))
        assertEquals("direct", lan.selectedPath(true, false, lan.addresses.first()))
        assertEquals("offline", lan.selectedPath(false, true, "https://relay.example/"))
        assertEquals("relay", mobile.selectedPath(false, true, "https://relay.example./"))
    }

    @Test fun onlyPrivateHttpsOrigins() {
        assertEquals("https://relay.example/", IrohTarget.privateRelay("https://relay.example"))
        assertEquals("https://relay.example:9443/", IrohTarget.privateRelay("https://relay.example:9443"))
        assertEquals("https://relay.example:9443/", IrohTarget.privateRelay("https://relay.example:9443/"))
        for (url in listOf("https://relay.example:8443", "https://relay.example:7842", "https://relay.example:9444",
            "https://relay.example:09443", "https://relay.example:9443/path", "https://x.iroh.network:9443",
            "https://user@relay.example:9443", "http://relay.example", "https://relay.example:443", "https://a@relay.example",
            "https://relay.example/path", "https://relay.example?x", "https://relay.example#x",
            "https://relay.iroh.network", "https://iroh.link", "https://x.number0.net.", "https://iroh.com")) {
            assertTrue(url, runCatching { IrohTarget.privateRelay(url) }.isFailure)
        }
    }

    @Test fun discoveryValidatesBeforeDeduplicating() {
        val id = "ab".repeat(32)
        val other = "cd".repeat(32)
        fun parse(vararg values: Any?) = IrohDiscovery.endpointIds(values.size) { values[it] }
        assertEquals(listOf(id, other), parse(id, other, id))
        assertEquals(listOf(id), IrohDiscovery.endpointIds(8) { id })
        for (count in listOf(0, 9)) {
            assertThrows(IllegalArgumentException::class.java) { IrohDiscovery.endpointIds(count) { id } }
        }
        for (bad in listOf(null, 1, id.uppercase(), id.drop(1), "z".repeat(64), "$id\n")) {
            assertThrows(IllegalArgumentException::class.java) { parse(id, bad) }
        }
    }

    @Test fun discoveryProbesConcurrentlyAndReturnsOnlyMatchingIdsInOrder() = runBlocking {
        val ids = List(4) { it.toString().repeat(64) }
        val started = CountDownLatch(ids.size)
        val found = IrohDiscovery.probe(ids, { "wifi" }) { link, id ->
            assertEquals("wifi", link)
            started.countDown()
            assertTrue(started.await(3, TimeUnit.SECONDS))
            when (id) {
                ids[1] -> throw SocketTimeoutException()
                ids[2] -> null
                else -> "192.168.1.42:43972"
            }
        }
        assertEquals(listOf(ids.first(), ids.last()), found)
    }

    @Test fun discoveryRequiresTheSameLanAtCompletion() = runBlocking {
        val ids = listOf("a".repeat(64))
        assertTrue(IrohDiscovery.probe<String>(ids, { null }) { _, _ -> throw AssertionError("unexpected probe") }.isEmpty())
        var network = "first"
        val found = IrohDiscovery.probe(ids, { network }) { _, _ ->
            network = "second"
            "192.168.1.42:43972"
        }
        assertTrue(found.isEmpty())
    }

    @Test fun discoveryMatchesMainAndRejectsStaleOrForeignHints() {
        val id = "ab".repeat(32)
        val nonce = ByteArray(16) { it.toByte() }
        assertEquals("676ba26884482fa5e7032e042b1cea44", IrohDiscovery.tag(id, nonce).toHexString())
        val reply = "abc48370ac70f130291222b114161c01fdf1".hexToByteArray()
        assertEquals("192.168.1.42:43972", IrohDiscovery.reply(id, nonce, reply, "192.168.1.42"))
        assertNull(IrohDiscovery.reply(id, nonce, reply, "203.0.113.1"))
        assertNull(IrohDiscovery.reply(id, ByteArray(16), reply, "192.168.1.42"))
        assertNull(IrohDiscovery.reply("cd".repeat(32), nonce, reply, "192.168.1.42"))
    }

    @Test fun pinnedHostForHttpAndWebSocket() {
        val request = "GET /api HTTP/1.1\r\n"
        val host = "Host: 127.0.0.1:7777\r\n"
        checkLoopbackHeader(request + host + "\r\n", 7777)
        checkLoopbackHeader(request + host + "Origin: https://localhost\r\nUpgrade: websocket\r\n\r\n", 7777)
        for (bad in listOf(request, request + host + host, request + "Host: localhost:7777\r\n",
            request + host + "Origin: https://example.org\r\n", request + host + " folded\r\n",
            "CONNECT example.org:443 HTTP/1.1\r\n" + host, "GET http://example.org HTTP/1.1\r\n" + host)) {
            assertThrows(IllegalArgumentException::class.java) { checkLoopbackHeader(bad + "\r\n", 7777) }
        }
    }
}
