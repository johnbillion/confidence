package com.johnbillion.confidence.qr

import android.content.Context
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.johnbillion.confidence.ui.QrScanner
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.concurrent.Executors
import kotlin.math.max

/** Scans with CameraX and ZXing, on the phone. Needs the camera permission. */
object CameraQrScanner : QrScanner {
    override val needsCameraPermission = true

    @Composable
    override fun Camera(onText: (String) -> Unit, modifier: Modifier) {
        val context = LocalContext.current
        val lifecycle = LocalLifecycleOwner.current
        val callback = rememberUpdatedState(onText)
        val preview = remember { PreviewView(context) }
        DisposableEffect(lifecycle) {
            val analyzer = Executors.newSingleThreadExecutor()
            val main = ContextCompat.getMainExecutor(context)
            var last: String? = null
            val future = ProcessCameraProvider.getInstance(context)
            future.addListener({
                val provider = future.get()
                val previewCase = Preview.Builder().build().also { it.surfaceProvider = preview.surfaceProvider }
                val analysis = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
                analysis.setAnalyzer(analyzer) { image ->
                    image.use {
                        val plane = it.planes[0]
                        val bytes = ByteArray(plane.buffer.remaining()).also { b -> plane.buffer.get(b) }
                        val text = QrDecode.fromLuminance(bytes, plane.rowStride, it.width, it.height)
                        // The same code is seen many times a second; report each one once.
                        if (text != null && text != last) {
                            last = text
                            main.execute { callback.value(text) }
                        }
                    }
                }
                provider.unbindAll()
                provider.bindToLifecycle(lifecycle, CameraSelector.DEFAULT_BACK_CAMERA, previewCase, analysis)
            }, main)
            onDispose {
                if (future.isDone) future.get().unbindAll()
                analyzer.shutdown()
            }
        }
        AndroidView({ preview }, modifier)
    }

    override suspend fun decodeImage(context: Context, uri: Uri): String? = withContext(Dispatchers.IO) {
        runCatching {
            val bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(context.contentResolver, uri)) { decoder, info, _ ->
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                val longest = max(info.size.width, info.size.height)
                if (longest > MAX_SIDE) decoder.setTargetSampleSize((longest + MAX_SIDE - 1) / MAX_SIDE)
            }
            decode(bitmap)
        }.getOrNull()
    }

    private fun decode(bitmap: Bitmap): String? {
        val pixels = IntArray(bitmap.width * bitmap.height)
        bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
        return QrDecode.fromArgb(bitmap.width, bitmap.height, pixels)
    }

    private const val MAX_SIDE = 2000
}
