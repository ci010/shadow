package app.shadow.mobile

import java.io.DataInputStream
import java.io.File
import java.io.FileInputStream

// Serialized by OfflineQueue. Keep the v1 key and envelope; only the filename changes.
internal class OfflineFiles(private val root: File, private val openLegacy: (File) -> FileInputStream) {
    companion object {
        const val ALIAS = "app.shadow.mobile.offline.v1"
        const val LIMIT = 8
        private val scoped = Regex("${Regex.escape(ALIAS)}\\.[0-9a-f]{64}")
    }

    private val legacy = File(root, ALIAS)
    private fun file(scope: String) = File(root, "$ALIAS.${OfflineEnvelope.requireScope(scope)}")

    // Include incomplete AtomicFile writes in both the budget and deletion.
    private fun entries(): Set<File> = checkNotNull(root.list()).mapNotNullTo(mutableSetOf()) { name ->
        val base = if (name.endsWith(".bak")) name.removeSuffix(".bak") else name.removeSuffix(".new")
        if (scoped.matches(base)) File(root, base) else null
    }

    private fun delete(base: File) {
        val parts = listOf(".bak", ".new", "").map { File(base.path + it) }
        parts.forEach { it.delete() }
        check(parts.none { it.exists() })
    }

    private fun migrate() {
        // AtomicFile.openRead restores a legacy .bak. Use the header only for routing;
        // OfflineEnvelope.open still authenticates the requested scope before returning data.
        if (!legacy.exists() && !File(legacy.path + ".bak").exists()) {
            if (File(legacy.path + ".new").exists()) delete(legacy)
            return
        }
        val scope = openLegacy(legacy).use {
            if (it.channel.size() !in OfflineEnvelope.MIN_RECORD.toLong()..OfflineEnvelope.MAX_RECORD.toLong()) null
            else OfflineEnvelope.scopeHeader(DataInputStream(it))
        }
        if (scope != null) {
            val target = file(scope)
            if (target !in entries()) check(legacy.renameTo(target))
        }
        delete(legacy)
    }

    fun resolve(scope: String): File {
        val target = file(scope)
        migrate()
        return target
    }

    fun prepareWrite(scope: String): File {
        val target = resolve(scope)
        val others = (entries() - target).sortedWith(compareByDescending<File> { it.lastModified() }.thenBy { it.name })
        others.drop(LIMIT - 1).forEach(::delete)
        return target
    }

    fun remove(scope: String) = delete(resolve(scope))

    fun clear() {
        (entries() + legacy).forEach(::delete)
    }
}
