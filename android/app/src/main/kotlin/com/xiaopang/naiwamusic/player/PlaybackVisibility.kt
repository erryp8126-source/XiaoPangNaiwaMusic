package com.xiaopang.naiwamusic.player

/** Activity 生命周期和入队任务都在主线程执行，媒体服务也可能先于页面启动。 */
internal class PlaybackVisibility(
    private val post: (Runnable) -> Unit,
    private val canSync: () -> Boolean,
    private val sync: () -> Unit,
    private val enterBackground: () -> Unit
) {
    @Volatile
    var foreground = false
        private set

    private var revision = 0L

    fun update(resumed: Boolean) {
        foreground = resumed
        val current = ++revision
        // 冷启动由前端调用 audioGetActiveTrack() 接管，保留尚未送达的曲目。
        if (resumed && !canSync()) return
        post(Runnable {
            // 快速亮屏再熄屏时，较早的回调可能与最新状态同值，不能只比布尔值。
            if (current != revision) return@Runnable
            if (!resumed) enterBackground() else if (canSync()) sync()
        })
    }
}
