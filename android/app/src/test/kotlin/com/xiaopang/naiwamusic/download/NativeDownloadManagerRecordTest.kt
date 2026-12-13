package com.xiaopang.naiwamusic.download

import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import java.io.File

class NativeDownloadManagerRecordTest {
    @Test
    fun clearingIndexPreservesAudioLyricsAndBackup() {
        val dir = java.nio.file.Files.createTempDirectory("download-test").toFile()
        try {
            val index = File(dir, "index.json")
            val files = listOf("track.wav", "track.lrc", "Backups/list.json").map {
                File(dir, it).apply { parentFile?.mkdirs(); writeText(it) }
            }
            val records = com.google.gson.JsonArray()
            records.add(NativeDownloadManager.buildDownloadRecord("track", files.first(), null))
            NativeDownloadManager.replaceIndex(index, records)
            NativeDownloadManager.replaceIndex(index, com.google.gson.JsonArray())
            assertEquals("[]", index.readText())
            files.forEach { assertEquals(it.relativeTo(dir).invariantSeparatorsPath, it.readText()) }
            NativeDownloadManager.replaceIndex(index, records)
            assertEquals(records, JsonParser.parseString(index.readText()))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun buildDownloadRecordHandlesStringIdsAndJsonNullSafely() {
        val dummyFile = File("dummy_track.mp3")

        val biliSongInfo = JsonParser.parseString(
            """
            {
              "id": "BV1xx411c7mD",
              "name": null,
              "picUrl": null,
              "ar": null
            }
            """.trimIndent()
        ).asJsonObject
        val biliRecord = NativeDownloadManager.buildDownloadRecord("B站音频", dummyFile, biliSongInfo)
        assertEquals("BV1xx411c7mD", biliRecord.get("id").asString)
        assertEquals("B站音频", biliRecord.get("name").asString)
        assertEquals("", biliRecord.get("picUrl").asString)
        assertFalse(biliRecord.has("ar"))

        val ncmSongInfo = JsonParser.parseString(
            """
            {
              "id": 186016,
              "name": "晴天",
              "picUrl": "https://p1.music.126.net/cover.jpg",
              "ar": [{"name": "周杰伦"}]
            }
            """.trimIndent()
        ).asJsonObject
        val ncmRecord = NativeDownloadManager.buildDownloadRecord("晴天", dummyFile, ncmSongInfo)
        assertEquals(186016L, ncmRecord.get("id").asLong)
        assertEquals("晴天", ncmRecord.get("name").asString)

        val nullInfoRecord = NativeDownloadManager.buildDownloadRecord("未知曲目", dummyFile, null)
        assertEquals("未知曲目", nullInfoRecord.get("name").asString)
        assertEquals("local", nullInfoRecord.get("source").asString)
        val other = JsonParser.parseString("""{"id":881,"source":"external"}""").asJsonObject
        assertEquals("external", NativeDownloadManager.buildDownloadRecord("外部", dummyFile, other).get("source").asString)
    }

    @Test
    fun refusesPartialResponsesAndInvalidAudio() {
        val manager = NativeDownloadManager
        assertFalse(manager.acceptsResponse(206, null, "audio/flac"))
        assertFalse(manager.acceptsResponse(200, "bytes 0-90/100", "audio/flac"))
        assertFalse(manager.acceptsResponse(200, null, "text/html"))
        assertEquals(true, manager.acceptsResponse(200, null, "application/octet-stream"))
        assertFalse(manager.acceptsAudio(false, 270000, 270000, false))
        assertFalse(manager.acceptsAudio(true, 0, 0, false))
        assertFalse(manager.acceptsAudio(true, 52000, 270000, false))
        assertEquals(true, manager.acceptsAudio(true, 55000, 100000, false))
        assertEquals(true, manager.acceptsAudio(true, 52000, 270000, true))
    }

    @Test
    fun sameNameKeepsBothRecordings() {
        val dir = java.nio.file.Files.createTempDirectory("download-test").toFile()
        try {
            val original = File(dir, "track.flac").apply { writeText("original") }
            NativeDownloadManager.uniqueTarget(original).writeText("second")
            assertEquals("track (3).flac", NativeDownloadManager.uniqueTarget(original).name)
            assertEquals("original", original.readText())
        } finally {
            dir.deleteRecursively()
        }
    }
}
