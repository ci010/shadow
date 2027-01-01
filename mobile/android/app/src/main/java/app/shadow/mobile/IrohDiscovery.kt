package app.shadow.mobile

import android.net.ConnectivityManager
import android.net.LinkAddress
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import java.net.DatagramPacket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.security.MessageDigest
import java.security.SecureRandom

// Match src/network/iroh/discovery.ts. This resolves only a known Main, not
// a browsing service. Replies are untrusted, ephemeral dial hints; pinning is
// still enforced by QUIC and only an authenticated Main can persist a route.
internal object IrohDiscovery {
    internal fun tag(id: String, bytes: ByteArray): ByteArray {
        val hash = MessageDigest.getInstance("SHA-256")
        hash.update("shadow-lan-v1".toByteArray())
        hash.update(id.toByteArray())
        return hash.digest(bytes).copyOf(16)
    }

    internal fun reply(id: String, nonce: ByteArray, data: ByteArray, host: String): String? {
        if (nonce.size != 16 || data.size != 18) return null
        val port = (data[0].toUByte().toInt() shl 8) or data[1].toUByte().toInt()
        val address = "$host:$port"
        if (!IrohTarget.privateSocket(address) || host.startsWith("127.")) return null
        val expected = tag(id, nonce + data.copyOfRange(0, 2))
        return if (MessageDigest.isEqual(expected, data.copyOfRange(2, 18))) address else null
    }

    private val endpointPattern = Regex("[a-f0-9]{64}")

    fun endpointIds(count: Int, get: (Int) -> Any?): List<String> {
        require(count in 1..8)
        return List(count) { index ->
            val id = get(index)
            require(id is String && endpointPattern.matches(id))
            id
        }.distinct()
    }

    private data class Lan(val network: Network, val name: String, val local: List<LinkAddress>)

    suspend fun discover(manager: ConnectivityManager, ids: List<String>): List<String> =
        probe(ids, { activeLan(manager) }) { lan, id -> lookup(lan, id) }

    // submit serializes batches. Each validated ID gets one independent socket,
    // all bound to the same link even if the default changes during probing.
    internal suspend fun <T : Any> probe(
        ids: List<String>, current: () -> T?, lookup: (T, String) -> String?
    ): List<String> = coroutineScope {
        val lan = current() ?: return@coroutineScope emptyList()
        val found = ids.map { id ->
            async(Dispatchers.IO) {
                try {
                    id.takeIf { lookup(lan, id) != null }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    null
                }
            }
        }.awaitAll().filterNotNull()
        if (current() == lan) found else emptyList()
    }

    private fun activeLan(manager: ConnectivityManager): Lan? {
        val network = manager.activeNetwork ?: return null
        val caps = manager.getNetworkCapabilities(network) ?: return null
        // VPNs can advertise their underlying Wi-Fi transport too.
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return null
        if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return null
        val link = manager.getLinkProperties(network) ?: return null
        val local = link.linkAddresses.filter { it.address is Inet4Address && it.prefixLength in 1..32 }
        if (local.isEmpty()) return null
        return Lan(network, link.interfaceName ?: return null, local)
    }

    fun lookup(manager: ConnectivityManager, id: String): String? =
        activeLan(manager)?.let { lookup(it, id) }

    // The response is unicast, so no persistent Android multicast lock is needed.
    private fun lookup(lan: Lan, id: String): String? {
        val (network, name, local) = lan
        val nic = NetworkInterface.getByName(name) ?: return null
        val nonce = ByteArray(16).also(SecureRandom()::nextBytes)
        val request = nonce + tag(id, nonce)
        MulticastSocket().use { socket ->
            network.bindSocket(socket)
            socket.networkInterface = nic
            socket.timeToLive = 1
            socket.soTimeout = 300
            socket.send(DatagramPacket(request, request.size, InetAddress.getByName("239.255.78.31"), 43971))
            val packet = DatagramPacket(ByteArray(19), 19)
            socket.receive(packet)
            val peer = packet.address as? Inet4Address ?: return null
            if (local.none { addr ->
                (0 until addr.prefixLength).all { bit ->
                    val mask = 128 ushr (bit % 8)
                    (addr.address.address[bit / 8].toInt() and mask) == (peer.address[bit / 8].toInt() and mask)
                }
            }) return null
            return reply(id, nonce, packet.data.copyOf(packet.length), peer.hostAddress ?: return null)
        }
    }
}
