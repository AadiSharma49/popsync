package app.popsync.cast

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.DisplayMetrics
import android.view.Display
import io.socket.client.Ack
import io.socket.client.IO
import io.socket.client.Socket
import org.json.JSONObject
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.DataChannel
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Joins (or creates) a Popsync room, captures the screen the user picked in the system dialog,
 * and streams it to every viewer over WebRTC. Speaks the same signalling as the web app:
 * viewer -> "hello", us -> sdp offer, viewer -> sdp answer, both -> ice.
 */
class CastService : Service() {
    companion object {
        const val ACTION_STOP = "app.popsync.cast.STOP"
        const val EXTRA_RESULT_CODE = "resultCode"
        const val EXTRA_DATA = "data"
        const val EXTRA_SERVER = "server"
        const val EXTRA_NAME = "name"
        const val EXTRA_CODE = "code"
        const val EXTRA_CLIENT_ID = "clientId"
        private const val CHANNEL = "cast"
        private const val NOTIF_ID = 7
        private const val FPS = 30
        private const val MAX_EDGE = 1280
        private const val MAX_BITRATE = 3_000_000
    }

    private val main = Handler(Looper.getMainLooper())

    private var socket: Socket? = null
    private var projection: MediaProjection? = null
    private var screenAudio: ScreenAudio? = null
    private var eglBase: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var helper: SurfaceTextureHelper? = null
    private var capturer: ProjectionCapturer? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var displayListener: DisplayManager.DisplayListener? = null

