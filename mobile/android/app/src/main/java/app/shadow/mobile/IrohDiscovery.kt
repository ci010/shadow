package app.shadow.mobile

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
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

    // One query per reconnection attempt on a local Wi-Fi or Ethernet link.
    // The response is unicast, so no persistent Android multicast lock is needed.
    fun lookup(manager: ConnectivityManager, id: String): String? {
        val network = manager.activeNetwork ?: return null
        val caps = manager.getNetworkCapabilities(network) ?: return null
        if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return null
        val link = manager.getLinkProperties(network) ?: return null
        val nic = NetworkInterface.getByName(link.interfaceName ?: return null) ?: return null
        val local = link.linkAddresses.filter { it.address is Inet4Address && it.prefixLength in 1..32 }
        if (local.isEmpty()) return null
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
