package expo.modules.t3nativecontrols

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageDecoder
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Typeface
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URI
import java.util.UUID
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

private data class MarkedPin(val x: Double, val y: Double, val number: Int)

internal fun drawMarkedCopy(
  context: Context,
  sourceUri: String,
  pins: List<Map<String, Any>>,
  maxEdge: Double,
  maxBytes: Int
): Map<String, Any>? {
  val bitmap = decodeScaledBitmap(sourceUri, maxEdge) ?: return null
  return try {
    paintMarkedPins(bitmap, pins.mapNotNull(::parseMarkedPin))
    encodeMarkedBitmap(context, bitmap, maxBytes)
  } finally {
    bitmap.recycle()
  }
}

private fun parseMarkedPin(raw: Map<String, Any>): MarkedPin? {
  val x = (raw["x"] as? Number)?.toDouble()
  val y = (raw["y"] as? Number)?.toDouble()
  val number = (raw["number"] as? Number)?.toDouble()
  return if (x != null && y != null && number != null) {
    MarkedPin(x, y, number.roundToInt())
  } else {
    null
  }
}

private fun decodeScaledBitmap(sourceUri: String, maxEdge: Double): Bitmap? {
  val sourceFile = runCatching { File(URI(sourceUri)) }.getOrNull()?.takeIf { it.isFile }
    ?: return null
  val decoded = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
    decodeWithImageDecoder(sourceFile, maxEdge)
  } else {
    decodeLegacyBitmap(sourceFile, maxEdge)
  }
  if (decoded == null || decoded.width <= 0 || decoded.height <= 0) {
    decoded?.recycle()
    return null
  }
  return if (decoded.isMutable && decoded.config == Bitmap.Config.ARGB_8888) {
    decoded
  } else {
    decoded.copy(Bitmap.Config.ARGB_8888, true).also { decoded.recycle() }
  }
}

private fun decodeWithImageDecoder(sourceFile: File, maxEdge: Double): Bitmap? {
  if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return null
  return runCatching {
    val source = ImageDecoder.createSource(sourceFile)
    ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
      decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
      decoder.isMutableRequired = true
      val srcWidth = info.size.width
      val srcHeight = info.size.height
      val longest = max(srcWidth, max(srcHeight, 1)).toDouble()
      if (longest > maxEdge) {
        val scale = maxEdge / longest
        decoder.setTargetSize(
          max(1, (srcWidth * scale).roundToInt()),
          max(1, (srcHeight * scale).roundToInt()),
        )
      }
    }
  }.getOrNull()
}

private fun decodeLegacyBitmap(sourceFile: File, maxEdge: Double): Bitmap? {
  val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
  BitmapFactory.decodeFile(sourceFile.absolutePath, bounds)
  if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
  var sampleSize = 1
  val longestBounds = max(bounds.outWidth, bounds.outHeight).toDouble()
  while (longestBounds / (sampleSize * 2) >= maxEdge) {
    sampleSize *= 2
  }
  val options = BitmapFactory.Options().apply {
    inSampleSize = sampleSize
    inPreferredConfig = Bitmap.Config.ARGB_8888
  }
  val sampled = BitmapFactory.decodeFile(sourceFile.absolutePath, options) ?: return null
  if (sampled.width <= 0 || sampled.height <= 0) {
    sampled.recycle()
    return null
  }
  val orientation = runCatching {
    ExifInterface(sourceFile.absolutePath).getAttributeInt(
      ExifInterface.TAG_ORIENTATION,
      ExifInterface.ORIENTATION_NORMAL,
    )
  }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
  val matrix = exifMatrix(orientation)
  val longest = max(sampled.width, max(sampled.height, 1)).toDouble()
  val scale = min(1.0, maxEdge / longest).toFloat()
  if (scale < 1f) matrix.postScale(scale, scale)
  if (matrix.isIdentity) return sampled
  val transformed = runCatching {
    Bitmap.createBitmap(sampled, 0, 0, sampled.width, sampled.height, matrix, true)
  }.getOrNull()
  if (transformed != sampled) sampled.recycle()
  return transformed
}

private fun exifMatrix(orientation: Int): Matrix {
  val matrix = Matrix()
  when (orientation) {
    ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.setScale(-1f, 1f)
    ExifInterface.ORIENTATION_ROTATE_180 -> matrix.setRotate(180f)
    ExifInterface.ORIENTATION_FLIP_VERTICAL -> {
      matrix.setRotate(180f)
      matrix.postScale(-1f, 1f)
    }
    ExifInterface.ORIENTATION_TRANSPOSE -> {
      matrix.setRotate(90f)
      matrix.postScale(-1f, 1f)
    }
    ExifInterface.ORIENTATION_ROTATE_90 -> matrix.setRotate(90f)
    ExifInterface.ORIENTATION_TRANSVERSE -> {
      matrix.setRotate(-90f)
      matrix.postScale(-1f, 1f)
    }
    ExifInterface.ORIENTATION_ROTATE_270 -> matrix.setRotate(270f)
  }
  return matrix
}

private fun paintMarkedPins(bitmap: Bitmap, pins: List<MarkedPin>) {
  val canvas = Canvas(bitmap)
  val radius = max(12f, (min(bitmap.width, bitmap.height) * 0.018f).roundToInt().toFloat())
  val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
    color = Color.rgb(225, 29, 72)
  }
  val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    color = Color.WHITE
    strokeWidth = max(2f, radius / 6f)
  }
  val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.WHITE
    textSize = (radius * 1.1f).roundToInt().toFloat()
    typeface = Typeface.DEFAULT_BOLD
    textAlign = Paint.Align.CENTER
  }
  val metrics = textPaint.fontMetrics
  val baselineOffset = -(metrics.ascent + metrics.descent) / 2f
  for (pin in pins) {
    val cx = (pin.x * bitmap.width).toFloat()
    val cy = (pin.y * bitmap.height).toFloat()
    canvas.drawCircle(cx, cy, radius, fillPaint)
    canvas.drawCircle(cx, cy, radius, strokePaint)
    canvas.drawText(pin.number.toString(), cx, cy + baselineOffset, textPaint)
  }
}

private fun encodeMarkedBitmap(
  context: Context,
  bitmap: Bitmap,
  maxBytes: Int
): Map<String, Any>? {
  val stream = ByteArrayOutputStream()
  val pngOk = bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)
  var bytes = stream.toByteArray()
  var mimeType = "image/png"
  var ext = "png"
  if (!pngOk || bytes.isEmpty() || bytes.size > maxBytes) {
    stream.reset()
    val jpegOk = bitmap.compress(Bitmap.CompressFormat.JPEG, 85, stream)
    if (!jpegOk) return null
    bytes = stream.toByteArray()
    mimeType = "image/jpeg"
    ext = "jpg"
  }
  if (bytes.isEmpty() || bytes.size > maxBytes) return null
  val outFile = File(context.cacheDir, "t3-marked-${UUID.randomUUID()}.$ext")
  outFile.writeBytes(bytes)
  return mapOf(
    "uri" to Uri.fromFile(outFile).toString(),
    "mimeType" to mimeType,
    "bytes" to bytes.size
  )
}
