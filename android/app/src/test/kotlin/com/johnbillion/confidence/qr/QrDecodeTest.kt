package com.johnbillion.confidence.qr

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QrDecodeTest {
    private val link = "confidence://pair?v=1&url=https%3A%2F%2Fralph.taile91b83.ts.net%3A7443&name=ralph&id=srv-0123456789abcdef"
    private val white = 0xFFFFFFFF.toInt()
    private val black = 0xFF000000.toInt()

    /** Draws a module grid (`true` = dark) at [scale] pixels per module, optionally inverted. */
    private fun pixels(dark: List<BooleanArray>, scale: Int, inverted: Boolean = false): Triple<Int, Int, IntArray> {
        val size = dark.size * scale
        val out = IntArray(size * size) { i ->
            val d = dark[i / size / scale][i % size / scale]
            if (d != inverted) black else white
        }
        return Triple(size, size, out)
    }

    /**
     * `pairing-qr.txt` is the terminal output of the server's `qrText` for [link]. Each character
     * is two module rows, and blocks are light modules.
     */
    private fun serverQr(): List<BooleanArray> {
        val lines = javaClass.getResource("/pairing-qr.txt")!!.readText().trimEnd('\n').lines()
        return lines.flatMap { line ->
            listOf(
                BooleanArray(line.length) { line[it] != '█' && line[it] != '▀' },
                BooleanArray(line.length) { line[it] != '█' && line[it] != '▄' },
            )
        }.take(lines[0].length) // the last line's lower half is past the end of the code
    }

    @Test
    fun readsTheServersQrCode() {
        val (w, h, p) = pixels(serverQr(), 6)
        assertEquals(link, QrDecode.fromArgb(w, h, p))
    }

    @Test
    fun readsALightOnDarkCode() {
        val (w, h, p) = pixels(serverQr(), 6, inverted = true)
        assertEquals(link, QrDecode.fromArgb(w, h, p))
    }

    @Test
    fun readsACameraFrameWithAWideRowStride() {
        val m = QRCodeWriter().encode(link, BarcodeFormat.QR_CODE, 400, 400)
        val stride = 512
        val y = ByteArray(stride * 400) { i -> if (i % stride < 400 && m[i % stride, i / stride]) 0 else 0xFF.toByte() }
        assertEquals(link, QrDecode.fromLuminance(y, stride, 400, 400))
    }

    @Test
    fun findsNothingInABlankImage() {
        assertNull(QrDecode.fromArgb(100, 100, IntArray(100 * 100) { white }))
    }
}
