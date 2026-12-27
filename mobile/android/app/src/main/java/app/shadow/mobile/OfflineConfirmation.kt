package app.shadow.mobile

// Main-thread only. A system result may precede onResume/window focus. Never
// translate a resume alone into approval, or carry approval across another pause.
internal class OfflineConfirmation(private val ticket: Long) {
    enum class Step { WAIT, READ, DENY }
    private var approved = false
    private var denied = false

    fun result(success: Boolean) {
        if (!success || approved) denied = true
        approved = success
    }

    fun pause() {
        if (approved) denied = true
    }

    fun step(generation: Long, foreground: Boolean, secure: Boolean): Step = when {
        denied || generation != ticket || !secure -> Step.DENY
        !approved || !foreground -> Step.WAIT
        else -> Step.READ
    }
}
