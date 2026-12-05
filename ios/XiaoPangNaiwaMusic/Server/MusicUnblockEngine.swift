import Foundation

struct UnblockResult {
    let url: String
    let br: Int
    let size: Int64
    let platform: String
}

/// iOS 内置多平台音源解析与无跨域 HTTP 代理引擎（完整对齐 Android MusicUnblockEngine.kt）
final class MusicUnblockEngine {
    static let defaultUA =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"

    static let defaultEnabledSources = ["pyncmd", "gdmusic", "migu", "kugou", "kuwo"]
    static let minValidAudioBytes: Int64 = 800 * 1024
    static let minShortTrackAudioBytes: Int64 = 80 * 1024
    static let shortTrackDurationThresholdMs: Int64 = 30_000
    static let minCandidatePassScore = 35
    static let rejectCandidateScore = Int.min
    private static let maxSearchCandidates = 8
    private static let maxProbingCandidates = 3

    static func decodeExternalTrackId(_ songId: String) -> (provider: String, rawId: String)? {
        let trimmed = songId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("ext_") else { return nil }
        let parts = trimmed.split(separator: "_", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        let provider = String(parts[1])
        guard provider == "joox" || provider == "migu" || provider == "qq" || provider == "generic" else { return nil }
        var b64 = String(parts[2]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        guard let data = Data(base64Encoded: b64),
              let decoded = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !decoded.isEmpty else { return nil }
        return (provider, decoded)
    }
    private static let headFallbackCodes: Set<Int> = [400, 403, 405, 501]
    private static let disallowedAudioContentTypes: Set<String> = [
        "text/html",
        "application/json",
        "application/xml",
        "text/plain",
        "text/xml"
    ]
    private static let liveVersionPattern = #"(?<![a-z])live(?![a-z])|现场"#
    private static let severeVersionPatterns = [
        #"(?<![a-z])dj(?![a-z])"#,
        #"(?<![a-z])remix(?![a-z])"#,
        #"(?<![a-z])cover(?![a-z])"#,
        #"(?<![a-z])instrumental(?![a-z])"#,
        #"(?<![a-z])karaoke(?![a-z])"#,
        #"(?<![a-z])ktv(?![a-z])"#,
        #"(?<![a-z])slowed(?![a-z])"#,
        #"(?<![a-z])sped\s+up(?![a-z])"#,
        #"(?<![a-z])speed\s+up(?![a-z])"#,
        "伴奏",
        "翻唱",
        "片段",
        "铃声",
        "纯音乐",
        "试听",
        "串烧",
        "高潮版"
    ]

    struct TrackCandidateInfo {
        let title: String
        let artists: String
        let durationMs: Int64
    }

    private static let tradChineseChars =
        "倫盤風愛約說楓軌跡雙節髮聽夢淚遠開門雲廣場蘭華寫給過還這裡裏來為時國樂聲響歡傷舊歲藍紅綠黃龍飛鳥魚樹葉園橋樓號點線網電話語詞詩畫書學師親媽爺兒孫邊頭臉氣鐵銀鐘鏡問聞陽陰陣際離難願顫飄飯飲館騎驚驗體麥齊齒龜傑軒駿凱偉輝麗靜櫻煙燈螢戀憶遺獨嘆轉輕錯鎖鑰斷絕溫暖濃淺漸滿漢灣濤潔潤溼無盡當異瘋癡睜見覺觸記許訴試誰談謝變讓讚貝貴買賣賞贏車輪輩辦辭達違遙選鄉鄰鋼錄鎮長閃閉閒間閣閱關隊階隨隱雜雞靈韓韻頁頂順須頑頓領顏題類顧顯養餘馬馳驅驟鮮鳴鳳鴉鶴鷹黨聖誕説擱頤戰東萬寧與實對會樣經動麼認總結終於從後隻個們沒別著現卻該應種視劇發蕭範絲臺檯颱藉儘衝嚮鬱豔甦臟齣妝掛灑淵潛灘爐爭牆猶獅獎環療眾礎禮禱稱穀競籌簽紀純紙級紛細紳紹絨莊蒼蓋蓮蔣蔭陳陸霧麵麪頃項頌預頒顆額顛島簡單蝸捲鳩鬥義綱術喬機塵棧廢課"
    private static let simpChineseChars =
        "伦盘风爱约说枫轨迹双节发听梦泪远开门云广场兰华写给过还这里里来为时国乐声响欢伤旧岁蓝红绿黄龙飞鸟鱼树叶园桥楼号点线网电话语词诗画书学师亲妈爷儿孙边头脸气铁银钟镜问闻阳阴阵际离难愿颤飘饭饮馆骑惊验体麦齐齿龟杰轩骏凯伟辉丽静樱烟灯萤恋忆遗独叹转轻错锁钥断绝温暖浓浅渐满汉湾涛洁润湿无尽当异疯痴睁见觉触记许诉试谁谈谢变让赞贝贵买卖赏赢车轮辈办辞达违遥选乡邻钢录镇长闪闭闲间阁阅关队阶随隐杂鸡灵韩韵页顶顺须顽顿领颜题类顾显养余马驰驱骤鲜鸣凤鸦鹤鹰党圣诞说搁颐战东万宁与实对会样经动么认总结终于从后只个们没别着现却该应种视剧发萧范丝台台台借尽冲向郁艳苏脏出妆挂洒渊潜滩炉争墙犹狮奖环疗众础礼祷称谷竞筹签纪纯纸级纷细绅绍绒庄苍盖莲蒋荫陈陆雾面面顷项颂预颁颗额颠岛简单蜗卷鸠斗义纲术乔机尘栈废课"
    private static let tradToSimpMap: [UnicodeScalar: UnicodeScalar] = {
        var map = [UnicodeScalar: UnicodeScalar]()
        for (t, s) in zip(tradChineseChars.unicodeScalars, simpChineseChars.unicodeScalars) {
            map[t] = s
        }
        return map
    }()

    static func foldTraditionalChinese(_ raw: String) -> String {
        guard !raw.isEmpty else { return "" }
        var out = String.UnicodeScalarView()
        out.reserveCapacity(raw.unicodeScalars.count)
        for s in raw.unicodeScalars {
            out.append(tradToSimpMap[s] ?? s)
        }
        return String(out)
    }

    static func normalizeTrackText(_ raw: String?) -> String {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return ""
        }
        let decoded = raw
            .replacingOccurrences(of: "&amp;", with: "&", options: .caseInsensitive)
            .replacingOccurrences(of: "&apos;", with: "'", options: .caseInsensitive)
            .replacingOccurrences(of: "&#39;", with: "'")
            .replacingOccurrences(of: "&quot;", with: "\"", options: .caseInsensitive)
            .replacingOccurrences(of: "&nbsp;", with: " ", options: .caseInsensitive)
        var out = String.UnicodeScalarView()
        out.reserveCapacity(decoded.unicodeScalars.count)
        for s in decoded.unicodeScalars {
            if s.value >= 0xFF01 && s.value <= 0xFF5E, let mapped = Unicode.Scalar(s.value - 0xFEE0) {
                out.append(mapped)
            } else if s.value == 0x3000 {
                out.append(Unicode.Scalar(0x20))
            } else if s.value == 0x3010 || s.value == 0x300C { // 【 「
                out.append(Unicode.Scalar(0x5B))
            } else if s.value == 0x3011 || s.value == 0x300D { // 】 」
                out.append(Unicode.Scalar(0x5D))
            } else if s.value == 0x300A || s.value == 0x300B { // 《 》
                out.append(Unicode.Scalar(0x20))
            } else {
                out.append(tradToSimpMap[s] ?? s)
            }
        }
        return String(out)
            .lowercased()
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func stripBracketSuffixes(_ normalized: String) -> String {
        guard !normalized.isEmpty else { return "" }
        let noBrackets = normalized.replacingOccurrences(
            of: #"\([^)]*\)|\[[^\]]*\]|\{[^\}]*\}"#,
            with: " ",
            options: .regularExpression
        )
        let noDash = noBrackets.replacingOccurrences(
            of: #"\s+-\s+(?:live|现场|dj|remix|伴奏|翻唱|cover|片段|铃声|纯音乐|instrumental|karaoke|ktv|试听|串烧|高潮版|slowed|sped\s+up|speed\s+up|ver\.?|version|edit|mix|acoustic).*$"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        let cleaned = noDash
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? normalized : cleaned
    }

    private static func compactTrackText(_ text: String) -> String {
        return String(text.filter { $0.isLetter || $0.isNumber }).lowercased()
    }

    private static func extractWordTokens(_ text: String) -> [String] {
        var tokens = [String]()
        var current = ""
        for ch in text {
            if ch.isLetter || ch.isNumber {
                current.append(ch.lowercased())
            } else {
                if current.count >= 2 { tokens.append(current) }
                current = ""
            }
        }
        if current.count >= 2 { tokens.append(current) }
        return tokens
    }

    private static func splitArtistTokens(_ artists: String?) -> [String] {
        let norm = normalizeTrackText(artists)
        guard !norm.isEmpty else { return [] }
        let separated = norm.replacingOccurrences(of: #"[\s/,&、+·;；|]+"#, with: "\n", options: .regularExpression)
        var seen = Set<String>()
        var result = [String]()
        for part in separated.split(separator: "\n") {
            let token = compactTrackText(stripBracketSuffixes(String(part)))
            if !token.isEmpty && !seen.contains(token) {
                seen.insert(token)
                result.append(token)
            }
        }
        return result
    }

    static func parseDurationToMs(_ raw: Any?) -> Int64 {
        guard let raw = raw else { return 0 }
        if let num = raw as? NSNumber {
            let v = num.doubleValue
            if !v.isFinite || v <= 0 { return 0 }
            return v < 10_000 ? Int64(v * 1000.0) : Int64(v)
        }
        let trimmed = "\(raw)".trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return 0 }
        if let regex = try? NSRegularExpression(pattern: #"^(\d+):(\d{1,2})(?::(\d{1,2}))?$"#),
           let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
           let r1 = Range(match.range(at: 1), in: trimmed),
           let r2 = Range(match.range(at: 2), in: trimmed),
           let p1 = Int64(trimmed[r1]),
           let p2 = Int64(trimmed[r2]) {
            if match.numberOfRanges > 3, let r3 = Range(match.range(at: 3), in: trimmed), let p3 = Int64(trimmed[r3]) {
                return (p1 * 3600 + p2 * 60 + p3) * 1000
            }
            return (p1 * 60 + p2) * 1000
        }
        if let v = Double(trimmed), v.isFinite, v > 0 {
            return v < 10_000 ? Int64(v * 1000.0) : Int64(v)
        }
        return 0
    }

    static func scoreCandidateMatch(
        targetTitle: String,
        targetArtists: String,
        expectedDurationMs: Int64,
        candidateTitle: String,
        candidateArtists: String,
        candidateDurationMs: Int64 = 0
    ) -> Int {
        let targetRawNorm = normalizeTrackText(targetTitle)
        let candRawNorm = normalizeTrackText(candidateTitle)
        let targetCoreStr = stripBracketSuffixes(targetRawNorm)
        let candCoreStr = stripBracketSuffixes(candRawNorm)

        let targetRawCompact = compactTrackText(targetRawNorm)
        let candRawCompact = compactTrackText(candRawNorm)
        let targetCore = compactTrackText(targetCoreStr).isEmpty ? targetRawCompact : compactTrackText(targetCoreStr)
        let candCore = compactTrackText(candCoreStr).isEmpty ? candRawCompact : compactTrackText(candCoreStr)

        var score = 0

        if !targetCore.isEmpty {
            if candCore.isEmpty { return rejectCandidateScore }
            if candCore == targetCore || (!candRawCompact.isEmpty && candRawCompact == targetRawCompact) {
                score += 60
                if candRawCompact == targetRawCompact { score += 10 }
            } else if targetCore.count >= 2 && candCore.contains(targetCore) {
                score += 42
            } else if candCore.count >= 2 && targetCore.contains(candCore) &&
                        Double(candCore.count) / Double(targetCore.count) >= 0.5 {
                score += 32
            } else {
                let targetTokens = extractWordTokens(targetCoreStr)
                if targetTokens.count >= 2 && targetTokens.allSatisfy({ candCore.contains($0) }) {
                    score += 30
                } else {
                    return rejectCandidateScore
                }
            }
        }

        let targetArtistTokens = splitArtistTokens(targetArtists)
        let candArtistTokens = splitArtistTokens(candidateArtists)
        if !targetArtistTokens.isEmpty && !candArtistTokens.isEmpty {
            let matchedCount = targetArtistTokens.filter { t in
                candArtistTokens.contains { c in
                    c == t || (min(c.count, t.count) >= 2 && (c.contains(t) || t.contains(c)))
                }
            }.count
            if matchedCount == targetArtistTokens.count {
                score += 40
            } else if matchedCount > 0 {
                score += 30
            } else {
                score -= 65
            }
        }

        let candLive = candRawNorm.range(of: liveVersionPattern, options: [.regularExpression, .caseInsensitive]) != nil
        let targetLive = targetRawNorm.range(of: liveVersionPattern, options: [.regularExpression, .caseInsensitive]) != nil
        if candLive && !targetLive {
            score -= 45
        }
        let hasUndesiredVersion = severeVersionPatterns.contains { pat in
            candRawNorm.range(of: pat, options: [.regularExpression, .caseInsensitive]) != nil &&
                targetRawNorm.range(of: pat, options: [.regularExpression, .caseInsensitive]) == nil
        }
        if hasUndesiredVersion {
            score -= 105
        }

        if expectedDurationMs > shortTrackDurationThresholdMs && candidateDurationMs > 0 {
            let diffMs = abs(candidateDurationMs - expectedDurationMs)
            let ratio = Double(diffMs) / Double(expectedDurationMs)
            if diffMs <= 15_000 {
                score += 25
            } else if ratio <= 0.20 {
                score += 10
            } else if ratio <= 0.35 {
                score -= 15
            } else {
                score -= 85
            }
        }

        return score
    }

    private static func rankCandidates(
        _ items: [[String: Any]],
        targetTitle: String,
        targetArtists: String,
        expectedDurationMs: Int64,
        extractor: ([String: Any]) -> TrackCandidateInfo
    ) -> [[String: Any]] {
        let scored: [(item: [String: Any], score: Int, index: Int)] = items.prefix(maxSearchCandidates).enumerated().compactMap { idx, item in
            let info = extractor(item)
            let s = scoreCandidateMatch(
                targetTitle: targetTitle,
                targetArtists: targetArtists,
                expectedDurationMs: expectedDurationMs,
                candidateTitle: info.title,
                candidateArtists: info.artists,
                candidateDurationMs: info.durationMs
            )
            return s >= minCandidatePassScore ? (item, s, idx) : nil
        }
        return scored.sorted { a, b in
            if a.score != b.score { return a.score > b.score }
            return a.index < b.index
        }.map { $0.item }
    }

    var syncHostsProvider: (() -> Set<String>)?

    private let redirectDelegate: SafeRedirectSessionDelegate
    private let session: URLSession
    private let customLxRedirectDelegate: SafeRedirectSessionDelegate
    private let customLxSession: URLSession
    private let syncRedirectDelegate: SafeRedirectSessionDelegate
    private let syncSession: URLSession
    private let mediaProbeRedirectDelegate: SafeRedirectSessionDelegate
    private let mediaProbeSession: URLSession

    init() {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 12
        cfg.timeoutIntervalForResource = 18
        cfg.httpShouldSetCookies = false
        let del = SafeRedirectSessionDelegate(allowedSuffixes: SafeHttpGuard.audioAndProxyAllowedDomains)
        self.redirectDelegate = del
        self.session = URLSession(configuration: cfg, delegate: del, delegateQueue: nil)
        let lxDel = SafeRedirectSessionDelegate(
            allowedSuffixes: nil,
            blockedSuffixes: SafeHttpGuard.customLxBlockedDomains
        )
        self.customLxRedirectDelegate = lxDel
        self.customLxSession = URLSession(configuration: cfg, delegate: lxDel, delegateQueue: nil)
        let probeDel = SafeRedirectSessionDelegate(allowedSuffixes: nil)
        self.mediaProbeRedirectDelegate = probeDel
        self.mediaProbeSession = URLSession(configuration: cfg, delegate: probeDel, delegateQueue: nil)
        let syncDel = SafeRedirectSessionDelegate(
            allowedSuffixes: nil,
            requireHttps: true
        )
        self.syncRedirectDelegate = syncDel
        self.syncSession = URLSession(configuration: cfg, delegate: syncDel, delegateQueue: nil)
    }

    func unblock(
        songId: String,
        songName: String,
        artists: String,
        enabledSources: [String] = MusicUnblockEngine.defaultEnabledSources,
        expectedDurationMs: Int64 = 0
    ) -> UnblockResult? {
        let keyword = "\(songName) \(artists)".trimmingCharacters(in: .whitespacesAndNewlines)
        guard !keyword.isEmpty || !songId.isEmpty else { return nil }

        if let decodedExt = Self.decodeExternalTrackId(songId), decodedExt.provider == "joox" {
            if let directExt = resolveDirectExternalUrl(provider: "joox", externalId: decodedExt.rawId, expectedDurationMs: expectedDurationMs),
               directExt.url.hasPrefix("http") {
                return directExt
            }
        }

        let isNumericSongId = !songId.isEmpty && songId.allSatisfy { $0.isNumber }
        let ordered = enabledSources.isEmpty ? Self.defaultEnabledSources : enabledSources
        for src in ordered {
            let res: UnblockResult?
            switch src.lowercased() {
            case "pyncmd":
                res = isNumericSongId ? searchPyncmd(songId: songId, expectedDurationMs: expectedDurationMs) : nil
            case "kuwo":
                res = keyword.isEmpty ? nil : searchKuwo(keyword: keyword, songName: songName, artists: artists, expectedDurationMs: expectedDurationMs)
            case "kugou":
                res = keyword.isEmpty ? nil : searchKugou(keyword: keyword, songName: songName, artists: artists, expectedDurationMs: expectedDurationMs)
            case "migu":
                res = keyword.isEmpty ? nil : searchMigu(keyword: keyword, songName: songName, artists: artists, expectedDurationMs: expectedDurationMs)
            case "gdmusic", "qq", "joox":
                res = keyword.isEmpty ? nil : searchGdMusic(keyword: keyword, songName: songName, artists: artists, expectedDurationMs: expectedDurationMs)
            default:
                res = nil
            }
            if let r = res, r.url.hasPrefix("http") {
                return r
            }
        }

        if !ordered.contains(where: { $0.lowercased() == "pyncmd" }), isNumericSongId {
            if let pyncmdFallback = searchPyncmd(songId: songId, expectedDurationMs: expectedDurationMs),
               pyncmdFallback.url.hasPrefix("http") {
                return pyncmdFallback
            }
        }
        if !ordered.contains(where: { $0.lowercased() == "gdmusic" }), !keyword.isEmpty {
            if let fallback = searchGdMusic(keyword: keyword, songName: songName, artists: artists, expectedDurationMs: expectedDurationMs),
               fallback.url.hasPrefix("http") {
                return fallback
            }
        }
        return nil
    }

    /// 精准网易云 ID 无损解析（对齐 @unblockneteasemusic/server pyncmd 通道）
    private func searchPyncmd(songId: String, expectedDurationMs: Int64 = 0) -> UnblockResult? {
        let cleanId = songId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, cleanId.allSatisfy({ $0.isNumber }) else { return nil }
        let baseUrl = "https://music-api.gdstudio.xyz/api.php"
        for br in ["999", "320"] {
            let urlEndpoint = "\(baseUrl)?types=url&source=netease&id=\(cleanId)&br=\(br)"
            guard let urlBody = httpGetGdText(urlEndpoint),
                  let urlObj = parseJsonObject(urlBody),
                  let rawUrl = urlObj["url"] as? String else { continue }
            let cleaned = rawUrl.replacingOccurrences(of: "\\", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
            if cleaned.hasPrefix("http") {
                let playUrl = cleaned.replacingOccurrences(
                    of: #"^http://([^/]*\.126\.net/)"#,
                    with: "https://$1",
                    options: [.regularExpression, .caseInsensitive]
                )
                guard checkAudioUrlReachable(playUrl, expectedDurationMs: expectedDurationMs) else { continue }
                let bitrate = ((urlObj["br"] as? Int) ?? 320) * 1000
                let size = (urlObj["size"] as? NSNumber)?.int64Value ?? 0
                return UnblockResult(url: playUrl, br: bitrate, size: size, platform: "pyncmd")
            }
        }
        return nil
    }

    static func parseKuwoSearchJson(_ rawBody: String) -> [String: Any]? {
        let trimmed = rawBody.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let direct = parseJsonDictStatic(trimmed) {
            return direct
        }
        let converted = convertSingleQuotedJsonToStandard(trimmed)
        return parseJsonDictStatic(converted)
    }

    private static func parseJsonDictStatic(_ raw: String) -> [String: Any]? {
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return obj
    }

    private static func convertSingleQuotedJsonToStandard(_ raw: String) -> String {
        let scalars = Array(raw.unicodeScalars)
        var out = String.UnicodeScalarView()
        out.reserveCapacity(scalars.count)
        var inDoubleQuote = false
        var inSingleQuote = false
        var escaped = false
        var i = 0
        while i < scalars.count {
            let ch = scalars[i]
            if inDoubleQuote {
                out.append(ch)
                if escaped {
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == "\"" {
                    inDoubleQuote = false
                }
            } else if inSingleQuote {
                if escaped {
                    if ch == "'" {
                        out.append("'")
                    } else {
                        out.append("\\")
                        out.append(ch)
                    }
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == "\"" {
                    out.append("\\")
                    out.append("\"")
                } else if ch == "'" {
                    var nextNonWs: UnicodeScalar? = nil
                    var j = i + 1
                    while j < scalars.count {
                        if !CharacterSet.whitespacesAndNewlines.contains(scalars[j]) {
                            nextNonWs = scalars[j]
                            break
                        }
                        j += 1
                    }
                    let closing = nextNonWs == nil || nextNonWs == "," || nextNonWs == ":" || nextNonWs == "}" || nextNonWs == "]"
                    if closing {
                        inSingleQuote = false
                        out.append("\"")
                    } else {
                        out.append("'")
                    }
                } else {
                    out.append(ch)
                }
            } else {
                if ch == "\"" {
                    inDoubleQuote = true
                    out.append(ch)
                } else if ch == "'" {
                    inSingleQuote = true
                    out.append("\"")
                } else {
                    out.append(ch)
                }
            }
            i += 1
        }
        return String(out)
    }

    private func searchKuwo(
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Int64 = 0
    ) -> UnblockResult? {
        let q = enc(keyword)
        let searchUrl = "http://search.kuwo.cn/r.s?all=\(q)&ft=music&rformat=json&encoding=utf8&pcjson=1&vipver=1&pn=0&rn=\(Self.maxSearchCandidates)"
        guard let body = httpGetText(searchUrl, headers: ["User-Agent": Self.defaultUA]),
              let root = Self.parseKuwoSearchJson(body),
              let list = root["abslist"] as? [[String: Any]], !list.isEmpty else {
            return nil
        }

        let ranked = Self.rankCandidates(list, targetTitle: songName, targetArtists: artists, expectedDurationMs: expectedDurationMs) { obj in
            let title = (obj["SONGNAME"] as? String) ?? (obj["NAME"] as? String) ?? ""
            let artistStr = (obj["ARTIST"] as? String) ?? ""
            let durMs = Self.parseDurationToMs(obj["DURATION"] ?? obj["duration"])
            return TrackCandidateInfo(title: title, artists: artistStr, durationMs: durMs)
        }

        for obj in ranked.prefix(Self.maxProbingCandidates) {
            guard let rawRid = obj["MUSICRID"] as? String else { continue }
            let rid = rawRid.hasPrefix("MUSIC_") ? String(rawRid.dropFirst(6)) : rawRid
            let urlApi = "https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=\(rid)&format=mp3"
            if let urlBody = httpGetText(urlApi, headers: ["User-Agent": Self.defaultUA]),
               let urlJson = parseJsonObject(urlBody),
               let playUrl = (urlJson["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               playUrl.hasPrefix("http"),
               checkAudioUrlReachable(playUrl, expectedDurationMs: expectedDurationMs) {
                return UnblockResult(url: playUrl, br: 320000, size: 0, platform: "kuwo")
            }

            let altApi = "http://www.kuwo.cn/api/v1/www/music/playUrl?mid=\(rid)&type=music&httpsStatus=1&br=320kmp3"
            if let altBody = httpGetText(altApi, headers: ["User-Agent": Self.defaultUA, "Referer": "http://www.kuwo.cn/"]),
               let altJson = parseJsonObject(altBody),
               let data = altJson["data"] as? [String: Any],
               let altUrl = (data["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               altUrl.hasPrefix("http"),
               checkAudioUrlReachable(altUrl, expectedDurationMs: expectedDurationMs) {
                return UnblockResult(url: altUrl, br: 320000, size: 0, platform: "kuwo")
            }
        }
        return nil
    }

    private func searchKugou(
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Int64 = 0
    ) -> UnblockResult? {
        let q = enc(keyword)
        let searchUrl = "http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=\(q)&page=1&pagesize=\(Self.maxSearchCandidates)&showtype=1"
        guard let body = httpGetText(searchUrl, headers: ["User-Agent": Self.defaultUA]),
              let root = parseJsonObject(body),
              let data = root["data"] as? [String: Any],
              let info = data["info"] as? [[String: Any]] else {
            return nil
        }

        let ranked = Self.rankCandidates(info, targetTitle: songName, targetArtists: artists, expectedDurationMs: expectedDurationMs) { obj in
            let origTitle = (obj["songname_original"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let sTitle = (obj["songname"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let fTitle = (obj["filename"] as? String) ?? ""
            let title = !origTitle.isEmpty ? origTitle : (!sTitle.isEmpty ? sTitle : fTitle)
            let artistStr = (obj["singername"] as? String) ?? ""
            let durMs = Self.parseDurationToMs(obj["duration"] ?? obj["timelength"])
            return TrackCandidateInfo(title: title, artists: artistStr, durationMs: durMs)
        }

        for obj in ranked.prefix(Self.maxProbingCandidates) {
            let h320 = (obj["320hash"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let hStd = (obj["hash"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let hash = !h320.isEmpty ? h320 : hStd
            if hash.isEmpty { continue }
            let albumId = "\(obj["album_id"] ?? "")"
            let playApi = "https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=\(hash)&album_id=\(albumId)&mid=1"
            guard let playBody = httpGetText(playApi, headers: [
                "User-Agent": Self.defaultUA,
                "Cookie": "kg_mid=2333; kg_dfid=2333"
            ]),
            let playJson = parseJsonObject(playBody),
            let pData = playJson["data"] as? [String: Any] else { continue }

            let primary = (pData["play_url"] as? String) ?? ""
            let backup = (pData["play_backup_url"] as? String) ?? ""
            let chosen = primary.hasPrefix("http") ? primary : (backup.hasPrefix("http") ? backup : "")
            if !chosen.isEmpty, checkAudioUrlReachable(chosen, expectedDurationMs: expectedDurationMs) {
                return UnblockResult(url: chosen, br: 320000, size: 0, platform: "kugou")
            }
        }
        return nil
    }

    private func searchMigu(
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Int64 = 0
    ) -> UnblockResult? {
        let q = enc(keyword)
        let searchUrl = "https://pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do?text=\(q)&pageNo=1&pageSize=\(Self.maxSearchCandidates)&searchSwitch=%7B%22song%22%3A1%7D"
        guard let body = httpGetText(searchUrl, headers: [
            "User-Agent": Self.defaultUA,
            "Referer": "https://m.music.migu.cn/",
            "channel": "0140210"
        ]),
        let root = parseJsonObject(body),
        let songRes = root["songResultData"] as? [String: Any],
        let resultList = songRes["result"] as? [[String: Any]] else {
            return nil
        }

        let ranked = Self.rankCandidates(resultList, targetTitle: songName, targetArtists: artists, expectedDurationMs: expectedDurationMs) { obj in
            let title = (obj["name"] as? String) ?? (obj["songName"] as? String) ?? ""
            let singersArr = obj["singers"] as? [[String: Any]]
            let singerJoined = singersArr?.compactMap { $0["name"] as? String }.joined(separator: " ") ?? ""
            let artistStr = !singerJoined.isEmpty ? singerJoined : ((obj["singer"] as? String) ?? "")
            let durMs = Self.parseDurationToMs(obj["duration"] ?? obj["length"] ?? obj["songTime"])
            return TrackCandidateInfo(title: title, artists: artistStr, durationMs: durMs)
        }

        for obj in ranked.prefix(Self.maxProbingCandidates) {
            guard let contentId = obj["contentId"] as? String,
                  let copyrightId = obj["copyrightId"] as? String else { continue }
            let urlApi = "https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?copyrightId=\(copyrightId)&resourceType=2"
            if let urlBody = httpGetText(urlApi, headers: ["User-Agent": Self.defaultUA]),
               let uRoot = parseJsonObject(urlBody),
               let resArr = uRoot["resource"] as? [[String: Any]],
               let first = resArr.first {
                let formats = (first["newRateFormats"] as? [[String: Any]]) ?? (first["rateFormats"] as? [[String: Any]]) ?? []
                for f in formats.reversed() {
                    guard let rawPath = (f["androidUrl"] as? String) ?? (f["url"] as? String) else { continue }
                    let finalUrl = rawPath.replacingOccurrences(
                        of: #"ftp://[^/]+"#,
                        with: "https://freetyst.nf.migu.cn",
                        options: .regularExpression
                    )
                    if finalUrl.hasPrefix("http"), checkAudioUrlReachable(finalUrl, expectedDurationMs: expectedDurationMs) {
                        return UnblockResult(url: finalUrl, br: 320000, size: 0, platform: "migu")
                    }
                }
            }
            let direct = "https://app.pd.nf.migu.cn/MIGUM3.0/v1.0/content/sub/listenSong.do?channel=mx&copyrightId=\(copyrightId)&contentId=\(contentId)&toneFlag=HQ&resourceType=2&userId=15548614588710179085069&netType=00"
            if checkAudioUrlReachable(direct, expectedDurationMs: expectedDurationMs) {
                return UnblockResult(url: direct, br: 320000, size: 0, platform: "migu")
            }
        }
        return nil
    }

    private func searchGdMusic(
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Int64 = 0
    ) -> UnblockResult? {
        let sources = ["joox", "netease"]
        let baseUrl = "https://music-api.gdstudio.xyz/api.php"
        for source in sources {
            let searchUrl = "\(baseUrl)?types=search&source=\(source)&name=\(enc(keyword))&count=\(Self.maxSearchCandidates)&pages=1"
            guard let body = httpGetGdText(searchUrl),
                  let data = body.data(using: .utf8),
                  let arr = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] else { continue }
            let ranked = Self.rankCandidates(arr, targetTitle: songName, targetArtists: artists, expectedDurationMs: expectedDurationMs) { item in
                let title = (item["name"] as? String) ?? ""
                let artistStr: String
                if let strArr = item["artist"] as? [String] {
                    artistStr = strArr.joined(separator: " ")
                } else if let objArr = item["artist"] as? [[String: Any]] {
                    artistStr = objArr.compactMap { $0["name"] as? String }.joined(separator: " ")
                } else {
                    artistStr = (item["artist"] as? String) ?? ""
                }
                let durMs = Self.parseDurationToMs(item["duration"] ?? item["dt"] ?? item["time"])
                return TrackCandidateInfo(title: title, artists: artistStr, durationMs: durMs)
            }
            for item in ranked.prefix(Self.maxProbingCandidates) {
                let trackId = "\(item["id"] ?? "")"
                if trackId.isEmpty { continue }
                let trackSource = (item["source"] as? String) ?? source
                let urlEndpoint = "\(baseUrl)?types=url&source=\(trackSource)&id=\(trackId)&br=999"
                guard let urlBody = httpGetGdText(urlEndpoint),
                      let urlObj = parseJsonObject(urlBody),
                      let rawUrl = urlObj["url"] as? String else { continue }
                let playUrl = rawUrl.replacingOccurrences(of: "\\", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
                if playUrl.hasPrefix("http"), checkAudioUrlReachable(playUrl, expectedDurationMs: expectedDurationMs) {
                    let br = ((urlObj["br"] as? Int) ?? 320) * 1000
                    let size = (urlObj["size"] as? NSNumber)?.int64Value ?? 0
                    return UnblockResult(url: playUrl, br: br, size: size, platform: "gdmusic:\(trackSource)")
                }
            }
        }
        return nil
    }

    static func isSafePublicHttpUrl(_ url: URL) -> Bool {
        return SafeHttpGuard.validateUrlAndResolve(url, allowedSuffixes: SafeHttpGuard.audioAndProxyAllowedDomains)
    }

    func proxyHttpRequest(
        url: String,
        method: String = "GET",
        headers: [String: String] = [:],
        body: String? = nil,
        form: [String: String]? = nil,
        timeoutMs: Double = 15000,
        isCustomLx: Bool = false,
        isSyncRequest: Bool = false
    ) -> [String: Any] {
        guard let nsUrl = URL(string: url) else {
            return ["statusCode": 403, "headers": [:], "body": "Blocked non-allowlisted or unsafe URL", "finalUrl": url]
        }
        let savedSyncHosts = syncHostsProvider?() ?? []
        let lxBlocked = SafeHttpGuard.customLxBlockedDomains.union(savedSyncHosts)
        let isAllowed: Bool
        if isCustomLx {
            isAllowed = SafeHttpGuard.validateCustomLxUrlAndResolve(nsUrl, blockedSuffixes: lxBlocked)
        } else if isSyncRequest {
            isAllowed = SafeHttpGuard.validateSyncUrlAndResolve(nsUrl, allowedSyncHosts: savedSyncHosts)
        } else {
            isAllowed = Self.isSafePublicHttpUrl(nsUrl)
        }
        guard isAllowed else {
            return [
                "statusCode": 403,
                "headers": [:],
                "body": isCustomLx
                    ? "Blocked unsafe or restricted LX URL"
                    : isSyncRequest
                        ? "Blocked non-allowlisted or non-HTTPS sync URL"
                        : "Blocked non-allowlisted or unsafe URL",
                "finalUrl": url
            ]
        }

        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = max(3.0, timeoutMs / 1000.0)
        cfg.timeoutIntervalForResource = max(5.0, timeoutMs / 1000.0 + 2.0)
        cfg.httpShouldSetCookies = false

        var req = URLRequest(url: nsUrl, timeoutInterval: max(3.0, timeoutMs / 1000.0))
        let upper = method.uppercased()
        req.httpMethod = upper

        var hasUa = false
        var contentType: String?
        for (k, v) in headers {
            if k.lowercased() == "user-agent" { hasUa = true }
            if k.lowercased() == "content-type" { contentType = v }
            req.setValue(v, forHTTPHeaderField: k)
        }
        if !hasUa {
            req.setValue(Self.defaultUA, forHTTPHeaderField: "User-Agent")
        }

        if upper != "GET" && upper != "HEAD" {
            if let form = form {
                let formStr = form.map { "\(enc($0.key))=\(enc($0.value))" }.joined(separator: "&")
                req.httpBody = formStr.data(using: .utf8)
                if contentType == nil {
                    req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
                }
            } else if let body = body {
                req.httpBody = body.data(using: .utf8)
                if contentType == nil {
                    req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
                }
            }
        }

        let sem = DispatchSemaphore(value: 0)
        var respData: Data?
        var httpResp: HTTPURLResponse?
        var finalUrl = url

        let targetSession: URLSession
        if isCustomLx {
            let lxDel = SafeRedirectSessionDelegate(
                allowedSuffixes: nil,
                dynamicBlockedSuffixesProvider: { [weak self] in
                    SafeHttpGuard.customLxBlockedDomains.union(self?.syncHostsProvider?() ?? [])
                }
            )
            targetSession = URLSession(configuration: cfg, delegate: lxDel, delegateQueue: nil)
        } else if isSyncRequest {
            let syncDel = SafeRedirectSessionDelegate(
                allowedSuffixes: nil,
                requireHttps: true,
                dynamicSyncHostsProvider: { [weak self] in
                    self?.syncHostsProvider?() ?? []
                }
            )
            targetSession = URLSession(configuration: cfg, delegate: syncDel, delegateQueue: nil)
        } else {
            targetSession = session
        }
        let task = targetSession.dataTask(with: req) { data, response, _ in
            respData = data
            httpResp = response as? HTTPURLResponse
            if let u = response?.url?.absoluteString { finalUrl = u }
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + max(5.0, timeoutMs / 1000.0 + 2.0))
        if isCustomLx || isSyncRequest {
            targetSession.finishTasksAndInvalidate()
        }

        let rawText = respData.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        var respHeaders = [String: String]()
        if let all = httpResp?.allHeaderFields {
            for (k, v) in all {
                respHeaders["\(k)".lowercased()] = "\(v)"
            }
        }

        var parsedBody: Any = rawText
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        if (trimmed.hasPrefix("{") || trimmed.hasPrefix("[")),
           let d = trimmed.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: d) {
            parsedBody = obj
        }

        return [
            "statusCode": httpResp?.statusCode ?? 502,
            "headers": respHeaders,
            "body": parsedBody,
            "finalUrl": finalUrl
        ]
    }

    private func resolveMinValidAudioBytes(_ expectedDurationMs: Int64) -> Int64 {
        if expectedDurationMs > 0 && expectedDurationMs < Self.shortTrackDurationThresholdMs {
            return Self.minShortTrackAudioBytes
        }
        return Self.minValidAudioBytes
    }

    private func isSuspiciousKuwoPlaceholderUrl(_ url: String) -> Bool {
        let lower = url.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard lower.contains("kuwo") || lower.contains("kwcdn") else { return false }
        let comps = URLComponents(string: lower)
        let target = "\(comps?.path ?? "")?\(comps?.query ?? "")"
        let checkStr = target == "?" ? lower : target
        let pattern = #"(^|[/?&_=-])(audition|shiting|tishi|viptip|vip[_-]?tip|free[_-]?tip|notice|prompt|trylisten|try[_-]?listen|preview)([/?&_=.-]|$)"#
        return checkStr.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private func parseTotalBytesFromHeaders(
        statusCode: Int,
        contentLengthHeader: String?,
        contentRangeHeader: String?
    ) -> Int64? {
        if statusCode == 206 {
            let range = (contentRangeHeader ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard let regex = try? NSRegularExpression(pattern: #"bytes\s+\d+-\d+/(\d+)"#, options: [.caseInsensitive]),
                  let match = regex.firstMatch(in: range, range: NSRange(range.startIndex..., in: range)),
                  match.numberOfRanges > 1,
                  let totalRange = Range(match.range(at: 1), in: range) else {
                return nil
            }
            return Int64(range[totalRange])
        }
        guard let cl = contentLengthHeader?.trimmingCharacters(in: .whitespacesAndNewlines) else {
            return nil
        }
        return Int64(cl)
    }

    private func isDisallowedAudioContentType(_ contentType: String?) -> Bool {
        let normalized = (contentType ?? "")
            .split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
            .first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        if normalized.isEmpty { return false }
        return Self.disallowedAudioContentTypes.contains(normalized)
    }

    func checkAudioUrlReachable(_ url: String, expectedDurationMs: Int64 = 0) -> Bool {
        if isSuspiciousKuwoPlaceholderUrl(url) { return false }
        guard let u = URL(string: url), SafeHttpGuard.validatePublicHttpUrlAndResolve(u) else { return false }
        let minValidBytes = resolveMinValidAudioBytes(expectedDurationMs)

        var headReq = URLRequest(url: u, timeoutInterval: 8)
        headReq.httpMethod = "HEAD"
        headReq.setValue(Self.defaultUA, forHTTPHeaderField: "User-Agent")
        let headSem = DispatchSemaphore(value: 0)
        var headOk = false
        var shouldFallbackToRangeGet = false

        mediaProbeSession.dataTask(with: headReq) { _, resp, _ in
            if let http = resp as? HTTPURLResponse {
                let ct = http.value(forHTTPHeaderField: "Content-Type")
                if !self.isDisallowedAudioContentType(ct) {
                    if (200...299).contains(http.statusCode) {
                        if let totalBytes = self.parseTotalBytesFromHeaders(
                            statusCode: http.statusCode,
                            contentLengthHeader: http.value(forHTTPHeaderField: "Content-Length"),
                            contentRangeHeader: http.value(forHTTPHeaderField: "Content-Range")
                        ), totalBytes > 0 {
                            headOk = totalBytes >= minValidBytes
                        } else {
                            shouldFallbackToRangeGet = true
                        }
                    } else if Self.headFallbackCodes.contains(http.statusCode) {
                        shouldFallbackToRangeGet = true
                    }
                }
            }
            headSem.signal()
        }.resume()
        _ = headSem.wait(timeout: .now() + 9)

        if headOk { return true }
        if !shouldFallbackToRangeGet { return false }

        var rangeReq = URLRequest(url: u, timeoutInterval: 8)
        rangeReq.httpMethod = "GET"
        rangeReq.setValue(Self.defaultUA, forHTTPHeaderField: "User-Agent")
        rangeReq.setValue("bytes=0-1", forHTTPHeaderField: "Range")
        let rangeSem = DispatchSemaphore(value: 0)
        var rangeOk = false

        mediaProbeSession.dataTask(with: rangeReq) { _, resp, _ in
            if let http = resp as? HTTPURLResponse,
               http.statusCode == 200 || http.statusCode == 206 {
                let ct = http.value(forHTTPHeaderField: "Content-Type")
                if !self.isDisallowedAudioContentType(ct) {
                    if let totalBytes = self.parseTotalBytesFromHeaders(
                        statusCode: http.statusCode,
                        contentLengthHeader: http.value(forHTTPHeaderField: "Content-Length"),
                        contentRangeHeader: http.value(forHTTPHeaderField: "Content-Range")
                    ) {
                        rangeOk = totalBytes >= minValidBytes
                    } else {
                        rangeOk = true
                    }
                }
            }
            rangeSem.signal()
        }.resume()
        _ = rangeSem.wait(timeout: .now() + 9)
        return rangeOk
    }

    private func httpGetGdText(_ url: String) -> String? {
        guard let u = URL(string: url), Self.isSafePublicHttpUrl(u) else { return nil }
        let headers = gdHeaders()
        for attempt in 0..<2 {
            var req = URLRequest(url: u, timeoutInterval: 10)
            req.httpMethod = "GET"
            for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
            let sem = DispatchSemaphore(value: 0)
            var result: String?
            var retryableStatus = false
            session.dataTask(with: req) { data, resp, _ in
                if let http = resp as? HTTPURLResponse {
                    if http.statusCode == 503 || http.statusCode == 429 {
                        retryableStatus = true
                    } else if (200...299).contains(http.statusCode), let d = data {
                        result = String(data: d, encoding: .utf8)
                    }
                }
                sem.signal()
            }.resume()
            _ = sem.wait(timeout: .now() + 12)
            if let text = result { return text }
            if retryableStatus && attempt == 0 {
                Thread.sleep(forTimeInterval: 0.45)
                continue
            }
            return nil
        }
        return nil
    }

    private func httpGetText(_ url: String, headers: [String: String]) -> String? {
        guard let u = URL(string: url), Self.isSafePublicHttpUrl(u) else { return nil }
        var req = URLRequest(url: u, timeoutInterval: 10)
        req.httpMethod = "GET"
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        let sem = DispatchSemaphore(value: 0)
        var result: String?
        session.dataTask(with: req) { data, resp, _ in
            if let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode),
               let d = data {
                result = String(data: d, encoding: .utf8)
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 12)
        return result
    }

    private func parseJsonObject(_ text: String) -> [String: Any]? {
        guard let d = text.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    }

    private func gdHeaders() -> [String: String] {
        return [
            "User-Agent": Self.defaultUA,
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Referer": "https://music.gdstudio.xyz/",
            "Origin": "https://music.gdstudio.xyz"
        ]
    }

    private func resolveDirectExternalUrl(provider: String, externalId: String, expectedDurationMs: Int64 = 0) -> UnblockResult? {
        guard provider == "joox", !externalId.isEmpty else { return nil }
        let baseUrl = "https://music-api.gdstudio.xyz/api.php"
        let urlEndpoint = "\(baseUrl)?types=url&source=joox&id=\(enc(externalId))&br=320"
        guard let urlBody = httpGetGdText(urlEndpoint),
              let urlObj = parseJsonObject(urlBody),
              let rawUrl = urlObj["url"] as? String else { return nil }
        let cleaned = rawUrl.replacingOccurrences(of: "\\", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("http"), checkAudioUrlReachable(cleaned, expectedDurationMs: expectedDurationMs) {
            let resolvedBr = ((urlObj["br"] as? Int) ?? 320) * 1000
            let size = (urlObj["size"] as? NSNumber)?.int64Value ?? 0
            return UnblockResult(url: cleaned, br: resolvedBr, size: size, platform: "gdmusic:joox")
        }
        return nil
    }

    private func getCatalogText(_ url: String, headers: [String: String]) throws -> String {
        guard let address = URL(string: url), Self.isSafePublicHttpUrl(address) else {
            throw CatalogSearchError.invalidResponse
        }
        var request = URLRequest(url: address, timeoutInterval: 6.5)
        for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
        let done = DispatchSemaphore(value: 0)
        var result: Result<String, Error> = .failure(CatalogSearchError.invalidResponse)
        let task = session.dataTask(with: request) { data, response, error in
            if let error = error {
                result = .failure(error)
            } else if let status = (response as? HTTPURLResponse)?.statusCode,
                      (200...299).contains(status), let data = data, let body = String(data: data, encoding: .utf8) {
                result = .success(body)
            }
            done.signal()
        }
        task.resume()
        if done.wait(timeout: .now() + 7) == .timedOut {
            task.cancel()
            throw URLError(.timedOut)
        }
        return try result.get()
    }

    func searchMiguCatalogPage(keywords: String, page: Int = 1, limit: Int = 30) throws -> CatalogPage {
        let cleanKeywords = String(keywords.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        guard !cleanKeywords.isEmpty else { throw CatalogSearchError.invalidResponse }
        let safePage = max(1, min(10, page))
        let safeLimit = max(1, min(50, limit))
        let effectiveLimit = min(safeLimit, 20)
        let searchUrl = "https://pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do?text=\(enc(cleanKeywords))&pageNo=\(safePage)&pageSize=\(effectiveLimit)&searchSwitch=\(enc("{\"song\":1}"))"
        let body = try getCatalogText(searchUrl, headers: ["User-Agent": Self.defaultUA, "Accept": "application/json, text/plain, */*"])
        guard let root = parseJsonObject(body),
              let songResultData = root["songResultData"] as? [String: Any],
              let list = songResultData["result"] as? [[String: Any]] else {
            throw CatalogSearchError.invalidResponse
        }
        var out = [[String: Any]]()
        for s in list {
            let rawTrackId = ((s["copyrightId"] as? String) ?? (s["contentId"] as? String) ?? (s["id"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let trackId = String(rawTrackId.prefix(160))
            let name = String(((s["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(120))
            if trackId.isEmpty || name.isEmpty { continue }
            let singers = (s["singers"] as? [[String: Any]]) ?? []
            let artistItems: [[String: Any]] = singers.compactMap { a in
                let an = ((a["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                return an.isEmpty ? nil : ["id": 0, "name": String(an.prefix(60))]
            }
            let artists = artistItems.isEmpty ? [["id": 0, "name": "未知歌手"]] : artistItems
            let imgItems = (s["imgItems"] as? [[String: Any]]) ?? []
            let rawImg = ((imgItems.first?["img"] as? String) ?? (imgItems.last?["img"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let picUrl = rawImg.lowercased().hasPrefix("http://") ? "https://" + rawImg.dropFirst(7) : rawImg
            let albumName = String((((s["albums"] as? [[String: Any]])?.first?["name"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines).prefix(120))
            out.append([
                "provider": "migu",
                "trackId": trackId,
                "picUrl": picUrl,
                "name": name,
                "artists": artists,
                "album": albumName,
                "dt": Self.parseDurationToMs(s["duration"] ?? s["length"] ?? s["songTime"])
            ])
        }
        return CatalogPage(songs: out, full: list.count >= effectiveLimit)
    }

    func searchJooxCatalogPage(keywords: String, page: Int = 1, limit: Int = 30) throws -> CatalogPage {
        let cleanKeywords = String(keywords.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        guard !cleanKeywords.isEmpty else { throw CatalogSearchError.invalidResponse }
        let safePage = max(1, min(10, page))
        let safeLimit = max(1, min(50, limit))
        let searchUrl = "https://music-api.gdstudio.xyz/api.php?types=search&source=joox&name=\(enc(cleanKeywords))&count=\(safeLimit)&pages=\(safePage)"
        let body = try getCatalogText(searchUrl, headers: gdHeaders())
        guard let data = body.data(using: .utf8),
              let arr = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] else {
            throw CatalogSearchError.invalidResponse
        }
        var out = [[String: Any]]()
        let picHexSet = CharacterSet(charactersIn: "0123456789abcdefABCDEF")
        for item in arr {
            let rawTrackId = ((item["url_id"] as? String) ?? (item["id"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let trackId = String(rawTrackId.prefix(160))
            let name = String(((item["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(120))
            if trackId.isEmpty || name.isEmpty { continue }

            var artistNames = [String]()
            if let strArr = item["artist"] as? [String] {
                artistNames = strArr.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            } else if let objArr = item["artist"] as? [[String: Any]] {
                artistNames = objArr.compactMap { ($0["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            } else if let s = item["artist"] as? String, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                artistNames = [s.trimmingCharacters(in: .whitespacesAndNewlines)]
            }
            let artists: [[String: Any]] = artistNames.isEmpty
                ? [["id": 0, "name": "未知歌手"]]
                : artistNames.map { ["id": 0, "name": String($0.prefix(60))] }

            let picId = String(((item["pic_id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
            let lyricId = String(((item["lyric_id"] as? String) ?? (item["id"] as? String) ?? trackId).trimmingCharacters(in: .whitespacesAndNewlines).prefix(160))
            let isHexPic = picId.count >= 8 && picId.count <= 40 && picId.unicodeScalars.allSatisfy { picHexSet.contains($0) }
            let picUrl = isHexPic ? "https://image.joox.com/JOOXcover/0/\(picId)/500" : ""
            let album = String(((item["album"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(120))
            let dt = Self.parseDurationToMs(item["duration"] ?? item["dt"] ?? item["time"])

            out.append([
                "provider": "joox",
                "trackId": trackId,
                "picId": picId,
                "lyricId": lyricId,
                "picUrl": picUrl,
                "name": name,
                "artists": artists,
                "album": album,
                "dt": dt
            ])
        }
        return CatalogPage(songs: out, full: arr.count >= safeLimit)
    }

    func fetchExternalLyric(provider: String, lyricId: String, songName: String, artist: String) -> (lyric: String, tlyric: String) {
        func fetchJooxById(_ idVal: String) -> (String, String)? {
            guard !idVal.isEmpty else { return nil }
            let url = "https://music-api.gdstudio.xyz/api.php?types=lyric&source=joox&id=\(enc(idVal))"
            guard let body = httpGetGdText(url),
                  let obj = parseJsonObject(body) else { return nil }
            let lrc = (obj["lyric"] as? String) ?? ""
            let tLrc = (obj["tlyric"] as? String) ?? ""
            return lrc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : (lrc, tLrc)
        }

        if provider.lowercased() == "joox", !lyricId.isEmpty, let direct = fetchJooxById(lyricId) {
            return direct
        }
        if !songName.isEmpty {
            let query = "\(songName) \(artist)".trimmingCharacters(in: .whitespacesAndNewlines)
            let candidates = (try? searchJooxCatalogPage(keywords: query, page: 1, limit: 5).songs) ?? []
            if !candidates.isEmpty {
                let ranked = Self.rankCandidates(candidates, targetTitle: songName, targetArtists: artist, expectedDurationMs: 0) { c in
                    let ar = (c["artists"] as? [[String: Any]])?.compactMap { $0["name"] as? String }.joined(separator: " ") ?? ""
                    return TrackCandidateInfo(
                        title: (c["name"] as? String) ?? "",
                        artists: ar,
                        durationMs: (c["dt"] as? Int64) ?? 0
                    )
                }
                let top = ranked.first ?? candidates[0]
                let topId = ((top["lyricId"] as? String)?.isEmpty == false ? (top["lyricId"] as? String) : (top["trackId"] as? String)) ?? ""
                if let fallback = fetchJooxById(topId) {
                    return fallback
                }
            }
        }
        return ("", "")
    }

    private func enc(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}