    private val peers = HashMap<String, Peer>()
    private var clientId = ""
    private var name = "Phone"
    private var code: String? = null
    private var sharing = false
    private var stopping = false
    private var lastW = 0
    private var lastH = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent.action == ACTION_STOP) {
            shutdown("Stopped")
            return START_NOT_STICKY
        }
        if (CastState.running) return START_NOT_STICKY

        startAsForeground("Starting…")
        CastState.update(status = "Connecting…", running = true, code = "")
        try {
            begin(intent)
        } catch (e: Exception) {
            shutdown("Could not start: ${e.message}")
        }
        return START_NOT_STICKY
    }

    // ---------------------------------------------------------------- start

    private fun begin(intent: Intent) {
        val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0)
        @Suppress("DEPRECATION")
        val data: Intent = intent.getParcelableExtra(EXTRA_DATA) ?: throw IllegalStateException("no capture permission")
        val server = normalizeUrl(intent.getStringExtra(EXTRA_SERVER) ?: "")
        name = (intent.getStringExtra(EXTRA_NAME) ?: "").ifBlank { "Phone" }
        clientId = intent.getStringExtra(EXTRA_CLIENT_ID) ?: java.util.UUID.randomUUID().toString()
        code = intent.getStringExtra(EXTRA_CODE)?.trim()?.uppercase()?.ifEmpty { null }
        CastState.server = server

        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "popsync:cast").apply { acquire(4 * 60 * 60 * 1000L) }

        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        val proj = mpm.getMediaProjection(resultCode, data)
        projection = proj
        proj.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                main.post { shutdown("Sharing stopped") }
            }
        }, main)

        initWebRtc(proj)
        connect(server)
    }

    private fun initWebRtc(proj: MediaProjection) {
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(applicationContext).createInitializationOptions(),
        )
        val egl = EglBase.create()
        eglBase = egl
        val audio = ScreenAudio(proj)
        screenAudio = audio
        val adm = JavaAudioDeviceModule.builder(this)
            .setUseHardwareAcousticEchoCanceler(false)
            .setUseHardwareNoiseSuppressor(false)
            .setAudioRecordDataCallback(audio)
            .createAudioDeviceModule()
        val f = PeerConnectionFactory.builder()
            .setAudioDeviceModule(adm)
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
            .createPeerConnectionFactory()
        factory = f

        val src = f.createVideoSource(true)
        videoSource = src
        val th = SurfaceTextureHelper.create("popsync-capture", egl.eglBaseContext)
        helper = th
        val cap = ProjectionCapturer(proj)
        capturer = cap
        cap.initialize(th, this, src.capturerObserver)
        val (w, h) = captureSize()
        lastW = w
        lastH = h
        cap.startCapture(w, h, FPS)
        videoTrack = f.createVideoTrack("popsync-v", src)

        val constraints = MediaConstraints().apply {
            for (k in listOf("googEchoCancellation", "googNoiseSuppression", "googAutoGainControl", "googHighpassFilter")) {
                mandatory.add(MediaConstraints.KeyValuePair(k, "false"))
            }
        }
        val asrc = f.createAudioSource(constraints)
        audioSource = asrc
        audioTrack = f.createAudioTrack("popsync-a", asrc)

        // follow rotation: re-size the capture when the phone goes landscape / portrait
        val dm = getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
        val l = object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) {}
            override fun onDisplayRemoved(displayId: Int) {}
            override fun onDisplayChanged(displayId: Int) {
                if (displayId != Display.DEFAULT_DISPLAY) return
                val (nw, nh) = captureSize()
                if (nw != lastW || nh != lastH) {
                    lastW = nw
                    lastH = nh
                    capturer?.changeCaptureFormat(nw, nh, FPS)
                }
            }
        }
        displayListener = l
        dm.registerDisplayListener(l, main)
    }

    private fun captureSize(): Pair<Int, Int> {
        val dm = getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
        val metrics = DisplayMetrics()
        @Suppress("DEPRECATION")
        dm.getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(metrics)
        val scale = minOf(1f, MAX_EDGE.toFloat() / max(metrics.widthPixels, metrics.heightPixels))
        fun even(v: Float) = max(16, (v / 8f).roundToInt() * 8)
        return even(metrics.widthPixels * scale) to even(metrics.heightPixels * scale)
    }

    // ---------------------------------------------------------------- room

    private fun connect(server: String) {
        val opts = IO.Options().apply {
            reconnection = true
            reconnectionDelay = 1000
            reconnectionDelayMax = 5000
        }
        val s = IO.socket(server, opts)
        socket = s
        s.on(Socket.EVENT_CONNECT) { main.post { enterRoom() } }
        s.on(Socket.EVENT_CONNECT_ERROR) {
            main.post { if (!stopping) CastState.update(status = "Can't reach the server. Retrying…") }
        }
        s.on(Socket.EVENT_DISCONNECT) {
            main.post {
                closeAllPeers()
                sharing = false
                if (!stopping) CastState.update(status = "Connection lost. Reconnecting…")
            }
        }
        s.on("rtc:signal") { args -> (args.firstOrNull() as? JSONObject)?.let { m -> main.post { onSignal(m) } } }
        s.on("room:update") { args -> (args.firstOrNull() as? JSONObject)?.let { r -> main.post { onRoom(r) } } }
        s.on("room:kicked") { main.post { shutdown("You were removed from the room") } }
        s.connect()
    }

    private fun enterRoom() {
        val s = socket ?: return
        val payload = JSONObject().put("name", name).put("clientId", clientId)
        val event = if (code == null) "room:create" else "room:join"
        if (code != null) payload.put("code", code)
        s.emit(event, payload, Ack { args ->
            main.post {
                val res = args.firstOrNull() as? JSONObject
                if (res == null || !res.optBoolean("ok")) {
                    shutdown(res?.optString("error")?.ifBlank { null } ?: "Could not join the room")
                    return@post
                }
                val c = res.getJSONObject("room").getString("code")
                code = c
                CastState.update(code = c)
                startSharing()
            }
        })
    }

    private fun startSharing() {
        val s = socket ?: return
        s.emit("screen:start", JSONObject(), Ack { args ->
            main.post {
                val res = args.firstOrNull() as? JSONObject
                if (res == null || !res.optBoolean("ok")) {
                    shutdown(res?.optString("error")?.ifBlank { null } ?: "The host did not allow sharing")
                    return@post
                }
                sharing = true
                CastState.update(status = "Sharing live. Open the app you want to show.")
                updateNotification()
            }
        })
    }

    private fun onRoom(r: JSONObject) {
        val members = r.optJSONArray("members")
        var online = 0
        if (members != null) {
            for (i in 0 until members.length()) {
                val m = members.optJSONObject(i) ?: continue
                if (m.optBoolean("online") && m.optString("id") != clientId) online++
            }
        }
        CastState.update(viewers = online)
        updateNotification()
        if (sharing) {
            val screen = r.optJSONObject("screen")
            if (screen == null || screen.optString("sharerId") != clientId) shutdown("Sharing ended")
        }
    }

    // ---------------------------------------------------------------- signalling

    private fun send(to: String, data: JSONObject) {
        socket?.emit("rtc:signal", JSONObject().put("to", to).put("data", data))
    }

    private fun onSignal(msg: JSONObject) {
        val from = msg.optString("from")
        val data = msg.optJSONObject("data") ?: return
        when (data.optString("type")) {
            "hello" -> if (sharing) offerTo(from)
            "sdp" -> {
                val sdp = data.optJSONObject("sdp") ?: return
                if (sdp.optString("type") != "answer") return
                val peer = peers[from] ?: return
                peer.pc.setRemoteDescription(object : Sdp() {
                    override fun onSetSuccess() {
                        main.post { peer.remoteSet = true; peer.flush() }
                    }
                }, SessionDescription(SessionDescription.Type.ANSWER, sdp.optString("sdp")))
            }
            "ice" -> {
                val c = data.optJSONObject("candidate") ?: return
                val line = c.optString("candidate")
                if (line.isEmpty()) return
                val peer = peers[from] ?: return
                peer.addRemote(IceCandidate(c.optString("sdpMid"), c.optInt("sdpMLineIndex"), line))
            }
        }
    }

    private fun offerTo(viewerId: String) {
        val f = factory ?: return
        closePeer(viewerId)
        val config = PeerConnection.RTCConfiguration(
            listOf(PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer()),
        ).apply { sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN }

        lateinit var peer: Peer
        val pc = f.createPeerConnection(config, object : PeerConnection.Observer {
            override fun onIceCandidate(c: IceCandidate) {
                val cand = JSONObject()
                    .put("candidate", c.sdp)
                    .put("sdpMid", c.sdpMid)
                    .put("sdpMLineIndex", c.sdpMLineIndex)
                send(viewerId, JSONObject().put("type", "ice").put("candidate", cand))
            }

            override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
                if (newState == PeerConnection.PeerConnectionState.FAILED) {
                    main.post { if (peers[viewerId] === peer) closePeer(viewerId) }
                }
            }

            override fun onSignalingChange(p0: PeerConnection.SignalingState?) {}
            override fun onIceConnectionChange(p0: PeerConnection.IceConnectionState?) {}
            override fun onIceConnectionReceivingChange(p0: Boolean) {}
            override fun onIceGatheringChange(p0: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidatesRemoved(p0: Array<out IceCandidate>?) {}
            override fun onAddStream(p0: MediaStream?) {}
            override fun onRemoveStream(p0: MediaStream?) {}
            override fun onDataChannel(p0: DataChannel?) {}
            override fun onRenegotiationNeeded() {}
            override fun onAddTrack(p0: RtpReceiver?, p1: Array<out MediaStream>?) {}
        }) ?: return
        peer = Peer(pc)
        peers[viewerId] = peer

        videoTrack?.let { t ->
            val sender = pc.addTrack(t, listOf("popsync"))
            val p = sender.parameters
            for (e in p.encodings) {
                e.maxBitrateBps = MAX_BITRATE
                e.maxFramerate = FPS
            }
            sender.parameters = p
        }
        audioTrack?.let { pc.addTrack(it, listOf("popsync")) }

        pc.createOffer(object : Sdp() {
            override fun onCreateSuccess(desc: SessionDescription) {
                pc.setLocalDescription(object : Sdp() {
                    override fun onSetSuccess() {
                        val sdp = JSONObject().put("type", "offer").put("sdp", desc.description)
                        send(viewerId, JSONObject().put("type", "sdp").put("sdp", sdp))
                    }
                }, desc)
            }
        }, MediaConstraints())
    }

    private fun closePeer(id: String) {
        peers.remove(id)?.let { runCatching { it.pc.close() } }
    }

    private fun closeAllPeers() {
        for (id in peers.keys.toList()) closePeer(id)
    }

    private class Peer(val pc: PeerConnection) {
        var remoteSet = false
        private val pending = ArrayList<IceCandidate>()
        fun addRemote(c: IceCandidate) {
            if (remoteSet) pc.addIceCandidate(c) else pending.add(c)
        }
        fun flush() {
            pending.forEach { pc.addIceCandidate(it) }
            pending.clear()
        }
    }

    private open class Sdp : SdpObserver {
        override fun onCreateSuccess(desc: SessionDescription) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(error: String?) {}
        override fun onSetFailure(error: String?) {}
    }

    // ---------------------------------------------------------------- stop

    private fun shutdown(reason: String) {
        if (stopping) return
        stopping = true
        val s = socket
        if (s != null && s.connected()) {
            if (sharing) s.emit("screen:stop")
            s.emit("room:leave")
        }
        main.postDelayed({
            runCatching { s?.disconnect(); s?.off() }
        }, 300)
        socket = null
        sharing = false
        closeAllPeers()
        displayListener?.let { l ->
            (getSystemService(Context.DISPLAY_SERVICE) as DisplayManager).unregisterDisplayListener(l)
        }
        displayListener = null
        runCatching { capturer?.stopCapture() }
        runCatching { helper?.dispose() }
        screenAudio?.release()
        videoTrack?.dispose()
        audioTrack?.dispose()
        videoSource?.dispose()
        audioSource?.dispose()
        runCatching { factory?.dispose() }
        runCatching { eglBase?.release() }
        runCatching { projection?.stop() }
        wakeLock?.let { if (it.isHeld) it.release() }
        CastState.update(status = reason, running = false)
        CastState.reset()
        CastState.update(status = reason)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        if (!stopping) shutdown("Stopped")
        super.onDestroy()
    }

    // ---------------------------------------------------------------- notification

    private fun startAsForeground(text: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Sharing", NotificationManager.IMPORTANCE_LOW))
        startForeground(NOTIF_ID, buildNotification(text), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
    }

    private fun updateNotification() {
        val c = CastState.code ?: return
        val text = "Room $c · ${CastState.viewers} watching"
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIF_ID, buildNotification(text))
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this, 1, Intent(this, CastService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle("Popsync Cast is sharing your screen")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, "Stop", stop).build())
            .build()
    }

    private fun normalizeUrl(raw: String): String {
        var u = raw.trim().trimEnd('/')
        if (!u.startsWith("http://") && !u.startsWith("https://")) u = "http://$u"
        return u
    }
}
