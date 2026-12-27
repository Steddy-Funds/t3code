package expo.modules.t3voicetranscription

import android.content.Context
import android.media.AudioRecord
import android.net.Uri
import android.os.ParcelFileDescriptor
import com.facebook.react.bridge.BridgeReactContext
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.ModulesProvider
import expo.modules.kotlin.modules.Module
import java.io.File
import java.lang.ref.WeakReference
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [31])
class LiveVoiceRecorderTest {
  private class Source(
    private val failStart: Boolean = false,
    private val failStop: Boolean = false
  ) : PcmCaptureSource {
    override val capacityBytes = 32000
    val chunks = Channel<ByteArray>(Channel.UNLIMITED)
    val reading = Channel<Unit>(Channel.UNLIMITED)

    override fun start() {
      check(!failStart) { "The microphone could not start." }
    }

    override suspend fun read(buffer: ByteArray, blocking: Boolean): Int {
      reading.send(Unit)
      val chunk = if (blocking) chunks.receive() else chunks.tryReceive().getOrNull() ?: return 0
      chunk.copyInto(buffer)
      return chunk.size
    }

    override fun stop() {
      check(!failStop) { "The microphone could not stop." }
    }

    override fun release() = Unit
  }

  @Test fun preparingAgainReleasesTheUnusedMicrophone() = runTest {
    withAppContext { context, appContext ->
      val recorder = LiveVoiceRecorder(context, appContext, this) {}
      try {
        recorder.prepare()
        val previous = ReflectionHelpers.getField<AudioRecord>(recorder, "audio")
        assertEquals(AudioRecord.STATE_INITIALIZED, previous.state)
        recorder.prepare()
        assertEquals(AudioRecord.STATE_UNINITIALIZED, previous.state)
      } finally {
        recorder.sharedObjectDidRelease()
      }
    }
  }

  @Test fun stoppingBeforeInferencePreservesQueuedAudioAndClosesUnusedPipes() = runTest {
    withAppContext { context, appContext ->
      for (phase in listOf("prepared", "recording", "draining", "prepared-failure")) {
        val started = phase == "recording" || phase == "draining"
        val source = Source(failStop = phase == "prepared-failure")
        val pipe = PcmPipe.open()
        val reader = ReflectionHelpers.getField<ParcelFileDescriptor.AutoCloseInputStream>(
          pipe,
          "reader"
        )
        val file = File.createTempFile("recorder-stop-test-", ".wav")
        val capture = LivePcmCapture(source, file, pipe, testScheduler.timeSource)
        val recorder = LiveVoiceRecorder(context, appContext, this) {}
        ReflectionHelpers.setField(recorder, "capture", capture)
        ReflectionHelpers.setField(recorder, "pipe", pipe)
        try {
          assertTrue(reader.fd.valid())
          if (started) {
            capture.start(this, 300.0) {}
            source.reading.receive()
            source.chunks.send(ByteArray(3200))
            source.reading.receive()
            val stopped = async(start = CoroutineStart.UNDISPATCHED) {
              if (phase == "draining") capture.stop() else recorder.stop()
            }
            source.chunks.send(byteArrayOf(1, 2))
            stopped.await()
            if (phase == "draining") recorder.stop()
            assertFalse(capture.isFinished)
          } else {
            assertEquals(phase == "prepared-failure", runCatching { recorder.stop() }.isFailure)
          }
          assertEquals(started, reader.fd.valid())
        } finally {
          capture.cancel()
          recorder.sharedObjectDidRelease()
          file.delete()
        }
      }
    }
  }

  @Test fun liveCaptureWritesWavThatRetryDecodingReadsBack() = runTest {
    withAppContext { context, appContext ->
      val recorder = LiveVoiceRecorder(context, appContext, this) {}
      try {
        recorder.prepare()
        assertTrue(recorder.uri?.endsWith(".wav") == true)
      } finally {
        recorder.sharedObjectDidRelease()
      }

      val source = Source()
      val pipe = PcmPipe.open()
      val file = File.createTempFile("recorder-wav-retry-", ".wav", context.cacheDir)
      val first = ByteArray(3200) { (it % 251).toByte() }
      val tail = byteArrayOf(11, 22, 33, 44, 55, 66)
      val capture = LivePcmCapture(source, file, pipe, testScheduler.timeSource)
      try {
        capture.start(this, 300.0) {}
        source.reading.receive()
        source.chunks.send(first)
        source.reading.receive()
        val stopped = async(start = CoroutineStart.UNDISPATCHED) { capture.stop() }
        source.chunks.send(tail)
        stopped.await()

        val decoded = withRecordedPcm(context, Uri.fromFile(file).toString()) { pcm ->
          pcm.readBytes()
        }
        assertArrayEquals(first + tail, decoded)
      } finally {
        capture.cancel()
        pipe.close()
        file.delete()
      }
    }
  }

  @Test fun failingBeforeAnySamplesLeavesEmptyFileAndOmitsUrlFromStatus() = runTest {
    withAppContext { context, appContext ->
      val source = Source(failStart = true)
      val pipe = PcmPipe.open()
      val file = File.createTempFile("recorder-empty-start-", ".wav", context.cacheDir)
      val capture = LivePcmCapture(source, file, pipe, testScheduler.timeSource)
      val recorder = LiveVoiceRecorder(context, appContext, this) {}
      ReflectionHelpers.setField(recorder, "capture", capture)
      ReflectionHelpers.setField(recorder, "pipe", pipe)
      try {
        recorder.record()
        capture.awaitMicrophoneStopped()
        assertEquals(0L, capture.bytes)
        assertEquals(0L, file.length())
        assertTrue(runCatching { capture.awaitFinished() }.isFailure)
      } finally {
        capture.cancel()
        recorder.sharedObjectDidRelease()
        file.delete()
      }
    }
  }

  private suspend fun withAppContext(block: suspend (Context, AppContext) -> Unit) {
    val context = RuntimeEnvironment.getApplication()
    val reactContext = BridgeReactContext(context)
    val appContext = AppContext(
      object : ModulesProvider {
        override fun getModulesMap() = emptyMap<Class<out Module>, String?>()
      },
      expo.modules.core.ModuleRegistry(emptyList(), emptyList()),
      WeakReference(reactContext)
    )
    try {
      block(context, appContext)
    } finally {
      appContext.javaClass.declaredMethods.first {
        it.name.startsWith("onDestroy") && it.parameterCount == 0
      }
        .invoke(appContext)
      reactContext.destroy()
    }
  }
}
