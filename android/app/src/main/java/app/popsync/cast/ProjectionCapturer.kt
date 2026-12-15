package app.popsync.cast

import android.content.Context
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.projection.MediaProjection
import android.view.Surface
import org.webrtc.CapturerObserver
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCapturer

/**
 * Screen capturer that uses a MediaProjection we own, so the same projection can also feed
 * the audio-playback capture (WebRTC's own ScreenCapturerAndroid keeps its projection private).
 */
class ProjectionCapturer(private val projection: MediaProjection) : VideoCapturer {
    private var helper: SurfaceTextureHelper? = null
    private var observer: CapturerObserver? = null
    private var display: VirtualDisplay? = null
    private var width = 0
    private var height = 0

    override fun initialize(h: SurfaceTextureHelper?, ctx: Context?, obs: CapturerObserver?) {
        helper = h
        observer = obs
    }

    override fun startCapture(width: Int, height: Int, framerate: Int) {
        val h = helper ?: return
        this.width = width
        this.height = height
        h.setTextureSize(width, height)
        display = projection.createVirtualDisplay(
            "popsync-cast", width, height, DPI,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            Surface(h.surfaceTexture), null, null,
        )
        h.startListening { frame -> observer?.onFrameCaptured(frame) }
        observer?.onCapturerStarted(true)
    }

    override fun stopCapture() {
        helper?.stopListening()
        display?.release()
        display = null
        observer?.onCapturerStopped()
    }

    override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) {
        if (width == this.width && height == this.height) return
        this.width = width
        this.height = height
        helper?.setTextureSize(width, height)
        display?.resize(width, height, DPI)
    }

    override fun dispose() {
        stopCapture()
    }

    override fun isScreencast() = true

    private companion object {
        const val DPI = 400
    }
}
