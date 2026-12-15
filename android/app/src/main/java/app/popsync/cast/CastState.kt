package app.popsync.cast

import android.os.Handler
import android.os.Looper

/** What the screen shows about the running share. Written by CastService, read by MainActivity. */
object CastState {
    @Volatile var running = false
    @Volatile var status = "Not sharing"
    @Volatile var code: String? = null
    @Volatile var viewers = 0
    @Volatile var server: String = ""
    var listener: (() -> Unit)? = null

    private val main = Handler(Looper.getMainLooper())

    fun update(
        status: String? = null,
        code: String? = null,
        running: Boolean? = null,
        viewers: Int? = null,
    ) {
        if (status != null) this.status = status
        if (code != null) this.code = code
        if (running != null) this.running = running
        if (viewers != null) this.viewers = viewers
        main.post { listener?.invoke() }
    }

    fun reset() {
        running = false
        code = null
        viewers = 0
        main.post { listener?.invoke() }
    }
}
