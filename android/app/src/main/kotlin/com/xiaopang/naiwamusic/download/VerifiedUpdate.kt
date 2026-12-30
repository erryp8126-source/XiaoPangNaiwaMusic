package com.xiaopang.naiwamusic.download

import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.provider.MediaStore
import com.xiaopang.naiwamusic.server.SafeHttpGuard
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.Proxy
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Only a fully checked update may become visible in Downloads. Never install it silently. */
internal object VerifiedUpdate {
    private const val LIMIT = 128L * 1024 * 1024
    private val busy = AtomicBoolean()
    private val digestFormat = Regex("[a-fA-F0-9]{64}")
    private val client by lazy {
        OkHttpClient.Builder()
            .dns(SafeHttpGuard.createPublicIpOnlyDns())
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false).followSslRedirects(false)
            .callTimeout(90, TimeUnit.SECONDS).build()
    }

    internal fun trustedUrl(raw: String): HttpUrl? {
        if (raw.length !in 1..8192 || raw.contains('\\')) return null
        val url = raw.toHttpUrlOrNull() ?: return null
        if (!url.isHttps || url.port != 443 || url.username.isNotEmpty() ||
            url.password.isNotEmpty() || url.fragment != null || ':' in url.host ||
            '.' !in url.host || url.host.all { it.isDigit() || it == '.' } ||
            url.host.endsWith(".local") || url.host.endsWith(".localhost")) return null
        return url
    }

    internal fun copyVerified(input: InputStream, out: OutputStream, length: Long, sha: String, limit: Long = LIMIT) {
        require(digestFormat.matches(sha) && (length == -1L || length in 1..limit))
        val digest = MessageDigest.getInstance("SHA-256")
        val bytes = ByteArray(32 * 1024)
        var size = 0L
        while (true) {
            val n = input.read(bytes)
            if (n < 0) break
            size += n
            require(size <= limit)
            digest.update(bytes, 0, n)
            out.write(bytes, 0, n)
        }
        require(size > 0 && (length < 0 || size == length))
        val expected = ByteArray(32) { sha.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
        require(MessageDigest.isEqual(expected, digest.digest()))
    }

    private fun fetch(url: HttpUrl, sha: String, file: File, redirects: Int = 3) {
        val request = Request.Builder().url(url).header("Accept-Encoding", "identity").build()
        val next = client.newCall(request).execute().use { response ->
            if (response.code == 200 && response.header("Content-Range") == null) {
                val body = requireNotNull(response.body)
                file.outputStream().use { copyVerified(body.byteStream(), it, body.contentLength(), sha) }
                return
            }
            require(redirects > 0 && response.isRedirect)
            val target = url.resolve(requireNotNull(response.header("Location"))) ?: error("Missing redirect")
            requireNotNull(trustedUrl(target.toString()))
        }
        fetch(next, sha, file, redirects - 1)
    }

    @Suppress("DEPRECATION")
    @androidx.annotation.RequiresApi(29)
    private fun publish(context: Context, file: File) {
        val pm = context.packageManager
        val flags = PackageManager.GET_SIGNING_CERTIFICATES
        val installed = pm.getPackageInfo(context.packageName, flags)
        val update = requireNotNull(pm.getPackageArchiveInfo(file.path, flags))
        require(update.packageName == context.packageName && update.longVersionCode >= installed.longVersionCode)
        val signers = requireNotNull(installed.signingInfo).apkContentsSigners.toSet()
        require(signers.isNotEmpty() && requireNotNull(update.signingInfo).apkContentsSigners.toSet() == signers)
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, "XiaoPangNaiwaMusic-${update.longVersionCode}.apk")
            put(MediaStore.MediaColumns.MIME_TYPE, "application/vnd.android.package-archive")
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = requireNotNull(resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values))
        try {
            requireNotNull(resolver.openOutputStream(uri)).use { out ->
                file.inputStream().use { check(it.copyTo(out) == file.length()) }
            }
            values.clear()
            values.put(MediaStore.MediaColumns.IS_PENDING, 0)
            check(resolver.update(uri, values, null, null) == 1)
        } catch (e: Exception) {
            resolver.delete(uri, null, null)
            throw e
        }
    }

    fun save(context: Context, raw: String, sha: String): String {
        if (Build.VERSION.SDK_INT < 29) return "unsupported"
        val url = trustedUrl(raw) ?: return "failed"
        if (!digestFormat.matches(sha) || !url.encodedPath.endsWith(".apk", true)) return "failed"
        if (!busy.compareAndSet(false, true)) return "busy"
        return try {
            val temp = File.createTempFile("verified-update-", ".apk", context.cacheDir)
            try {
                fetch(url, sha, temp)
                publish(context, temp)
                "saved"
            } finally {
                temp.delete()
            }
        } catch (_: Exception) {
            "failed"
        } finally {
            busy.set(false)
        }
    }
}
