package com.xiaopang.naiwamusic.server

/** Only automatic substitution uses these tags. Keep ordinary catalog results (including covers). */
internal object AutomaticRecordingVersion {
    private val bracketedGuest = Regex("""[(\[{] *(?:featuring|feat|ft)(?:\. *| )([^()\[\]{}]+)[)\]}]""")
    private val trailingGuest = Regex("""(?: [-–—])? (?:featuring|feat|ft)(?:\. *| )([^()\[\]{}]+)(?=$|[(\[{])""")
    private val guestHint = Regex("""f(?:eat|t)|ｆ(?:ｅａｔ|ｔ)""", RegexOption.IGNORE_CASE)
    data class Credits(val title: String, val artists: String, val lead: String, val guests: List<String>)

    // Project the credits into the artist list for matching only. Keep the original title
    // for version tags and never let a guest name stand in for missing artist metadata.
    fun credits(title: String, artists: String): Credits {
        if (!guestHint.containsMatchIn(title) && !guestHint.containsMatchIn(artists)) {
            return Credits(title, artists, artists, emptyList())
        }
        val guests = mutableListOf<String>()
        fun collect(match: MatchResult): String {
            val guest = match.groupValues[1].trim()
            if (!guest.any { it.isLetterOrDigit() }) return match.value
            guests.add(guest)
            return " "
        }
        fun split(value: String) = MusicUnblockEngine.normalizeTrackText(value)
            .replace(bracketedGuest, ::collect).replace(trailingGuest, ::collect).trim()
        val song = split(title)
        val lead = split(artists)
        return Credits(song, (listOf(lead) + guests).joinToString(" / "), lead, guests)
    }

    private val ost = Regex("""电视剧|电影|影视|网剧|动画|动漫|主题曲|片头曲|片尾曲|插曲|推广曲|宣传曲|原声|(?<![a-z])ost(?![a-z])""")
    private val live = Regex("""现场|演唱会|音乐会|音乐汇|巡演|巡回|音乐节|巅峰之夜|颁奖典礼|国庆特辑""")
    private val ostLive = Regex("""现场版|演唱会|音乐汇|巡演""")
    private val dash = Regex("""\s+[-–—]\s+(.+)$""")
    // As in music-api.mts, retain the specific arrangement, not just a shared "alternate" tag.
    private val arrangement = Regex(
        """^(?:二胡|古筝|琵琶|小提琴|萨克斯)(?:独奏|演奏)?版?$|(?:弹唱|变音|变声|变调|变速|枪声|加速挑战|交谊舞|律动|教堂|氛围|电音|合唱|对唱|重生|超快)版$|^(?:\d*[男女](?:声|生)?|\d+(?:\.\d+)?[x倍])版$"""
    )
    private val qualifierRules = mapOf(
        "accompaniment" to Regex("""伴奏|消音|纯音乐|(?<![a-z])(?:instrumental|karaoke|ktv)(?![a-z])"""),
        "remix" to Regex("""(?<![a-z])(?:dj|remix|mix|slowed|sped up|speed up)(?![a-z])|串烧|混音|加速版|降调版|升调版"""),
        "cover" to Regex("""(?<![a-z])cover(?![a-z])|翻唱|翻自|改编|originally performed by|tribute version"""),
        "clip" to Regex("""片段|铃声|试听|高潮版|^mp3\.\d+$""")
    )
    private val nonOstRules = mapOf(
        "acapella" to Regex("""清唱|(?<![a-z])a\s*cap+pella(?![a-z])"""),
        "instrumental" to Regex("""钢琴(?:演奏)?版|钢琴曲|乐器版|吉他版|(?<![a-z])piano(?![a-z])"""),
        "rerecording" to Regex("""重录|重新录制|'s version|re[- ]?recorded"""),
        "spoken" to Regex("""自白版|旁白|解说|voice memo|commentary"""),
        "acoustic" to Regex("""不插电|(?<![a-z])(?:acoustic|stripped)(?![a-z])"""),
        "personalized" to Regex("""专属$|定制版"""),
        "radio" to Regex("""^(?:dj\s*)?电台(?:版|节目)?$|电台版|(?<![a-z])radio(?![a-z])"""),
        "healing" to Regex("""^治愈(?:系|版)?$|(?:治愈|热血\s*epic)\s*版"""),
        "spatial" to Regex("""环绕|(?<![a-z0-9])3d(?![a-z0-9])"""),
        "mandarin" to Regex("""^(?:国语|普通话|华语)(?:版)?$"""),
        "cantonese" to Regex("""^粤语(?:版)?$""")
    )

    fun tags(title: String): Set<String> {
        val normalized = MusicUnblockEngine.normalizeTrackText(title)
        val text = MusicUnblockEngine.stripBracketGroups(normalized).trim()
        val suffix = dash.find(text)
        val core = text.substring(0, suffix?.range?.first ?: text.length).trim()
        val qualifiers = MusicUnblockEngine.extractBracketGroupsContent(normalized).toMutableList()
        suffix?.groupValues?.get(1)?.let { qualifiers.add(it.trim()) }
        return buildSet {
            for (part in qualifiers) {
                val isOst = ost.containsMatchIn(part)
                val enLive = !part.contains("live action") && listOf("live", "concert", "unplugged").any {
                    MusicUnblockEngine.containsAsciiWord(part, it)
                }
                if (enLive || (if (isOst) ostLive else live).containsMatchIn(part)) add("live")
                for ((key, re) in qualifierRules) if (re.containsMatchIn(part)) add(key)
                if (!isOst) {
                    val compact = part.filterNot { it.isWhitespace() }
                    if (compact == "popmix" || arrangement.containsMatchIn(compact)) add("arrangement:" + compact.removeSuffix("版"))
                    for ((key, re) in nonOstRules) if (re.containsMatchIn(part)) add(key)
                }
            }
            if (core.endsWith("现场版") || core.endsWith("演唱会版") || core.endsWith("音乐汇版")) add("live")
            if (core.endsWith("伴奏版")) add("accompaniment")
            if (core.endsWith("电台版")) add("radio")
            if (core.endsWith("治愈版")) add("healing")
            if (core.endsWith("环绕版")) add("spatial")
        }
    }
}
