package com.xiaopang.naiwamusic.bridge

import com.google.gson.JsonObject
import com.xiaopang.naiwamusic.player.MusicPlaybackService
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidJsBridgeAudioLoadTest {

    @Test
    fun acceptsPositiveIntAndNumericStringAndAlignsCancelId() {
        val pendingLoads = MusicPlaybackService.PendingLoads()
        val accepted = mutableListOf<Triple<JsonObject, MusicPlaybackService.PendingLoads.Ticket, () -> Boolean>>()

        val intTicket = AndroidJsBridge.dispatchAudioLoad(
            """{"songId":"3396891269","instanceId":29,"url":"https://audio.example.org/a.mp3"}""",
            pendingLoads
        ) { obj, ticket, stillSelected ->
            accepted.add(Triple(obj, ticket, stillSelected))
        }
        assertNotNull(intTicket)
        assertEquals(29, intTicket!!.instanceId)
        assertEquals(29, accepted.last().first.get("instanceId").asInt)
        assertTrue(accepted.last().third())

        val revokedInt = pendingLoads.cancel(29, "3396891269")
        assertSame(intTicket, revokedInt)
        assertFalse(accepted.last().third())
        assertNull(pendingLoads.cancel(29, "3396891269"))

        val strTicket = AndroidJsBridge.dispatchAudioLoad(
            """{"songId":"1060914","instanceId":" 42 ","url":"https://audio.example.org/b.mp3"}""",
            pendingLoads
        ) { obj, ticket, stillSelected ->
            accepted.add(Triple(obj, ticket, stillSelected))
        }
        assertNotNull(strTicket)
        assertEquals(42, strTicket!!.instanceId)
        assertTrue(accepted.last().first.get("instanceId").asJsonPrimitive.isNumber)
        assertEquals(42, accepted.last().first.get("instanceId").asInt)
        assertTrue(accepted.last().third())
        assertSame(strTicket, pendingLoads.cancel(42, "1060914"))
        assertFalse(accepted.last().third())

        val maxTicket = AndroidJsBridge.dispatchAudioLoad(
            """{"songId":"9001","instanceId":${Int.MAX_VALUE}}""",
            pendingLoads
        ) { obj, ticket, stillSelected ->
            accepted.add(Triple(obj, ticket, stillSelected))
        }
        assertNotNull(maxTicket)
        assertEquals(Int.MAX_VALUE, maxTicket!!.instanceId)
        assertEquals(Int.MAX_VALUE, accepted.last().first.get("instanceId").asInt)
        assertEquals(3, accepted.size)
    }

    @Test
    fun rejectsExplicitInvalidInstanceIdsAndMalformedPayloadsWithoutRevokingExistingTicket() {
        val pendingLoads = MusicPlaybackService.PendingLoads()
        val existing = AndroidJsBridge.dispatchAudioLoad(
            """{"songId":"3396891269","instanceId":29}""",
            pendingLoads
        ) { _, _, _ -> }
        assertNotNull(existing)
        assertTrue(pendingLoads.isCurrent(existing!!))

        val invalidPayloads = listOf(
            """{"songId":"bad","instanceId":"abc"}""",
            """{"songId":"bad","instanceId":""}""",
            """{"songId":"bad","instanceId":"   "}""",
            """{"songId":"bad","instanceId":true}""",
            """{"songId":"bad","instanceId":false}""",
            """{"songId":"bad","instanceId":0}""",
            """{"songId":"bad","instanceId":"0"}""",
            """{"songId":"bad","instanceId":-1}""",
            """{"songId":"bad","instanceId":"-5"}""",
            """{"songId":"bad","instanceId":1.5}""",
            """{"songId":"bad","instanceId":"1.5"}""",
            """{"songId":"bad","instanceId":29.0}""",
            """{"songId":"bad","instanceId":"29.0"}""",
            """{"songId":"bad","instanceId":1e5}""",
            """{"songId":"bad","instanceId":"1e5"}""",
            """{"songId":"bad","instanceId":2147483648}""",
            """{"songId":"bad","instanceId":"2147483648"}""",
            """{"songId":"bad","instanceId":9007199254740991}""",
            """{"songId":"bad","instanceId":{}}""",
            """{"songId":"bad","instanceId":[]}""",
            "not-json",
            "[]",
            "null"
        )

        var acceptedCount = 0
        for (payload in invalidPayloads) {
            val result = AndroidJsBridge.dispatchAudioLoad(payload, pendingLoads) { _, _, _ ->
                acceptedCount++
            }
            assertNull("Expected rejection for payload: $payload", result)
            assertEquals("Expected callback not invoked for payload: $payload", 0, acceptedCount)
            assertTrue("Existing ticket must stay current after: $payload", pendingLoads.isCurrent(existing))
        }

        val revokedExisting = pendingLoads.cancel(existing.instanceId, existing.song)
        assertSame(existing, revokedExisting)
        assertFalse(pendingLoads.isCurrent(existing))
    }

    @Test
    fun keepsLegacyCompatibilityWhenInstanceIdOmittedOrNull() {
        val pendingLoads = MusicPlaybackService.PendingLoads()
        val seen = mutableListOf<Pair<JsonObject, MusicPlaybackService.PendingLoads.Ticket>>()

        val omitted = AndroidJsBridge.dispatchAudioLoad(
            """{"songId":"legacy1"}""",
            pendingLoads
        ) { obj, ticket, _ ->
            seen.add(obj to ticket)
        }
        assertNotNull(omitted)
        assertEquals(0, omitted!!.instanceId)
        assertFalse(seen.last().first.has("instanceId"))
        assertNull(pendingLoads.cancel(0, "legacy1"))
        assertTrue(pendingLoads.isCurrent(omitted))

        val explicitNull = AndroidJsBridge.dispatchAudioLoad(
            """{"songId":"legacy2","instanceId":null}""",
            pendingLoads
        ) { obj, ticket, _ ->
            seen.add(obj to ticket)
        }
        assertNotNull(explicitNull)
        assertEquals(0, explicitNull!!.instanceId)
        assertFalse(pendingLoads.isCurrent(omitted))
        assertTrue(pendingLoads.isCurrent(explicitNull))
        assertTrue(seen.last().first.get("instanceId").isJsonNull)
        assertNull(pendingLoads.cancel(0, "legacy2"))
        assertTrue(pendingLoads.isCurrent(explicitNull))
    }

    @Test
    fun normalMultiTrackSequenceSupersedesAndCancelsOnlyMatchingTrack() {
        val pendingLoads = MusicPlaybackService.PendingLoads()
        var accepted = 0

        val legacy = AndroidJsBridge.dispatchAudioLoad("""{"songId":"legacy"}""", pendingLoads) { _, _, _ -> accepted++ }
        val trackA = AndroidJsBridge.dispatchAudioLoad("""{"songId":"111","instanceId":10}""", pendingLoads) { _, _, _ -> accepted++ }
        val trackB = AndroidJsBridge.dispatchAudioLoad("""{"songId":"222","instanceId":"11"}""", pendingLoads) { _, _, _ -> accepted++ }

        assertEquals(3, accepted)
        assertFalse(pendingLoads.isCurrent(legacy!!))
        assertFalse(pendingLoads.isCurrent(trackA!!))
        assertTrue(pendingLoads.isCurrent(trackB!!))

        assertNull(pendingLoads.cancel(10, "111"))
        assertTrue(pendingLoads.isCurrent(trackB))

        assertSame(trackB, pendingLoads.cancel(11, "222"))
        assertFalse(pendingLoads.isCurrent(trackB))
    }
}
