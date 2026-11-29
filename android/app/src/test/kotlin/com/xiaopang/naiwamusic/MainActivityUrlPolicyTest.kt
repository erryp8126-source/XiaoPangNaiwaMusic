package com.xiaopang.naiwamusic

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MainActivityUrlPolicyTest {
    @Test
    fun internalWebViewPolicyAllowsOnlyHttpsAppAssetsWithoutUserInfoOrAuthorityConfusion() {
        assertTrue(MainActivity.isAllowedInternalWebViewUrl("https://appassets.androidplatform.net/assets/www/index.html?v=10100"))
        assertTrue(MainActivity.isAllowedInternalWebViewUrl("https://appassets.androidplatform.net:443/assets/www/index.html"))
        assertTrue(MainActivity.isAllowedInternalWebViewUrl("https://appassets.androidplatform.net/"))

        assertFalse(MainActivity.isAllowedInternalWebViewUrl("http://127.0.0.1:80@attacker.example/exploit.html"))
        assertFalse(MainActivity.isAllowedInternalWebViewUrl("http://127.0.0.1:30488/song/url"))
        assertFalse(MainActivity.isAllowedInternalWebViewUrl("http://appassets.androidplatform.net/assets/www/index.html"))
        assertFalse(MainActivity.isAllowedInternalWebViewUrl("https://appassets.androidplatform.net@attacker.example/assets/index.html"))
        assertFalse(MainActivity.isAllowedInternalWebViewUrl("https://user:pass@appassets.androidplatform.net/assets/www/index.html"))
        assertFalse(MainActivity.isAllowedInternalWebViewUrl("https://appassets.androidplatform.net.attacker.example/assets/www/index.html"))
        assertFalse(MainActivity.isAllowedInternalWebViewUrl("https://appassets.androidplatform.net\\@attacker.example/"))
        assertFalse(MainActivity.isAllowedInternalWebViewUrl("https://appassets.androidplatform.net:8443/assets/www/index.html"))
        assertFalse(MainActivity.isAllowedInternalWebViewUrl("javascript:alert(1)"))
        assertFalse(MainActivity.isAllowedInternalWebViewUrl(""))
        assertFalse(MainActivity.isAllowedInternalWebViewUrl(null))
    }

    @Test
    fun externalBrowserPolicyRestrictsToHttpAndHttpsWithValidHost() {
        assertTrue(MainActivity.isAllowedExternalBrowserUrl("https://github.com/erryp8126-source/XiaoPangNaiwaMusic"))
        assertTrue(MainActivity.isAllowedExternalBrowserUrl("http://music.example.com/path?a=1"))

        assertFalse(MainActivity.isAllowedExternalBrowserUrl("javascript:alert(1)"))
        assertFalse(MainActivity.isAllowedExternalBrowserUrl("file:///etc/passwd"))
        assertFalse(MainActivity.isAllowedExternalBrowserUrl("intent://scan/#Intent;end"))
        assertFalse(MainActivity.isAllowedExternalBrowserUrl("https://host\\evil.com/"))
        assertFalse(MainActivity.isAllowedExternalBrowserUrl(""))
        assertFalse(MainActivity.isAllowedExternalBrowserUrl(null))
    }

    @Test
    fun workerCspHeaderTargetsSandboxWorkersAndWorkerFetchDestWithoutAffectingMainPage() {
        assertTrue(MainActivity.WORKER_SANDBOX_CSP.contains("script-src 'self' 'unsafe-eval' blob:"))
        assertTrue(MainActivity.WORKER_SANDBOX_CSP.contains("worker-src 'none'"))
        assertTrue(MainActivity.WORKER_SANDBOX_CSP.contains("connect-src 'none'"))
        assertTrue(
            MainActivity.workerCspHeaderFor("/assets/www/assets/lxScriptSandbox.worker-a1b2c3.js", null) ==
                MainActivity.WORKER_SANDBOX_CSP
        )
        assertTrue(
            MainActivity.workerCspHeaderFor("/assets/www/assets/worker-xyz.js", null) ==
                MainActivity.WORKER_SANDBOX_CSP
        )
        assertTrue(
            MainActivity.workerCspHeaderFor("/assets/www/assets/chunk-123.js", "worker") ==
                MainActivity.WORKER_SANDBOX_CSP
        )
        assertFalse(MainActivity.workerCspHeaderFor("/assets/www/index.html", "document") != null)
        assertFalse(MainActivity.workerCspHeaderFor("/assets/www/assets/index-123.js", "script") != null)
    }

    @Test
    fun cameraPermissionOriginGrantsVideoOnlyToInternalAppAssetsOrigin() {
        assertTrue(MainActivity.isAllowedCameraPermissionOrigin("https://appassets.androidplatform.net"))
        assertTrue(MainActivity.isAllowedCameraPermissionOrigin("https://appassets.androidplatform.net/"))
        assertFalse(MainActivity.isAllowedCameraPermissionOrigin("http://appassets.androidplatform.net"))
        assertFalse(MainActivity.isAllowedCameraPermissionOrigin("https://evil.example"))
        assertFalse(MainActivity.isAllowedCameraPermissionOrigin(null as String?))

        val filtered = MainActivity.filterCameraOnlyResources(
            arrayOf(
                "android.webkit.resource.AUDIO_CAPTURE",
                "android.webkit.resource.VIDEO_CAPTURE",
                "android.webkit.resource.PROTECTED_MEDIA_ID"
            )
        )
        assertTrue(filtered.contentEquals(arrayOf("android.webkit.resource.VIDEO_CAPTURE")))

        val audioOnly = MainActivity.filterCameraOnlyResources(arrayOf("android.webkit.resource.AUDIO_CAPTURE"))
        assertTrue(audioOnly.isEmpty())
    }
}
