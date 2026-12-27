package expo.modules.t3nativecontrols

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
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
  val decoded = sourceFile?.let { BitmapFactory.decodeFile(it.absolutePath) }
  if (decoded == null || decoded.width <= 0 || decoded.height <= 0) {
    decoded?.recycle()
    return null
  }
  val longest = max(decoded.width, max(decoded.height, 1)).toDouble()
  val scale = min(1.0, maxEdge / longest)
  val width = max(1, (decoded.width * scale).roundToInt())
  val height = max(1, (decoded.height * scale).roundToInt())
  val scaled = if (width != decoded.width || height != decoded.height) {
    Bitmap.createScaledBitmap(decoded, width, height, true).also { decoded.recycle() }
  } else {
    decoded.copy(Bitmap.Config.ARGB_8888, true).also { decoded.recycle() }
  }
  return when {
    scaled == null -> null
    scaled.isMutable && scaled.config == Bitmap.Config.ARGB_8888 -> scaled
    else -> scaled.copy(Bitmap.Config.ARGB_8888, true).also { scaled.recycle() }
  }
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
  bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)
  var bytes = stream.toByteArray()
  var mimeType = "image/png"
  var ext = "png"
  if (bytes.size > maxBytes) {
    stream.reset()
    bitmap.compress(Bitmap.CompressFormat.JPEG, 85, stream)
    bytes = stream.toByteArray()
    mimeType = "image/jpeg"
    ext = "jpg"
  }
  if (bytes.size > maxBytes) return null
  val outFile = File(context.cacheDir, "t3-marked-${UUID.randomUUID()}.$ext")
  outFile.writeBytes(bytes)
  return mapOf(
    "uri" to outFile.toURI().toString(),
    "mimeType" to mimeType,
    "bytes" to bytes.size
  )
}
