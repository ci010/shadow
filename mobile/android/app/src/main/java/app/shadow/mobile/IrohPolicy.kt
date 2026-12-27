package app.shadow.mobile

import java.net.URI
import java.util.Locale
import org.json.JSONObject

internal data class IrohTarget(val id: String, val addresses: List<String>, val relay: String?) {
    // Used only after QUIC authentication. Public socket hints remain forbidden.
    fun selectedPath(isIp: Boolean, isRelay: Boolean, remoteAddr: String): String = when {
        isIp && (relay != null || privateSocket(remoteAddr)) -> "direct"
        isRelay && relay != null -> "relay"
        else -> "offline"
    }

    companion object {
        fun parse(json: JSONObject): IrohTarget {
            require(json.keys().asSequence().all { it in setOf("kind", "endpointId", "addresses", "relayUrl") })
            require(json.get("kind") == "iroh")
            val id = json.get("endpointId") as String
            require(id.matches(Regex("[a-f0-9]{64}")))
            val list = json.getJSONArray("addresses")
            require(list.length() <= 8)
            val addresses = List(list.length()) { list.get(it) as String }
            require(addresses.distinct() == addresses && addresses.all(::privateSocket))
            val relay = if (json.has("relayUrl")) privateRelay(json.get("relayUrl") as String) else null
            require(addresses.isNotEmpty() || relay != null)
            return IrohTarget(id, addresses, relay)
        }

        private val socketPattern = Regex("""((?:[0-9]{1,3}\.){3}[0-9]{1,3}):([1-9][0-9]{0,4})""")

        internal fun privateSocket(address: String): Boolean {
            val match = socketPattern.matchEntire(address) ?: return false
            val (host, port) = match.destructured
            if (port.toInt() > 65535) return false
            val nums = host.split('.').map { part ->
                val n = part.toInt()
                if (n > 255 || part != n.toString()) return false
                n
            }
            return nums[0] == 10 || nums[0] == 172 && nums[1] in 16..31 ||
                nums[0] == 192 && nums[1] == 168 || host == "127.0.0.1"
        }

        internal fun privateRelay(value: String): String {
            val host = requireNotNull(URI(value).host)
            require(host.matches(Regex("[a-z0-9.-]{1,253}")) && !host.endsWith('.'))
            val origin = "https://$host"
            require(value == origin || value == "$origin/")
            require(listOf("iroh.network", "iroh.link", "iroh.com", "number0.net", "n0.computer", "iroh.computer")
                .none { host == it || host.endsWith(".$it") })
            return "$origin/"
        }
    }
}

// Validate only the HTTP upgrade / first request. Do not decode bodies or WebSocket frames.
internal fun checkLoopbackHeader(header: String, port: Int) {
    val lines = header.removeSuffix("\r\n\r\n").split("\r\n")
    require(lines.first().matches(Regex("[A-Z]+ /[!-~]* HTTP/1\\.1")))
    var host = false
    var origin = false
    for (line in lines.drop(1)) {
        val key = line.substringBefore(':')
        require(':' in line && key.matches(Regex("[A-Za-z0-9_-]+")))
        val value = line.substringAfter(':').trim(' ', '\t')
        require(value.none { it < ' ' && it != '\t' || it == '\u007f' })
        when (key.lowercase(Locale.ROOT)) {
            "host" -> {
                require(!host && value == "127.0.0.1:$port")
                host = true
            }
            "origin" -> {
                require(!origin && value == "https://localhost")
                origin = true
            }
            "proxy-authorization", "proxy-connection" -> error("Unexpected proxy header")
        }
    }
    require(host)
}
