package app.popsync.cast

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.projection.MediaProjection
import org.webrtc.audio.AudioRecordDataCallback
import java.nio.ByteBuffer

/**
 * WebRTC records the microphone on a thread and hands us each 10 ms chunk. We overwrite that
 * chunk with whatever the shared app is playing (Android 10+ audio playback capture), so the
 * "microphone" track carries the movie sound and never the real microphone.
 */
class ScreenAudio(private val projection: MediaProjection) : AudioRecordDataCallback {
    private var record: AudioRecord? = null
    private var rate = 0
    private var channels = 0

    override fun onAudioDataRecorded(
        audioFormat: Int,
        channelCount: Int,
        sampleRate: Int,
        audioBuffer: ByteBuffer,
    ) {
        val size = audioBuffer.capacity()
        val rec = ensure(channelCount, sampleRate)
        var got = 0
        if (rec != null) {
            audioBuffer.clear()
            val n = rec.read(audioBuffer, size)
            if (n > 0) got = n
        }
        // never leak the real microphone: zero whatever we didn't fill
        if (got < size) {
            for (i in got until size) audioBuffer.put(i, 0)
        }
        audioBuffer.clear()
    }

    private fun ensure(channelCount: Int, sampleRate: Int): AudioRecord? {
        if (record != null && rate == sampleRate && channels == channelCount) return record
        release()
        return try {
            val config = AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .build()
            val mask = if (channelCount >= 2) AudioFormat.CHANNEL_IN_STEREO else AudioFormat.CHANNEL_IN_MONO
            val format = AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(sampleRate)
                .setChannelMask(mask)
                .build()
            val minBuf = AudioRecord.getMinBufferSize(sampleRate, mask, AudioFormat.ENCODING_PCM_16BIT)
            val r = AudioRecord.Builder()
                .setAudioPlaybackCaptureConfig(config)
                .setAudioFormat(format)
                .setBufferSizeInBytes(maxOf(minBuf, sampleRate / 5 * 2 * channelCount.coerceAtLeast(1)))
                .build()
            r.startRecording()
            record = r
            rate = sampleRate
            channels = channelCount
            r
        } catch (e: Exception) {
            null
        }
    }

    fun release() {
        try {
            record?.stop()
            record?.release()
        } catch (_: Exception) {
        }
        record = null
    }
}
