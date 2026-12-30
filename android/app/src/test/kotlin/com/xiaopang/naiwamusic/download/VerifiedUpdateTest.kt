package com.xiaopang.naiwamusic.download

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream

class VerifiedUpdateTest {
    private val abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

    @Test fun verifyBytesBeforePublishing() {
        fun copy(body: String, size: Long, digest: String = abc) = ByteArrayOutputStream().also {
            VerifiedUpdate.copyVerified(body.byteInputStream(), it, size, digest, 3)
        }.toString("UTF-8")
        assertEquals("abc", copy("abc", 3))
        assertEquals("abc", copy("abc", -1, abc.uppercase()))
        assertThrows(IllegalArgumentException::class.java) { copy("xyz", 3) }
        assertThrows(IllegalArgumentException::class.java) { copy("abc", 2) }
        assertThrows(IllegalArgumentException::class.java) { copy("abcd", -1) }
        assertThrows(IllegalArgumentException::class.java) { copy("abc", 3, "") }
    }

    @Test fun checkInitialAndRedirectTargets() {
        assertNotNull(VerifiedUpdate.trustedUrl("https://downloads.example.com/music.apk"))
        for (url in listOf("http://downloads.example.com/music.apk", "https://localhost/a",
                "https://127.0.0.1/a", "https://[::1]/a", "https://user@downloads.example.com/a",
                "https://downloads.example.com:8443/a")) assertNull(VerifiedUpdate.trustedUrl(url))
    }
}
