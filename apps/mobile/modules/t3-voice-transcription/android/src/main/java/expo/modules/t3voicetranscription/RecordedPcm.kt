package expo.modules.t3voicetranscription

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import java.io.Closeable
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout

internal suspend fun <T> withRecordedPcm(
  context: Context,
  uri: String,
  transcribe: suspend (File) -> T
): T {
  val pcm = File.createTempFile("dictation-", ".pcm", context.cacheDir)
  try {
    try {
      decodeRecording(context, Uri.parse(uri), pcm)
    } catch (_: TimeoutCancellationException) {
      throw VoiceTranscriptionException(
        "incomplete-audio",
        "Audio decoding did not finish the recording. Retry dictation."
      )
    }
    requireCompleteAudio(pcm.length() > 0 && pcm.length() % 2 == 0L) {
      "The recording did not contain complete audio samples."
    }
    return transcribe(pcm)
  } finally {
    pcm.delete()
  }
}

private suspend fun decodeRecording(context: Context, uri: Uri, output: File) {
  if (tryDecodeWav(context, uri, output)) return
  val extractor = MediaExtractor()
  Closeable { extractor.release() }.use {
    extractor.setDataSource(context, uri, null)
    val track = (0 until extractor.trackCount).firstOrNull {
      extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
    } ?: throw VoiceTranscriptionException("incomplete-audio", "The recording has no audio track.")
    extractor.selectTrack(track)
    val format = extractor.getTrackFormat(track)
    // Decoding runs far faster than real time, so a long recording earns its own length on top.
    val durationMillis = if (format.containsKey(MediaFormat.KEY_DURATION)) {
      format.getLong(MediaFormat.KEY_DURATION) / 1000
    } else {
      0L
    }
    withTimeout(30000 + durationMillis) { decodeTrack(extractor, format, output) }
  }
}

private fun openRecordingStream(context: Context, uri: Uri): InputStream? {
  if (uri.scheme == "file") {
    val path = uri.path ?: return null
    return File(path).inputStream()
  }
  return context.contentResolver.openInputStream(uri)
}

private fun readExactBytes(input: InputStream, target: ByteArray, length: Int = target.size): Boolean {
  var offset = 0
  while (offset < length) {
    val count = input.read(target, offset, length - offset)
    if (count < 0) return false
    offset += count
  }
  return true
}

private fun skipExactBytes(input: InputStream, count: Long): Boolean {
  var remaining = count
  val scratch = ByteArray(4096)
  while (remaining > 0L) {
    val read = input.read(scratch, 0, minOf(remaining, scratch.size.toLong()).toInt())
    if (read < 0) return false
    remaining -= read
  }
  return true
}

private suspend fun tryDecodeWav(context: Context, uri: Uri, output: File): Boolean {
  val input = openRecordingStream(context, uri) ?: return false
  input.buffered().use { stream ->
    val header = ByteArray(12)
    if (!readExactBytes(stream, header)) return false
    if (
      header[0] != 'R'.code.toByte() ||
      header[1] != 'I'.code.toByte() ||
      header[2] != 'F'.code.toByte() ||
      header[3] != 'F'.code.toByte() ||
      header[8] != 'W'.code.toByte() ||
      header[9] != 'A'.code.toByte() ||
      header[10] != 'V'.code.toByte() ||
      header[11] != 'E'.code.toByte()
    ) {
      return false
    }
    var sampleRate = 0
    var channels = 0
    var bitsPerSample = 0
    val chunkHeader = ByteArray(8)
    while (readExactBytes(stream, chunkHeader)) {
      currentCoroutineContext().ensureActive()
      val id = String(chunkHeader, 0, 4, Charsets.US_ASCII)
      val size = ByteBuffer.wrap(chunkHeader, 4, 4).order(ByteOrder.LITTLE_ENDIAN).int.toLong() and 0xFFFF_FFFFL
      when (id) {
        "fmt " -> {
          requireCompleteAudio(size >= 16L) { "The recording has an invalid WAV format chunk." }
          val fmt = ByteArray(16)
          requireCompleteAudio(readExactBytes(stream, fmt)) {
            "The recording ended inside its WAV format chunk."
          }
          val parsed = ByteBuffer.wrap(fmt).order(ByteOrder.LITTLE_ENDIAN)
          val audioFormat = parsed.short.toInt() and 0xFFFF
          if (audioFormat != 1) return false
          channels = parsed.short.toInt() and 0xFFFF
          sampleRate = parsed.int
          parsed.int
          parsed.short
          bitsPerSample = parsed.short.toInt() and 0xFFFF
          requireCompleteAudio(channels > 0 && sampleRate > 0 && bitsPerSample == 16) {
            "The recording did not provide 16-bit PCM audio."
          }
          val extra = (size - 16L) + (size and 1L)
          if (extra > 0L) {
            requireCompleteAudio(skipExactBytes(stream, extra)) {
              "The recording ended inside its WAV format chunk."
            }
          }
        }
        "data" -> {
          requireCompleteAudio(sampleRate > 0 && channels > 0 && bitsPerSample == 16) {
            "The recording has no WAV format chunk."
          }
          val frameSize = channels * 2
          requireCompleteAudio(size % frameSize == 0L) {
            "The recording did not contain complete audio samples."
          }
          output.outputStream().buffered().use { out ->
            createConverter(Triple(sampleRate, channels, AudioFormat.ENCODING_PCM_16BIT), out).use { converter ->
              val bufferSize = (8192 / frameSize).coerceAtLeast(1) * frameSize
              val buffer = ByteArray(bufferSize)
              var remaining = size
              while (remaining > 0L) {
                currentCoroutineContext().ensureActive()
                val want = minOf(remaining, buffer.size.toLong()).toInt()
                requireCompleteAudio(readExactBytes(stream, buffer, want)) {
                  "The recording ended before reading the complete WAV audio."
                }
                val wrapped = ByteBuffer.wrap(buffer, 0, want).order(ByteOrder.LITTLE_ENDIAN)
                converter.write(wrapped)
                remaining -= want
              }
              converter.finish()
            }
          }
          return true
        }
        else -> {
          val skip = size + (size and 1L)
          if (skip > 0L && !skipExactBytes(stream, skip)) break
        }
      }
    }
    throw VoiceTranscriptionException("incomplete-audio", "The recording has no audio track.")
  }
}

