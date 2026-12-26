package com.xiaopang.naiwamusic.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class QqWebLoginActivityTest {

    @Test
    fun navigationAllowlistPermitsOfficialTencentDomainsAndBlocksUntrustedUrls() {
        assertTrue(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://y.qq.com/n/ryqq/profile"))
        assertTrue(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://xui.ptlogin2.qq.com/cgi-bin/xlogin"))
        assertTrue(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://ssl.ptlogin2.qq.com/check"))
        assertTrue(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://graph.qq.com/oauth2.0/authorize"))
        assertTrue(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://open.weixin.qq.com/connect/qrconnect"))
        assertTrue(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://t.captcha.qq.com/cap_union_new_show"))
        assertTrue(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://y.gtimg.cn/music/photo_new/cover.jpg"))

        // Reject HTTP, local schemes, userinfo spoofing, private IPs, and external domains
        assertFalse(QqWebLoginActivity.isAllowedLoginNavigationUrl("http://y.qq.com/n/ryqq/profile"))
        assertFalse(QqWebLoginActivity.isAllowedLoginNavigationUrl("file:///etc/passwd"))
        assertFalse(QqWebLoginActivity.isAllowedLoginNavigationUrl("content://media/external/audio/media/1"))
        assertFalse(QqWebLoginActivity.isAllowedLoginNavigationUrl("javascript:alert(1)"))
        assertFalse(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://127.0.0.1:30488/diagnostics/playback"))
        assertFalse(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://y.qq.com@evil.example.com/login"))
        assertFalse(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://y.qq.com.evil.example.com/"))
        assertFalse(QqWebLoginActivity.isAllowedLoginNavigationUrl("https://sj.myapp.com/download"))
        assertFalse(QqWebLoginActivity.isAllowedLoginNavigationUrl(""))
        assertFalse(QqWebLoginActivity.isAllowedLoginNavigationUrl(null))
    }

    @Test
    fun externalAppLaunchAllowlistPermitsOnlyQqAndWechatAuthAndBlocksHijacks() {
        assertTrue(QqWebLoginActivity.isAllowedAppLaunchScheme("wtloginmqq"))
        assertTrue(QqWebLoginActivity.isAllowedAppLaunchScheme("mqqapi"))
        assertTrue(QqWebLoginActivity.isAllowedAppLaunchScheme("weixin"))
        assertTrue(QqWebLoginActivity.isAllowedAppLaunchScheme("tim"))

        assertFalse(QqWebLoginActivity.isAllowedAppLaunchScheme("qqmusic"))
        assertFalse(QqWebLoginActivity.isAllowedAppLaunchScheme("market"))
        assertFalse(QqWebLoginActivity.isAllowedAppLaunchScheme("tel"))
        assertFalse(QqWebLoginActivity.isAllowedAppLaunchScheme("file"))
        assertFalse(QqWebLoginActivity.isAllowedAppLaunchScheme("javascript"))

        assertTrue(QqWebLoginActivity.isAllowedIntentPackage("com.tencent.mobileqq"))
        assertTrue(QqWebLoginActivity.isAllowedIntentPackage("com.tencent.tim"))
        assertTrue(QqWebLoginActivity.isAllowedIntentPackage("com.tencent.mm"))
        assertFalse(QqWebLoginActivity.isAllowedIntentPackage("com.tencent.qqmusic"))
        assertFalse(QqWebLoginActivity.isAllowedIntentPackage("com.android.settings"))
        assertFalse(QqWebLoginActivity.isAllowedIntentPackage(null))
    }

    @Test
    fun navigationDecisionAllowsOfficialHttpsInMainAndSubFrameAndBindsDirectAppSchemesToExactPackages() {
        // Official HTTPS stays in WebView for both main frame and login/captcha iframes
        assertEquals(
            QqWebLoginActivity.NavigationDecision.AllowInWebView,
            QqWebLoginActivity.resolveNavigationDecision("https://y.qq.com/n/ryqq/profile", isForMainFrame = true)
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.AllowInWebView,
            QqWebLoginActivity.resolveNavigationDecision("https://xui.ptlogin2.qq.com/cgi-bin/xlogin", isForMainFrame = false)
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.AllowInWebView,
            QqWebLoginActivity.resolveNavigationDecision("https://t.captcha.qq.com/cap_union_new_show", isForMainFrame = false)
        )

        // Direct schemes bind strictly to their single package on main frame only
        assertEquals(
            QqWebLoginActivity.NavigationDecision.LaunchExternalApp(
                targetPackage = "com.tencent.mobileqq",
                dataUri = "wtloginmqq://ptlogin/qlogin?p=test"
            ),
            QqWebLoginActivity.resolveNavigationDecision("WTLoginMQQ://ptlogin/qlogin?p=test", isForMainFrame = true)
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.LaunchExternalApp(
                targetPackage = "com.tencent.mobileqq",
                dataUri = "mqq://im/chat?chat_type=wpa"
            ),
            QqWebLoginActivity.resolveNavigationDecision("mqq://im/chat?chat_type=wpa", isForMainFrame = true)
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.LaunchExternalApp(
                targetPackage = "com.tencent.mobileqq",
                dataUri = "mqqapi://forward/url?version=1"
            ),
            QqWebLoginActivity.resolveNavigationDecision("mqqapi://forward/url?version=1", isForMainFrame = true)
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.LaunchExternalApp(
                targetPackage = "com.tencent.mobileqq",
                dataUri = "mqqopensdkapi://bizAgent/qm/qr?from=web"
            ),
            QqWebLoginActivity.resolveNavigationDecision("mqqopensdkapi://bizAgent/qm/qr?from=web", isForMainFrame = true)
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.LaunchExternalApp(
                targetPackage = "com.tencent.tim",
                dataUri = "tim://ptlogin/qlogin?p=test"
            ),
            QqWebLoginActivity.resolveNavigationDecision("tim://ptlogin/qlogin?p=test", isForMainFrame = true)
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.LaunchExternalApp(
                targetPackage = "com.tencent.mm",
                dataUri = "weixin://dl/business/?t=sample"
            ),
            QqWebLoginActivity.resolveNavigationDecision("weixin://dl/business/?t=sample", isForMainFrame = true)
        )

        // Subframe external app launches MUST be blocked
        assertEquals(
            QqWebLoginActivity.NavigationDecision.Block,
            QqWebLoginActivity.resolveNavigationDecision("wtloginmqq://ptlogin/qlogin?p=test", isForMainFrame = false)
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.Block,
            QqWebLoginActivity.resolveNavigationDecision("weixin://dl/business/?t=sample", isForMainFrame = false)
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.Block,
            QqWebLoginActivity.resolveNavigationDecision(
                "intent://ptlogin/qlogin?p=test#Intent;scheme=wtloginmqq;package=com.tencent.mobileqq;end",
                isForMainFrame = false
            )
        )
    }

    @Test
    fun intentUriRequiresMatchingPackageAndSchemeStripsExtrasAndBlocksSpoofingOrInvalidPayloads() {
        // Valid intent: URIs strip extras/fallback/flags/component and return only clean package + dataUri
        assertEquals(
            QqWebLoginActivity.NavigationDecision.LaunchExternalApp(
                targetPackage = "com.tencent.mobileqq",
                dataUri = "wtloginmqq://ptlogin/qlogin?p=1"
            ),
            QqWebLoginActivity.resolveNavigationDecision(
                "intent://ptlogin/qlogin?p=1#Intent;scheme=wtloginmqq;package=com.tencent.mobileqq;action=android.intent.action.VIEW;launchFlags=0x10000000;component=com.tencent.mobileqq/.Evil;S.browser_fallback_url=https%3A%2F%2Fevil.example.com;S.injected=1;end",
                isForMainFrame = true
            )
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.LaunchExternalApp(
                targetPackage = "com.tencent.tim",
                dataUri = "tim://ptlogin/qlogin?p=1"
            ),
            QqWebLoginActivity.resolveNavigationDecision(
                "intent://ptlogin/qlogin?p=1#Intent;scheme=tim;package=com.tencent.tim;end",
                isForMainFrame = true
            )
        )
        assertEquals(
            QqWebLoginActivity.NavigationDecision.LaunchExternalApp(
                targetPackage = "com.tencent.mm",
                dataUri = "weixin://dl/business/?t=abc"
            ),
            QqWebLoginActivity.resolveNavigationDecision(
                "intent://dl/business/?t=abc#Intent;scheme=weixin;package=com.tencent.mm;end",
                isForMainFrame = true
            )
        )

        // Mismatched scheme <-> package, missing package, missing data, disallowed package/scheme, MIME type, SEL, bad action, malformed
        val blockedCases = listOf(
            // Wrong package for scheme
            "intent://ptlogin/qlogin?p=1#Intent;scheme=wtloginmqq;package=com.tencent.mm;end",
            "intent://ptlogin/qlogin?p=1#Intent;scheme=wtloginmqq;package=com.tencent.tim;end",
            "intent://dl/business/?t=abc#Intent;scheme=weixin;package=com.tencent.mobileqq;end",
            "intent://ptlogin/qlogin?p=1#Intent;scheme=tim;package=com.tencent.mobileqq;end",
            // Unlisted package or missing package
            "intent://ptlogin/qlogin?p=1#Intent;scheme=wtloginmqq;package=com.tencent.qqmusic;end",
            "intent://ptlogin/qlogin?p=1#Intent;scheme=wtloginmqq;end",
            // Missing data or bare slashes
            "intent:#Intent;scheme=wtloginmqq;package=com.tencent.mobileqq;end",
            "intent://#Intent;scheme=wtloginmqq;package=com.tencent.mobileqq;end",
            // Missing scheme or disallowed scheme (https / javascript / file / qqmusic / market)
            "intent://y.qq.com/login#Intent;package=com.tencent.mobileqq;end",
            "intent://y.qq.com/login#Intent;scheme=https;package=com.tencent.mobileqq;end",
            "intent://alert(1)#Intent;scheme=javascript;package=com.tencent.mobileqq;end",
            "intent://details?id=x#Intent;scheme=market;package=com.tencent.mobileqq;end",
            // Unrelated MIME type
            "intent://ptlogin/qlogin?p=1#Intent;scheme=wtloginmqq;package=com.tencent.mobileqq;type=application/vnd.android.package-archive;end",
            // Non-VIEW action
            "intent://ptlogin/qlogin?p=1#Intent;scheme=wtloginmqq;package=com.tencent.mobileqq;action=android.intent.action.SEND;end",
            // Selector spoofing or duplicate package
            "intent://ptlogin/qlogin?p=1#Intent;scheme=wtloginmqq;package=com.tencent.mobileqq;SEL;package=com.evil.app;end",
            "intent://ptlogin/qlogin?p=1#Intent;scheme=wtloginmqq;package=com.tencent.mobileqq;package=com.tencent.mm;end",
            // Missing ;end or empty/overlapping #Intent;end or short truncated payloads
            "intent://login#Intent;end",
            "intent://login#Intent;;end",
            "intent://login#Intent;",
            "intent://login#Intent;e",
            "intent://login#Intent;en",
            "intent://a#Intent;end",
            "intent://ptlogin/qlogin?p=1#Intent;scheme=wtloginmqq;package=com.tencent.mobileqq",
            "intent:javascript:alert(1)#Intent;scheme=wtloginmqq;package=com.tencent.mobileqq;end",
            // Direct empty / invalid / dangerous protocols
            "wtloginmqq://",
            "mqqapi:",
            "mqqapi:javascript:alert(1)",
            "qqmusic://qq.com/ui/openUrl",
            "market://details?id=com.tencent.mobileqq",
            "tel:10086",
            "file:///etc/passwd",
            "content://com.xiaopang.naiwamusic/secret",
            "javascript:alert(1)",
            "http://y.qq.com/n/ryqq/profile",
            "https://evil.example.com/login",
            "wtloginmqq://ptlogin/qlogin?p=1\r\nInjected"
        )
        for (raw in blockedCases) {
            assertEquals(
                "Expected Block for: $raw",
                QqWebLoginActivity.NavigationDecision.Block,
                QqWebLoginActivity.resolveNavigationDecision(raw, isForMainFrame = true)
            )
        }
    }

    @Test
    fun extractWhitelistedQqCookieMergesDomainsDropsForeignCookiesAndRequiresCompleteAuth() {
        val merged = QqWebLoginActivity.extractWhitelistedQqCookie(
            listOf(
                "uin=o012345678; skey=@oldSkey; MUSIC_U=netease_secret_never_leak; pgv_pvid=12345",
                "uin=o012345678; qm_keyst=Q_H_L_validKey123; p_skey=pskeyVal456; SESSDATA=bili_secret"
            )
        )
        assertTrue(merged, merged.contains("uin=o012345678"))
        assertTrue(merged, merged.contains("qm_keyst=Q_H_L_validKey123"))
        assertTrue(merged, merged.contains("p_skey=pskeyVal456"))
        assertTrue(merged, merged.contains("skey=@oldSkey"))
        assertFalse("Must strip NetEase cookie", merged.contains("MUSIC_U"))
        assertFalse("Must strip Bilibili cookie", merged.contains("SESSDATA"))
        assertFalse("Must strip tracking cookie", merged.contains("pgv_pvid"))

        // Missing auth keys or missing uin must return empty
        assertEquals("", QqWebLoginActivity.extractWhitelistedQqCookie(listOf("uin=o012345678; pgv_pvid=999")))
        assertEquals("", QqWebLoginActivity.extractWhitelistedQqCookie(listOf("qm_keyst=Q_H_L_onlyKey")))
        assertEquals("", QqWebLoginActivity.extractWhitelistedQqCookie(listOf("uin=o012345678; qm_keyst=deleted")))
        assertEquals("", QqWebLoginActivity.extractWhitelistedQqCookie(listOf("uin=o012345678; qm_keyst=bad\r\nval")))
    }

    @Test
    fun buildQqCookieExpireDirectivesTargetsOnlyQqDomainsAndProtectsNetease() {
        val qqDirectives = QqWebLoginActivity.buildQqCookieExpireDirectives(
            "https://y.qq.com",
            "uin=o012345678; qm_keyst=abc123; bad name=1"
        )
        assertTrue(qqDirectives.isNotEmpty())
        assertTrue(qqDirectives.all { (url, _) -> url == "https://y.qq.com" })
        assertTrue(qqDirectives.any { (_, h) -> h.startsWith("uin=;") && h.contains("Domain=.y.qq.com") })
        assertTrue(qqDirectives.any { (_, h) -> h.startsWith("qm_keyst=;") && h.contains("Domain=.qq.com") })
        assertFalse(qqDirectives.any { (_, h) -> h.startsWith("bad name=") })

        // Non-QQ domains (such as NetEase) MUST NEVER get expiry directives
        val neteaseDirectives = QqWebLoginActivity.buildQqCookieExpireDirectives(
            "https://music.163.com",
            "MUSIC_U=secret_netease_session"
        )
        assertTrue(neteaseDirectives.isEmpty())
    }

    @Test
    fun desktopModeIsDefaultAndInitialScaleFitsPortraitAndLandscapeCleanly() {
        assertTrue(QqWebLoginActivity.DEFAULT_DESKTOP_MODE)
        // Portrait 1080x2388 -> scales to fit 1280px desktop width (~84%)
        val portraitScale = QqWebLoginActivity.computeDesktopInitialScalePercent(1080, 2388)
        assertTrue("portraitScale=$portraitScale", portraitScale in 75..95)
        // Landscape 2388x1080 -> constrained by height so login modal isn't vertically clipped (~135%)
        val landscapeScale = QqWebLoginActivity.computeDesktopInitialScalePercent(2388, 1080)
        assertTrue("landscapeScale=$landscapeScale", landscapeScale in 120..150)
        assertEquals(0, QqWebLoginActivity.computeDesktopInitialScalePercent(0, 1080))
    }
}
