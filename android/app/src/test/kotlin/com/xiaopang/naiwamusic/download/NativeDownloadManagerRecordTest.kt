package com.xiaopang.naiwamusic.download

import com.google.gson.Gson
import com.google.gson.JsonArray
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonPrimitive
import com.xiaopang.naiwamusic.bridge.AndroidJsBridge
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference

class NativeDownloadManagerRecordTest {
    private val gson = Gson()

    private fun invokeBridgeCheckAsync(
        manager: NativeDownloadManager,
        payloadJson: String,
        callbackId: String = "cb_check"
    ): Pair<Boolean, JsonObject> = runBlocking {
        val okRef = AtomicReference<Boolean>()
        val jsonRef = AtomicReference<String>()
        val job = launch(Dispatchers.IO) {
            AndroidJsBridge.dispatchCheckSongDownloaded(
                callbackId = callbackId,
                payloadJson = payloadJson,
                downloadManager = manager
            ) { id, ok, body ->
                assertEquals(callbackId, id)
                okRef.set(ok)
                jsonRef.set(body)
            }
        }
        job.join()
        okRef.get() to JsonParser.parseString(jsonRef.get()).asJsonObject
    }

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

    @Test
    fun checkSongDownloadedFindsNumericAndExternalIdsWithChineseAndSpecialPathsWithoutUrlEncodingOrFullDirectoryStat() {
        val dir = Files.createTempDirectory("r166-hit").toFile()
        try {
            val indexFile = File(dir, NativeDownloadManager.INDEX_FILE_NAME)
            val specialFlac = File(
                dir,
                "周杰伦 & 费玉清 - 千里之外 (2006 合唱版) [Hi-Res] #1 100% + 'Special'...flac"
            ).apply {
                writeBytes(ByteArray(2048) { (it % 251).toByte() })
            }
            val externalM4a = File(dir, "G.E.M.邓紫棋 - 喜欢你 (Live & Studio).m4a").apply {
                writeBytes(ByteArray(1536) { 0x5A })
            }
            val selfHostedOpus = File(dir, "自托管曲目_01.opus").apply {
                writeBytes(ByteArray(768) { 0x33 })
            }

            val records = JsonArray()
            // Add 25 unrelated records pointing to non-existent files to verify ID matching runs before statting files
            for (i in 1..25) {
                records.add(
                    JsonObject().apply {
                        addProperty("id", 900_000L + i)
                        addProperty("filename", "unrelated_$i")
                        addProperty("path", File(dir, "unrelated_missing_$i.mp3").absolutePath)
                        addProperty("size", 4096L)
                        addProperty("downloadTime", 1_700_000_000_000L + i)
                    }
                )
            }
            records.add(
                NativeDownloadManager.buildDownloadRecord(
                    specialFlac.nameWithoutExtension,
                    specialFlac,
                    JsonParser.parseString("""{"id":186016,"name":"千里之外","secretToken":"MUST_NOT_LEAK"}""").asJsonObject
                )
            )
            records.add(
                NativeDownloadManager.buildDownloadRecord(
                    externalM4a.nameWithoutExtension,
                    externalM4a,
                    JsonParser.parseString("""{"id":"ext_joox_boNzgrt_gYV99EjfVOfw8Q","name":"喜欢你","source":"external"}""").asJsonObject
                )
            )
            records.add(
                NativeDownloadManager.buildDownloadRecord(
                    selfHostedOpus.nameWithoutExtension,
                    selfHostedOpus,
                    JsonParser.parseString("""{"id":"sh_srv1_9f8e7d","name":"自托管","source":"selfhosted"}""").asJsonObject
                )
            )
            NativeDownloadManager.replaceIndex(indexFile, records)

            // Verify ID-first filtering: only the 1 matched record's file is statted
            val statted = CopyOnWriteArrayList<File>()
            val directHit = NativeDownloadManager.findPlayableDownloadedPath(
                downloadDir = dir,
                indexFile = indexFile,
                songIdElement = JsonPrimitive("  186016  "),
                onFileStat = statted::add
            )
            assertEquals(specialFlac.absolutePath, directHit)
            assertEquals("Must stat only the ID-matched file, not all 28 records", listOf(specialFlac), statted.toList())

            val manager = NativeDownloadManager.createForTesting({ dir })

            // Numeric songId as JSON number and whitespace-padded JSON string
            for (payload in listOf("""{"songId":186016}""", """{"songId":"  186016 \n"}""")) {
                val (ok, resp) = invokeBridgeCheckAsync(manager, payload)
                assertTrue(ok)
                assertEquals(setOf("isDownloaded", "path"), resp.keySet())
                assertTrue(resp.get("isDownloaded").asBoolean)
                assertEquals(specialFlac.absolutePath, resp.get("path").asString)
                assertFalse(resp.get("path").asString.startsWith("local://"))
                assertFalse(resp.get("path").asString.startsWith("file://"))
                assertFalse(resp.get("path").asString.contains("%20"))
            }

            // Raw JSON text must neither URL-encode nor HTML-escape '&' / ''' / '='
            val rawBridgeJson = AndroidJsBridge.buildCheckSongDownloadedJson(
                """{"songId":186016,"path":"/ignored/caller/path.mp3"}""",
                manager::findDownloadedSongPath
            )
            assertFalse(rawBridgeJson.contains("\\u0026"))
            assertFalse(rawBridgeJson.contains("MUST_NOT_LEAK"))
            assertEquals(specialFlac.absolutePath, JsonParser.parseString(rawBridgeJson).asJsonObject.get("path").asString)

            // External & self-hosted string IDs
            val (_, extResp) = invokeBridgeCheckAsync(manager, """{"songId":"  ext_joox_boNzgrt_gYV99EjfVOfw8Q  "}""")
            assertEquals(setOf("isDownloaded", "path"), extResp.keySet())
            assertTrue(extResp.get("isDownloaded").asBoolean)
            assertEquals(externalM4a.absolutePath, extResp.get("path").asString)

            val (_, shResp) = invokeBridgeCheckAsync(manager, """{"songId":"sh_srv1_9f8e7d"}""")
            assertTrue(shResp.get("isDownloaded").asBoolean)
            assertEquals(selfHostedOpus.absolutePath, shResp.get("path").asString)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun checkSongDownloadedRejectsInvalidMissingAndLocalHashIdsAndNeverTrustsCallerPath() {
        val dir = Files.createTempDirectory("r166-ids").toFile()
        try {
            val indexFile = File(dir, NativeDownloadManager.INDEX_FILE_NAME)
            val validMp3 = File(dir, "晴天.mp3").apply { writeBytes(ByteArray(1024) { 1 }) }
            val localNoIdWav = File(dir, "本地录音.wav").apply { writeBytes(ByteArray(1024) { 2 }) }

            // Auto-generated hash ID with source="local" produced when songInfo is null or lacks id
            val autoLocalRecord = NativeDownloadManager.buildDownloadRecord("本地录音", localNoIdWav, null)
            val autoGeneratedHashId = autoLocalRecord.get("id").asLong
            val explicitLocalPositiveRecord = JsonObject().apply {
                addProperty("id", 777888L)
                addProperty("source", "local")
                addProperty("path", localNoIdWav.absolutePath)
                addProperty("size", localNoIdWav.length())
            }
            val missingIdRecord = JsonObject().apply {
                addProperty("filename", "缺ID")
                addProperty("path", validMp3.absolutePath)
                addProperty("size", validMp3.length())
            }
            val zeroIdRecord = JsonObject().apply {
                addProperty("id", 0)
                addProperty("path", validMp3.absolutePath)
                addProperty("size", validMp3.length())
            }
            val realOnlineRecord = NativeDownloadManager.buildDownloadRecord(
                "晴天",
                validMp3,
                JsonParser.parseString("""{"id":186017,"name":"晴天"}""").asJsonObject
            )

            val records = JsonArray().apply {
                add(autoLocalRecord)
                add(explicitLocalPositiveRecord)
                add(missingIdRecord)
                add(zeroIdRecord)
                add(realOnlineRecord)
            }
            NativeDownloadManager.replaceIndex(indexFile, records)

            val manager = NativeDownloadManager.createForTesting({ dir })
            val escapedValidPathJson = gson.toJson(validMp3.absolutePath)

            val invalidPayloads = listOf(
                "",
                "   ",
                "{broken_json",
                "186017",
                "\"186017\"",
                "[186017]",
                "true",
                "{}",
                """{"path":$escapedValidPathJson}""",
                """{"filePath":$escapedValidPathJson}""",
                """{"songId":null,"path":$escapedValidPathJson}""",
                """{"songId":""}""",
                """{"songId":"   "}""",
                """{"songId":0}""",
                """{"songId":0.0}""",
                """{"songId":"0"}""",
                """{"songId":" 0 "}""",
                """{"songId":"-0"}""",
                """{"songId":"000"}""",
                """{"songId":-1}""",
                """{"songId":-186017}""",
                """{"songId":"-186017"}""",
                """{"songId":186017.5}""",
                """{"songId":true}""",
                """{"songId":false}""",
                """{"songId":[186017]}""",
                """{"songId":{"id":186017}}""",
                """{"songId":$escapedValidPathJson}""",
                """{"songId":"../晴天.mp3"}""",
                """{"songId":$autoGeneratedHashId}""",
                """{"songId":"$autoGeneratedHashId"}""",
                """{"songId":777888}""",
                """{"songId":"0186017"}""",
                """{"songId":9999999}"""
            )

            for (badPayload in invalidPayloads) {
                val (ok, resp) = invokeBridgeCheckAsync(manager, badPayload)
                assertTrue("Bridge must resolve without throwing for payload: $badPayload", ok)
                assertEquals("Must only return {isDownloaded:false} for: $badPayload", setOf("isDownloaded"), resp.keySet())
                assertFalse("Expected miss for: $badPayload", resp.get("isDownloaded").asBoolean)
            }

            // Exact ID 186017 still succeeds
            val (okHit, hitResp) = invokeBridgeCheckAsync(manager, """{"songId":186017}""")
            assertTrue(okHit)
            assertTrue(hitResp.get("isDownloaded").asBoolean)
            assertEquals(validMp3.absolutePath, hitResp.get("path").asString)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun checkSongDownloadedRejectsOutOfBoundsSubdirSymlinkDirectoryTempBackupAndUnsupportedExtensions() {
        val root = Files.createTempDirectory("r166-bounds").toFile()
        try {
            val downloadDir = File(root, "AlgerMusicPlayer").apply { mkdirs() }
            val outsideDir = File(root, "OutsideDir").apply { mkdirs() }
            val indexFile = File(downloadDir, NativeDownloadManager.INDEX_FILE_NAME)

            val outsideMp3 = File(outsideDir, "outside.mp3").apply { writeBytes(ByteArray(512) { 7 }) }
            val insideValidAac = File(downloadDir, "inside.aac").apply { writeBytes(ByteArray(512) { 8 }) }
            val backupFile = File(downloadDir, "Backups/xiaopang-music-backup.json").apply {
                parentFile?.mkdirs()
                writeText("""{"playlists":[]}""")
            }
            val backupFakeMp3 = File(downloadDir, "Backups/sneaky.mp3").apply { writeBytes(ByteArray(512) { 9 }) }
            val nestedSubMp3 = File(downloadDir, "sub/nested.mp3").apply {
                parentFile?.mkdirs()
                writeBytes(ByteArray(512) { 10 })
            }
            val dirPretendingMp3 = File(downloadDir, "folder_pretending.mp3").apply { mkdirs() }
            val tempPartFile = File(downloadDir, "music-999.mp3.part").apply { writeBytes(ByteArray(512) { 11 }) }
            val hiddenDotMp3 = File(downloadDir, ".hidden_temp.mp3").apply { writeBytes(ByteArray(512) { 12 }) }
            val indexTempFile = File(downloadDir, ".download-index-123.tmp").apply { writeText("[]") }
            val lyricFile = File(downloadDir, "晴天.lrc").apply { writeText("[00:00.00]晴天") }

            val records = JsonArray()
            fun addRec(id: String, path: String, size: Long? = 512L) {
                records.add(
                    JsonObject().apply {
                        addProperty("id", id)
                        addProperty("path", path)
                        if (size != null) addProperty("size", size)
                        addProperty("downloadTime", 1_700_000_010_000L)
                    }
                )
            }

            addRec("id_outside_abs", outsideMp3.absolutePath, outsideMp3.length())
            addRec("id_outside_rel_traverse", File(downloadDir, "../OutsideDir/outside.mp3").path, outsideMp3.length())
            addRec("id_inside_dotdot", "${downloadDir.absolutePath}${File.separator}Backups${File.separator}..${File.separator}inside.aac", insideValidAac.length())
            addRec("id_relative", "inside.aac", insideValidAac.length())
            addRec("id_backup_json", backupFile.absolutePath, backupFile.length())
            addRec("id_backup_mp3", backupFakeMp3.absolutePath, backupFakeMp3.length())
            addRec("id_nested_mp3", nestedSubMp3.absolutePath, nestedSubMp3.length())
            addRec("id_dir_mp3", dirPretendingMp3.absolutePath, null)
            addRec("id_temp_part", tempPartFile.absolutePath, tempPartFile.length())
            addRec("id_hidden_dot", hiddenDotMp3.absolutePath, hiddenDotMp3.length())
            addRec("id_index_tmp", indexTempFile.absolutePath, indexTempFile.length())
            addRec("id_lyric_lrc", lyricFile.absolutePath, lyricFile.length())

            val symlinkOutside = File(downloadDir, "symlink_out.mp3")
            val symlinkInside = File(downloadDir, "symlink_in.aac")
            val createdOutSymlink = runCatching {
                Files.createSymbolicLink(symlinkOutside.toPath(), outsideMp3.toPath())
                true
            }.getOrDefault(false)
            val createdInSymlink = runCatching {
                Files.createSymbolicLink(symlinkInside.toPath(), insideValidAac.toPath())
                true
            }.getOrDefault(false)
            if (createdOutSymlink) addRec("id_symlink_out", symlinkOutside.absolutePath, outsideMp3.length())
            if (createdInSymlink) addRec("id_symlink_in", symlinkInside.absolutePath, insideValidAac.length())

            // Supported audio extensions positive control
            val extIds = mutableListOf<Pair<String, File>>()
            for (ext in listOf("mp3", "flac", "m4a", "aac", "ogg", "oga", "opus", "wav")) {
                val f = File(downloadDir, "valid_$ext.${ext.uppercase()}").apply {
                    writeBytes(ByteArray(320) { 0x42 })
                }
                val id = "ok_ext_$ext"
                addRec(id, f.absolutePath, f.length())
                extIds.add(id to f)
            }

            NativeDownloadManager.replaceIndex(indexFile, records)
            val manager = NativeDownloadManager.createForTesting({ downloadDir })

            val blockedIds = mutableListOf(
                "id_outside_abs",
                "id_outside_rel_traverse",
                "id_inside_dotdot",
                "id_relative",
                "id_backup_json",
                "id_backup_mp3",
                "id_nested_mp3",
                "id_dir_mp3",
                "id_temp_part",
                "id_hidden_dot",
                "id_index_tmp",
                "id_lyric_lrc"
            )
            if (createdOutSymlink) blockedIds.add("id_symlink_out")
            if (createdInSymlink) blockedIds.add("id_symlink_in")

            for (badId in blockedIds) {
                assertNull("Expected null path for disallowed entry $badId", manager.findDownloadedSongPath(badId))
                val (_, resp) = invokeBridgeCheckAsync(manager, """{"songId":"$badId"}""")
                assertFalse("Expected isDownloaded=false for $badId", resp.get("isDownloaded").asBoolean)
                assertFalse("Must never leak path on rejection for $badId", resp.has("path"))
            }

            for ((okId, expectedFile) in extIds) {
                val (_, resp) = invokeBridgeCheckAsync(manager, """{"songId":"$okId"}""")
                assertTrue("Expected supported extension hit for $okId", resp.get("isDownloaded").asBoolean)
                assertEquals(expectedFile.absolutePath, resp.get("path").asString)
            }
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun checkSongDownloadedSkipsCorruptedTruncatedEmptyAndMissingRecordsPicksNewestValidSameIdAndNeverMutatesDisk() {
        val dir = Files.createTempDirectory("r166-fallback").toFile()
        try {
            val indexFile = File(dir, NativeDownloadManager.INDEX_FILE_NAME)

            val truncatedFile = File(dir, "truncated_3001.mp3").apply { writeBytes(ByteArray(300) { 1 }) }
            val emptyFileWithNoSize = File(dir, "empty_3002.mp3").apply { writeBytes(ByteArray(0)) }
            val missingFile = File(dir, "deleted_3003.mp3") // does not exist
            val legacyNoSizeFile = File(dir, "legacy_no_size_3004.ogg").apply { writeBytes(ByteArray(640) { 2 }) }

            // Multi-entry same ID 5001: both valid -> newest (v2_newer) must win
            val sameIdOlderValid = File(dir, "5001_v1_old.mp3").apply { writeBytes(ByteArray(800) { 3 }) }
            val sameIdNewerValid = File(dir, "5001_v2_new.flac").apply { writeBytes(ByteArray(1600) { 4 }) }

            // Multi-entry same ID 5002: newest is missing, 2nd newest is truncated, 3rd newest has corrupt size, oldest legacy record is valid -> oldest valid wins
            val fallbackBrokenTruncated = File(dir, "5002_v2_truncated.mp3").apply { writeBytes(ByteArray(200) { 5 }) }
            val fallbackOldestLegacyOk = File(dir, "5002_v1_legacy_ok.wav").apply { writeBytes(ByteArray(900) { 6 }) }

            val records = JsonArray().apply {
                // Corrupt non-object and malformed entries in the index
                add(JsonNull.INSTANCE)
                add(JsonPrimitive("corrupted_string_entry"))
                add(JsonPrimitive(42))
                add(JsonArray())
                add(JsonObject())
                add(JsonParser.parseString("""{"id":{"bad":1},"path":"${legacyNoSizeFile.absolutePath.replace("\\", "\\\\")}"}"""))
                add(JsonParser.parseString("""{"id":3004,"path":12345}"""))
                add(JsonParser.parseString("""{"id":3004,"path":"${legacyNoSizeFile.absolutePath.replace("\\", "\\\\")}","size":"not_a_number"}"""))
                add(JsonParser.parseString("""{"id":3004,"path":"${legacyNoSizeFile.absolutePath.replace("\\", "\\\\")}","size":-50}"""))
                add(JsonParser.parseString("""{"id":3004,"path":"${legacyNoSizeFile.absolutePath.replace("\\", "\\\\")}","size":0}"""))

                // Single-record failures: truncated (size mismatch 300 != 1000), empty 0-byte, and missing
                add(JsonObject().apply {
                    addProperty("id", 3001L)
                    addProperty("path", truncatedFile.absolutePath)
                    addProperty("size", 1000L)
                    addProperty("downloadTime", 1_700_000_001_000L)
                })
                add(JsonObject().apply {
                    addProperty("id", 3002L)
                    addProperty("path", emptyFileWithNoSize.absolutePath)
                    addProperty("downloadTime", 1_700_000_002_000L)
                })
                add(JsonObject().apply {
                    addProperty("id", 3003L)
                    addProperty("path", missingFile.absolutePath)
                    addProperty("size", 1000L)
                    addProperty("downloadTime", 1_700_000_003_000L)
                })

                // Valid legacy record (no size field) for 3004 after corrupted 3004 entries above
                add(JsonObject().apply {
                    addProperty("id", "3004")
                    addProperty("path", legacyNoSizeFile.absolutePath)
                })

                // Same ID 5001: older placed before newer in JSON, but downloadTime marks v2_new as newer
                add(JsonObject().apply {
                    addProperty("id", 5001L)
                    addProperty("path", sameIdOlderValid.absolutePath)
                    addProperty("size", sameIdOlderValid.length())
                    addProperty("downloadTime", 1_700_000_100_000L)
                })
                add(JsonObject().apply {
                    addProperty("id", 5001L)
                    addProperty("path", sameIdNewerValid.absolutePath)
                    addProperty("size", sameIdNewerValid.length())
                    addProperty("downloadTime", 1_700_000_200_000L)
                })

                // Same ID 5002: newest missing (t=400), 2nd truncated (t=300), 3rd corrupt size (t=200), oldest legacy without size/downloadTime -> falls back to oldest valid
                add(JsonObject().apply {
                    addProperty("id", "ext_5002")
                    addProperty("path", File(dir, "5002_v4_missing.flac").absolutePath)
                    addProperty("size", 2048L)
                    addProperty("downloadTime", 1_700_000_400_000L)
                })
                add(JsonObject().apply {
                    addProperty("id", "ext_5002")
                    addProperty("path", fallbackBrokenTruncated.absolutePath)
                    addProperty("size", 9999L)
                    addProperty("downloadTime", 1_700_000_300_000L)
                })
                add(JsonObject().apply {
                    addProperty("id", "ext_5002")
                    addProperty("path", fallbackOldestLegacyOk.absolutePath)
                    addProperty("size", false)
                    addProperty("downloadTime", 1_700_000_200_000L)
                })
                add(JsonObject().apply {
                    addProperty("id", "ext_5002")
                    addProperty("path", fallbackOldestLegacyOk.absolutePath)
                })
            }
            NativeDownloadManager.replaceIndex(indexFile, records)

            val indexSnapshotBefore = indexFile.readText(Charsets.UTF_8)
            val filesSnapshotBefore = dir.listFiles()!!.associate { it.name to it.length() }

            val manager = NativeDownloadManager.createForTesting({ dir })

            assertFalse(invokeBridgeCheckAsync(manager, """{"songId":3001}""").second.get("isDownloaded").asBoolean)
            assertFalse(invokeBridgeCheckAsync(manager, """{"songId":3002}""").second.get("isDownloaded").asBoolean)
            assertFalse(invokeBridgeCheckAsync(manager, """{"songId":3003}""").second.get("isDownloaded").asBoolean)

            val (_, legacyHit) = invokeBridgeCheckAsync(manager, """{"songId":3004}""")
            assertTrue(legacyHit.get("isDownloaded").asBoolean)
            assertEquals(legacyNoSizeFile.absolutePath, legacyHit.get("path").asString)

            val (_, newestHit) = invokeBridgeCheckAsync(manager, """{"songId":5001}""")
            assertTrue(newestHit.get("isDownloaded").asBoolean)
            assertEquals(sameIdNewerValid.absolutePath, newestHit.get("path").asString)

            val (_, fallbackHit) = invokeBridgeCheckAsync(manager, """{"songId":"ext_5002"}""")
            assertTrue(fallbackHit.get("isDownloaded").asBoolean)
            assertEquals(fallbackOldestLegacyOk.absolutePath, fallbackHit.get("path").asString)

            // Verify zero mutations to index file or any audio files on disk
            assertEquals(indexSnapshotBefore, indexFile.readText(Charsets.UTF_8))
            assertEquals(filesSnapshotBefore, dir.listFiles()!!.associate { it.name to it.length() })

            // Broken index JSON & unavailable directory must safely return {isDownloaded:false} without creating or deleting files
            indexFile.writeText("{corrupted_json_not_closed", Charsets.UTF_8)
            val (okCorrupt, corruptResp) = invokeBridgeCheckAsync(manager, """{"songId":5001}""")
            assertTrue(okCorrupt)
            assertEquals(setOf("isDownloaded"), corruptResp.keySet())
            assertFalse(corruptResp.get("isDownloaded").asBoolean)
            assertEquals("{corrupted_json_not_closed", indexFile.readText(Charsets.UTF_8))

            val nonExistentDir = File(dir, "unmounted_storage_dir")
            val unmountedManager = NativeDownloadManager.createForTesting({ nonExistentDir })
            val (okUnmounted, unmountedResp) = invokeBridgeCheckAsync(unmountedManager, """{"songId":5001}""")
            assertTrue(okUnmounted)
            assertFalse(unmountedResp.get("isDownloaded").asBoolean)
            assertFalse("Read-only lookup must not mkdirs unavailable download dir", nonExistentDir.exists())
        } finally {
            dir.deleteRecursively()
        }
    }
}
