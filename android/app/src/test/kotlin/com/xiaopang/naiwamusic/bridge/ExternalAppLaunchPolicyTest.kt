package com.xiaopang.naiwamusic.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalAppLaunchPolicyTest {

    @Test
    fun bareMqqapiLaunchesMobileQqHomeOnlyWithoutImplicitScheme() {
        val pkgCalls = mutableListOf<String>()
        val implicitCalls = mutableListOf<String>()
        val toasts = mutableListOf<String>()

        val outcome = ExternalAppLaunchPolicy.dispatch(
            rawUrl = "  MQQAPI://  ",
            launchPackageHome = { pkg ->
                pkgCalls += pkg
                pkg == ExternalAppLaunchPolicy.PKG_MOBILE_QQ
            },
            launchImplicitView = { url ->
                implicitCalls += url
                true
            },
            showToast = { toasts += it }
        )

        assertEquals(ExternalAppLaunchPolicy.DispatchOutcome.LAUNCHED_PACKAGE_HOME, outcome)
        assertEquals(listOf(ExternalAppLaunchPolicy.PKG_MOBILE_QQ), pkgCalls)
        assertTrue("bare mqqapi:// must never use implicit ACTION_VIEW", implicitCalls.isEmpty())
        assertTrue("successful Mobile QQ home launch must not show fallback toast", toasts.isEmpty())
    }

    @Test
    fun bareMqqapiFailureShowsManualMobileQqGuidanceAndNeverFallsBackToImplicitOrOtherApp() {
        val pkgCalls = mutableListOf<String>()
        val implicitCalls = mutableListOf<String>()
        val toasts = mutableListOf<String>()

        val outcome = ExternalAppLaunchPolicy.dispatch(
            rawUrl = "mqqapi://",
            launchPackageHome = { pkg ->
                pkgCalls += pkg
                false
            },
            launchImplicitView = { url ->
                implicitCalls += url
                true
            },
            showToast = { toasts += it }
        )

        assertEquals(ExternalAppLaunchPolicy.DispatchOutcome.FALLBACK_TOAST_SHOWN, outcome)
        assertEquals(listOf(ExternalAppLaunchPolicy.PKG_MOBILE_QQ), pkgCalls)
        assertTrue("failed bare mqqapi:// must never try implicit scheme or store", implicitCalls.isEmpty())
        assertEquals(1, toasts.size)
        assertTrue(toasts[0].contains("手机 QQ（企鹅图标）"))
        assertTrue(toasts[0].contains("扫一扫"))
    }

    @Test
    fun otherSchemesAndDeepLinksKeepExistingBehavior() {
        // 1. Bilibili tries implicit first, falls back to tv.danmaku.bili if implicit fails
        val biliPkg = mutableListOf<String>()
        val biliImplicit = mutableListOf<String>()
        val biliToasts = mutableListOf<String>()
        val biliOutcome = ExternalAppLaunchPolicy.dispatch(
            rawUrl = "bilibili://",
            launchPackageHome = { biliPkg += it; true },
            launchImplicitView = { biliImplicit += it; false },
            showToast = { biliToasts += it }
        )
        assertEquals(ExternalAppLaunchPolicy.DispatchOutcome.LAUNCHED_PACKAGE_HOME, biliOutcome)
        assertEquals(listOf("bilibili://"), biliImplicit)
        assertEquals(listOf(ExternalAppLaunchPolicy.PKG_BILIBILI), biliPkg)
        assertTrue(biliToasts.isEmpty())

        // 2. Non-bare mqqapi deep link still uses implicit first
        val deepImplicit = mutableListOf<String>()
        val deepPkg = mutableListOf<String>()
        val deepOutcome = ExternalAppLaunchPolicy.dispatch(
            rawUrl = "mqqapi://card/show_pslcard",
            launchPackageHome = { deepPkg += it; true },
            launchImplicitView = { deepImplicit += it; true },
            showToast = {}
        )
        assertEquals(ExternalAppLaunchPolicy.DispatchOutcome.LAUNCHED_IMPLICIT, deepOutcome)
        assertEquals(listOf("mqqapi://card/show_pslcard"), deepImplicit)
        assertTrue(deepPkg.isEmpty())

        // 3. HTTPS link uses implicit view only, no package fallback or toast on failure
        val httpsPkg = mutableListOf<String>()
        val httpsToasts = mutableListOf<String>()
        val httpsOutcome = ExternalAppLaunchPolicy.dispatch(
            rawUrl = "https://example.com",
            launchPackageHome = { httpsPkg += it; true },
            launchImplicitView = { false },
            showToast = { httpsToasts += it }
        )
        assertEquals(ExternalAppLaunchPolicy.DispatchOutcome.IGNORED, httpsOutcome)
        assertTrue(httpsPkg.isEmpty())
        assertTrue(httpsToasts.isEmpty())

        // 4. Bare orpheus:// retains direct NetEase Cloud Music home launch
        val orpheusPkg = mutableListOf<String>()
        val orpheusImplicit = mutableListOf<String>()
        val orpheusOutcome = ExternalAppLaunchPolicy.dispatch(
            rawUrl = "orpheus://",
            launchPackageHome = { orpheusPkg += it; true },
            launchImplicitView = { orpheusImplicit += it; true },
            showToast = {}
        )
        assertEquals(ExternalAppLaunchPolicy.DispatchOutcome.LAUNCHED_PACKAGE_HOME, orpheusOutcome)
        assertEquals(listOf(ExternalAppLaunchPolicy.PKG_NETEASE_CLOUDMUSIC), orpheusPkg)
        assertTrue(orpheusImplicit.isEmpty())

        // 5. Disallowed schemes and empty strings are ignored
        val badPkg = mutableListOf<String>()
        val badImplicit = mutableListOf<String>()
        val badToasts = mutableListOf<String>()
        for (bad in listOf("", "   ", "javascript:alert(1)", "file:///etc/passwd", "market://details?id=com.tencent.mobileqq")) {
            val res = ExternalAppLaunchPolicy.dispatch(
                rawUrl = bad,
                launchPackageHome = { badPkg += it; true },
                launchImplicitView = { badImplicit += it; true },
                showToast = { badToasts += it }
            )
            assertEquals("scheme should be ignored: $bad", ExternalAppLaunchPolicy.DispatchOutcome.IGNORED, res)
        }
        assertTrue(badPkg.isEmpty())
        assertTrue(badImplicit.isEmpty())
        assertTrue(badToasts.isEmpty())
    }
}
