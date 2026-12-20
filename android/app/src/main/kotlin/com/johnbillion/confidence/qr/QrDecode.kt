package com.johnbillion.confidence.qr

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer

/** Finds a QR code in pixels with ZXing. No Android classes, so it runs in unit tests. */
object QrDecode {
    private val hints = mapOf(
        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
        DecodeHintType.TRY_HARDER to true,
        // A code shown in a terminal with a light background comes out light on dark.
        DecodeHintType.ALSO_INVERTED to true,
    )

    /** ARGB pixels, as from `Bitmap.getPixels` or `BufferedImage.getRGB`. */
    fun fromArgb(width: Int, height: Int, pixels: IntArray): String? = decode(RGBLuminanceSource(width, height, pixels))

    /** The Y plane of a camera frame. `rowStride` may be wider than the image. */
    fun fromLuminance(data: ByteArray, rowStride: Int, width: Int, height: Int): String? =
        decode(PlanarYUVLuminanceSource(data, rowStride, height, 0, 0, width, height, false))

    private fun decode(source: LuminanceSource): String? = try {
        MultiFormatReader().decode(BinaryBitmap(HybridBinarizer(source)), hints).text
    } catch (_: NotFoundException) {
        null
    } catch (_: ReaderException) {
        null
    }
}
