package com.xiaopang.naiwamusic.player

import com.google.gson.Gson
import com.google.gson.JsonParser
import java.util.UUID

/** A read is only a peek. Acknowledging an old tap cannot discard a newer tap. */
internal class PendingFavoriteQueue {
    private data class Action(val liked: Boolean, val token: String)
    private val actions = linkedMapOf<String, Action>()
    private val gson = Gson()
    private var persist: ((String) -> Unit)? = null

    @Synchronized
    fun attach(read: () -> String, write: (String) -> Unit) {
        if (persist != null) return
        val restored = linkedMapOf<String, Action>()
        val raw = read()
        runCatching {
            for (item in JsonParser.parseString(raw).asJsonArray) {
                val obj = item.asJsonObject
                val id = obj.get("songId").asString
                val token = obj.get("token").asString
                if (id.isNotBlank() && token.isNotBlank()) {
                    restored[id] = Action(obj.get("isFavorite").asBoolean, token)
                }
            }
        }
        restored.putAll(actions)
        actions.putAll(restored)
        persist = write
    }

    @Synchronized
    fun enqueue(songId: String, liked: Boolean) {
        val id = songId.trim()
        if (id.isEmpty()) return
        actions.remove(id)
        actions[id] = Action(liked, UUID.randomUUID().toString())
        persist?.invoke(json())
    }

    @Synchronized
    fun contains(songId: String?): Boolean =
        if (songId == null) actions.isNotEmpty() else actions.containsKey(songId.trim())

    @Synchronized
    fun json(): String = gson.toJson(actions.map { (id, action) ->
        mapOf("songId" to id, "isFavorite" to action.liked, "token" to action.token)
    })

    @Synchronized
    fun acknowledge(id: String, token: String): Boolean {
        if (actions[id]?.token != token) return false
        actions.remove(id)
        persist?.invoke(json())
        return true
    }
}