private suspend fun decodeTrack(extractor: MediaExtractor, format: MediaFormat, output: File) {
  format.setInteger(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
  val decoder = MediaCodec.createDecoderByType(
    requireNotNull(format.getString(MediaFormat.KEY_MIME))
  )
  Closeable { decoder.release() }.use {
    decoder.configure(format, null, null, 0)
    decoder.start()
    Closeable { decoder.stop() }.use {
      output.outputStream().buffered().use { stream -> decodeBuffers(decoder, extractor, stream) }
    }
  }
}

private suspend fun decodeBuffers(
  decoder: MediaCodec,
  extractor: MediaExtractor,
  stream: OutputStream
) {
  var converter: RecordingPcmConverter? = null
  var decodedFormat: Triple<Int, Int, Int>? = null
  try {
    var inputEnded = false
    var outputEnded = false
    val info = MediaCodec.BufferInfo()
    while (!outputEnded) {
      currentCoroutineContext().ensureActive()
      if (!inputEnded) inputEnded = queueDecoderInput(decoder, extractor)
      val index = decoder.dequeueOutputBuffer(info, 10000)
      when {
        index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
          val next = pcmFormat(decoder.outputFormat, decodedFormat)
          decodedFormat = next
          converter = converter ?: createConverter(next, stream)
        }
        index >= 0 -> {
          consumeDecodedBuffer(decoder, index, info, requireNotNull(converter))
          outputEnded = info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0
        }
      }
    }
    requireCompleteAudio(inputEnded) {
      "Audio decoding ended before reading the complete recording."
    }
    converter?.finish()
  } finally {
    converter?.close()
  }
}

private fun pcmFormat(
  format: MediaFormat,
  previous: Triple<Int, Int, Int>?
): Triple<Int, Int, Int> {
  val encoding = if (format.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
    format.getInteger(MediaFormat.KEY_PCM_ENCODING)
  } else {
    AudioFormat.ENCODING_PCM_16BIT
  }
  requireCompleteAudio(encoding == AudioFormat.ENCODING_PCM_16BIT) {
    "The decoder did not provide 16-bit audio."
  }
  val next = Triple(
    format.getInteger(MediaFormat.KEY_SAMPLE_RATE),
    format.getInteger(MediaFormat.KEY_CHANNEL_COUNT),
    encoding
  )
  requireCompleteAudio(previous == null || previous == next) {
    "The recording changed audio format while decoding."
  }
  return next
}

private fun createConverter(
  format: Triple<Int, Int, Int>,
  stream: OutputStream
): RecordingPcmConverter {
  val bytes = ByteArray(8192)
  return RecordingPcmConverter(format.first, format.second) { buffer ->
    while (buffer.hasRemaining()) {
      val count = minOf(buffer.remaining(), bytes.size)
      buffer.get(bytes, 0, count)
      stream.write(bytes, 0, count)
    }
  }
}

private fun queueDecoderInput(decoder: MediaCodec, extractor: MediaExtractor): Boolean {
  val index = decoder.dequeueInputBuffer(10000)
  if (index < 0) return false
  val buffer = requireNotNull(decoder.getInputBuffer(index))
  val count = extractor.readSampleData(buffer, 0)
  return if (count < 0) {
    decoder.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
    true
  } else {
    decoder.queueInputBuffer(index, 0, count, extractor.sampleTime, 0)
    extractor.advance()
    false
  }
}

private fun consumeDecodedBuffer(
  decoder: MediaCodec,
  index: Int,
  info: MediaCodec.BufferInfo,
  converter: RecordingPcmConverter
) {
  try {
    if (info.size <= 0 || info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) return
    val buffer = requireNotNull(decoder.getOutputBuffer(index))
    buffer.position(info.offset)
    buffer.limit(info.offset + info.size)
    buffer.order(ByteOrder.nativeOrder())
    converter.write(buffer)
  } finally {
    decoder.releaseOutputBuffer(index, false)
  }
}
