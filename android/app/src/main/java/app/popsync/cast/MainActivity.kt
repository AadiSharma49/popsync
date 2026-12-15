package app.popsync.cast

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.util.UUID

class MainActivity : Activity() {
    private companion object {
        const val REQ_PERMS = 1
        const val REQ_CAPTURE = 2
        val BG = Color.parseColor("#0e0e12")
        val CARD = Color.parseColor("#1a1a22")
        val TEXT = Color.parseColor("#f2f2f5")
        val MUTED = Color.parseColor("#9a9aa8")
        val ACCENT = Color.parseColor("#7663ff")
    }

    private lateinit var server: EditText
    private lateinit var nameField: EditText
    private lateinit var codeField: EditText
    private lateinit var status: TextView
    private lateinit var roomCode: TextView
    private lateinit var mainBtn: Button
    private lateinit var inviteBtn: Button

    private val prefs by lazy { getSharedPreferences("popsync", Context.MODE_PRIVATE) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = BG
        window.navigationBarColor = BG
        buildUi()
        server.setText(prefs.getString("server", ""))
        nameField.setText(prefs.getString("name", ""))
    }

    override fun onResume() {
        super.onResume()
        CastState.listener = { render() }
        render()
    }

    override fun onPause() {
        CastState.listener = null
        super.onPause()
    }

    // ---------------------------------------------------------------- UI

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun rounded(color: Int, radius: Int = 14) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
    }

    private fun label(text: String) = TextView(this).apply {
        this.text = text
        setTextColor(MUTED)
        textSize = 12f
        setPadding(dp(2), dp(14), 0, dp(6))
    }

    private fun field(hint: String, type: Int = InputType.TYPE_CLASS_TEXT) = EditText(this).apply {
        this.hint = hint
        inputType = type
        setTextColor(TEXT)
        setHintTextColor(Color.parseColor("#5c5c6a"))
        textSize = 16f
        background = rounded(CARD)
        setPadding(dp(14), dp(13), dp(14), dp(13))
        isSingleLine = true
    }

    private fun button(text: String, fill: Int) = Button(this).apply {
        this.text = text
        isAllCaps = false
        setTextColor(Color.WHITE)
        textSize = 16f
        typeface = Typeface.DEFAULT_BOLD
        background = rounded(fill, 14)
        stateListAnimator = null
        setPadding(dp(16), dp(14), dp(16), dp(14))
    }

    private fun buildUi() {
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(22), dp(40), dp(22), dp(30))
        }
        col.addView(TextView(this).apply {
            text = "Popsync Cast"
            setTextColor(TEXT)
            textSize = 28f
            typeface = Typeface.DEFAULT_BOLD
        })
        col.addView(TextView(this).apply {
            text = "Pick any app on this phone and everyone in your room watches it in Popsync, with sound. They don't open the app themselves."
            setTextColor(MUTED)
            textSize = 14f
            setPadding(0, dp(8), 0, dp(10))
        })

        col.addView(label("POPSYNC SERVER"))
        server = field("http://192.168.1.10:3000 or your https link", InputType.TYPE_TEXT_VARIATION_URI)
        col.addView(server)

        col.addView(label("YOUR NAME"))
        nameField = field("Aaditya", InputType.TYPE_TEXT_FLAG_CAP_WORDS)
        col.addView(nameField)

        col.addView(label("ROOM CODE (LEAVE EMPTY TO CREATE A NEW ROOM)"))
        codeField = field("e.g. K7QX2M", InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS)
        col.addView(codeField)

        mainBtn = button("Start sharing", ACCENT).apply {
            setOnClickListener { onMainClick() }
        }
        col.addView(mainBtn, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(22) })

        roomCode = TextView(this).apply {
            setTextColor(TEXT)
            textSize = 34f
            typeface = Typeface.MONOSPACE
            gravity = Gravity.CENTER
            letterSpacing = 0.12f
            setPadding(0, dp(22), 0, dp(2))
        }
        col.addView(roomCode)

        status = TextView(this).apply {
            setTextColor(MUTED)
            textSize = 14f
            gravity = Gravity.CENTER
            setPadding(0, dp(6), 0, dp(10))
        }
        col.addView(status)

        inviteBtn = button("Send invite link", CARD).apply {
            setOnClickListener { sendInvite() }
        }
        col.addView(inviteBtn, LinearLayout.LayoutParams(-1, -2))

        col.addView(TextView(this).apply {
            text = "On Android 14 and newer, choose \"A single app\" in the system box so only that app is shared. " +
                "Apps with copy protection (many paid streaming apps) show a black picture; that is Android, not Popsync."
            setTextColor(MUTED)
            textSize = 12f
            setPadding(0, dp(22), 0, 0)
        })

        setContentView(ScrollView(this).apply {
            setBackgroundColor(BG)
            isFillViewport = true
            addView(col)
        })
    }

    private fun render() {
        val running = CastState.running
        mainBtn.text = if (running) "Stop sharing" else "Start sharing"
        mainBtn.background = rounded(if (running) Color.parseColor("#d9453d") else ACCENT, 14)
        for (f in listOf(server, nameField, codeField)) f.isEnabled = !running
        val c = CastState.code
        roomCode.text = if (running && !c.isNullOrEmpty()) c else ""
        roomCode.visibility = if (roomCode.text.isEmpty()) View.GONE else View.VISIBLE
        inviteBtn.visibility = if (running && !c.isNullOrEmpty()) View.VISIBLE else View.GONE
        val extra = if (running && CastState.viewers > 0) "  ·  ${CastState.viewers} watching" else ""
        status.text = CastState.status + extra
    }

    // ---------------------------------------------------------------- actions

    private fun onMainClick() {
        if (CastState.running) {
            startService(Intent(this, CastService::class.java).setAction(CastService.ACTION_STOP))
            return
        }
        if (server.text.toString().isBlank()) {
            Toast.makeText(this, "Enter the Popsync server address first", Toast.LENGTH_SHORT).show()
            return
        }
        prefs.edit()
            .putString("server", server.text.toString().trim())
            .putString("name", nameField.text.toString().trim())
            .apply()

        val needed = mutableListOf(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33) needed.add(Manifest.permission.POST_NOTIFICATIONS)
        val missing = needed.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isNotEmpty()) {
            requestPermissions(missing.toTypedArray(), REQ_PERMS)
        } else {
            askCapture()
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_PERMS) return
        val audioIdx = permissions.indexOf(Manifest.permission.RECORD_AUDIO)
        if (audioIdx >= 0 && grantResults[audioIdx] != PackageManager.PERMISSION_GRANTED) {
            Toast.makeText(this, "Sound sharing needs the microphone permission (we never record the mic)", Toast.LENGTH_LONG).show()
            return
        }
        askCapture()
    }

    private fun askCapture() {
        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        @Suppress("DEPRECATION")
        startActivityForResult(mpm.createScreenCaptureIntent(), REQ_CAPTURE)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_CAPTURE) return
        if (resultCode != RESULT_OK || data == null) {
            CastState.update(status = "Cancelled")
            return
        }
        var id = prefs.getString("clientId", null)
        if (id == null) {
            id = UUID.randomUUID().toString()
            prefs.edit().putString("clientId", id).apply()
        }
        val intent = Intent(this, CastService::class.java)
            .putExtra(CastService.EXTRA_RESULT_CODE, resultCode)
            .putExtra(CastService.EXTRA_DATA, data)
            .putExtra(CastService.EXTRA_SERVER, server.text.toString())
            .putExtra(CastService.EXTRA_NAME, nameField.text.toString())
            .putExtra(CastService.EXTRA_CODE, codeField.text.toString())
            .putExtra(CastService.EXTRA_CLIENT_ID, id)
        startForegroundService(intent)
        CastState.update(status = "Connecting…")
    }

    private fun sendInvite() {
        val c = CastState.code ?: return
        val link = "${CastState.server}/join/$c"
        val send = Intent(Intent.ACTION_SEND).setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, "Watch with me on Popsync. Room $c: $link")
        startActivity(Intent.createChooser(send, "Send invite"))
    }
}
