import Foundation

struct UnblockResult {
    let url: String
    let br: Int
    let size: Int64
    let platform: String
    var verified: Bool = true
    var fromCache: Bool = false
}

/// iOS 内置多平台音源解析与无跨域 HTTP 代理引擎（完整对齐 Android MusicUnblockEngine.kt）
final class MusicUnblockEngine {
    final class WorkerCancelToken {
        private let lock = NSLock()
        private var _cancelled = false
        private var callbacks: [() -> Void] = []
        let skipProbe: Bool

        init(skipProbe: Bool = false) {
            self.skipProbe = skipProbe
        }

        var isCancelled: Bool {
            lock.lock()
            defer { lock.unlock() }
            return _cancelled
        }

        func register(_ onCancel: @escaping () -> Void) {
            lock.lock()
            if _cancelled {
                lock.unlock()
                onCancel()
                return
            }
            callbacks.append(onCancel)
            lock.unlock()
        }

        func cancelAll() {
            lock.lock()
            guard !_cancelled else {
                lock.unlock()
                return
            }
            _cancelled = true
            let toRun = callbacks
            callbacks.removeAll()
            lock.unlock()
            for cb in toRun {
                cb()
            }
        }
    }

    final class SourceHealthTracker {
        private struct State {
            var consecutiveFailures: Int = 0
            var cooldownUntilMs: Int64 = 0
        }

        private let failureThreshold: Int
        private let cooldownMs: Int64
        private let clockMs: () -> Int64
        private let lock = NSLock()
        private var states: [String: State] = [:]

        init(
            failureThreshold: Int = MusicUnblockEngine.sourceFailureThreshold,
            cooldownMs: Int64 = MusicUnblockEngine.sourceCooldownMs,
            clockMs: @escaping () -> Int64
        ) {
            self.failureThreshold = failureThreshold
            self.cooldownMs = cooldownMs
            self.clockMs = clockMs
        }

        static func normalizeSourceKey(_ raw: String) -> String {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if trimmed == "qq" || trimmed == "joox" { return "gdmusic" }
            return trimmed
        }

        static func serviceKey(_ source: String) -> String {
            let key = normalizeSourceKey(source)
            return key == "pyncmd" ? "gdmusic" : key
        }

        static func independentFirst(_ sources: [String]) -> [String] {
            guard sources.count > 2, sources.prefix(2).allSatisfy({ serviceKey($0) == "gdmusic" }),
                  let independent = sources.firstIndex(where: { serviceKey($0) != "gdmusic" }) else { return sources }
            var result = sources
            let next = result.remove(at: independent)
            result.insert(next, at: 1)
            return result
        }

        func recordGdConnection(_ ok: Bool) {
            if ok { recordSuccess("gd-transport") } else { recordFailure("gd-transport") }
        }

        func isCoolingDown(_ source: String) -> Bool {
            if Self.serviceKey(source) == "gdmusic" && isCoolingDown("gd-transport") { return true }
            let key = Self.normalizeSourceKey(source)
            guard !key.isEmpty else { return false }
            let now = clockMs()
            lock.lock()
            defer { lock.unlock() }
            guard var st = states[key], st.cooldownUntilMs > 0 else { return false }
            if now >= st.cooldownUntilMs {
                st.consecutiveFailures = 0
                st.cooldownUntilMs = 0
                states[key] = st
                return false
            }
            return true
        }

        func recordSuccess(_ source: String) {
            let key = Self.normalizeSourceKey(source)
            guard !key.isEmpty else { return }
            lock.lock()
            states[key] = State(consecutiveFailures: 0, cooldownUntilMs: 0)
            lock.unlock()
        }

        func recordFailure(_ source: String) {
            let key = Self.normalizeSourceKey(source)
            guard !key.isEmpty else { return }
            let now = clockMs()
            lock.lock()
            var st = states[key] ?? State()
            if st.cooldownUntilMs > 0 && now >= st.cooldownUntilMs {
                st.consecutiveFailures = 0
                st.cooldownUntilMs = 0
            }
            st.consecutiveFailures += 1
            if st.consecutiveFailures >= failureThreshold {
                st.cooldownUntilMs = now + cooldownMs
            }
            states[key] = st
            lock.unlock()
        }

        func partitionSources(_ ordered: [String]) -> (healthy: [String], cooled: [String]) {
            var healthy: [String] = []
            var cooled: [String] = []
            var seen = Set<String>()
            for raw in ordered {
                let key = Self.normalizeSourceKey(raw)
                guard !key.isEmpty, !seen.contains(key) else { continue }
                seen.insert(key)
                if isCoolingDown(key) {
                    cooled.append(key)
                } else {
                    healthy.append(key)
                }
            }
            return (healthy, cooled)
        }
    }

    static let defaultUA =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"

    static let defaultEnabledSources = ["pyncmd", "gdmusic", "migu", "kugou", "kuwo"]
    static let primaryTierSources: Set<String> = ["pyncmd", "gdmusic", "migu", "kugou"]
    static let probeHttpTimeoutSec: TimeInterval = 1.8
    static let searchHttpTimeoutSec: TimeInterval = 3.5
    static let totalUnblockTimeoutMs: Int64 = 6_000
    static let maxConcurrentSources = 2
    static let verifiedUrlCacheTtlMs: Int64 = 4 * 60 * 1000
    static let maxVerifiedCacheEntries = 300
    static let sourceFailureThreshold = 2
    static let sourceCooldownMs: Int64 = 5 * 60 * 1000
    static let minValidAudioBytes: Int64 = 800 * 1024
    static let minShortTrackAudioBytes: Int64 = 80 * 1024
    static let shortTrackDurationThresholdMs: Int64 = 30_000
    static let trustedDurationDiffMs: Int64 = 5_000
    static let toleratedDurationDiffMs: Int64 = 10_000
    static let minCandidatePassScore = 35
    static let rejectCandidateScore = Int.min
    private static let maxSearchCandidates = 8
    private static let maxProbingCandidates = 3
    private static let unknownArtistPlaceholders: Set<String> = [
        "未知歌手", "未知", "unknown", "unknownartist", "variousartists", "群星", "va", "none", "null"
    ]

    static func isSourceApplicable(_ sourceKey: String, songId: String, keyword: String) -> Bool {
        switch SourceHealthTracker.normalizeSourceKey(sourceKey) {
        case "pyncmd":
            return !songId.isEmpty && songId.allSatisfy { $0.isNumber }
        case "kuwo", "kugou", "migu", "gdmusic":
            return !keyword.isEmpty
        default:
            return false
        }
    }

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
    private static let disallowedAudioContentTypes: Set<String> = [
        "text/html",
        "application/json",
        "application/xml",
        "application/javascript",
        "text/javascript",
        "text/plain",
        "text/xml",
        "text/css"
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
        let album: String

        init(title: String, artists: String, durationMs: Int64 = 0, album: String = "") {
            self.title = title
            self.artists = artists
            self.durationMs = durationMs
            self.album = album
        }
    }

    private static let dictionary: [String: String] = {
        var pairs = [String: String]()
        for chunk in openCCData {
            for entry in chunk.split(separator: " ") {
                let parts = entry.split(separator: "=", maxSplits: 1)
                pairs[String(parts[0])] = String(parts[1])
            }
        }
        return pairs
    }()
    private static let maxLengths: [Character: Int] = {
        var lengths = [Character: Int]()
        for key in dictionary.keys {
            if let first = key.first { lengths[first] = max(lengths[first] ?? 1, key.count) }
        }
        return lengths
    }()

    static func foldTraditionalChinese(_ raw: String) -> String {
        let chars = Array(raw)
        var i = 0
        var result = ""
        while i < chars.count {
            var end = min(chars.count, i + (maxLengths[chars[i]] ?? 1))
            while end > i + 1 && dictionary[String(chars[i..<end])] == nil { end -= 1 }
            let key = String(chars[i..<end])
            result += dictionary[key] ?? key
            i = end
        }
        return result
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
        for s in foldTraditionalChinese(decoded).unicodeScalars {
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
                out.append(s)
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
        let maxSafeDurationMs = 86_400_000_000.0
        guard let raw = raw else { return 0 }
        if let num = raw as? NSNumber {
            let v = num.doubleValue
            if !v.isFinite || v <= 0 || v > maxSafeDurationMs { return 0 }
            let ms = v < 10_000 ? v * 1000.0 : v
            if !ms.isFinite || ms <= 0 || ms > maxSafeDurationMs { return 0 }
            return Int64(ms)
        }
        let trimmed = "\(raw)".trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return 0 }
        if let regex = try? NSRegularExpression(pattern: #"^(\d+):(\d{1,2})(?::(\d{1,2}))?$"#),
           let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
           let r1 = Range(match.range(at: 1), in: trimmed),
           let r2 = Range(match.range(at: 2), in: trimmed),
           let p1 = Int64(trimmed[r1]),
           let p2 = Int64(trimmed[r2]),
           p1 >= 0, p1 <= 1_000_000, p2 >= 0, p2 <= 59 {
            if match.numberOfRanges > 3, let r3 = Range(match.range(at: 3), in: trimmed), let p3 = Int64(trimmed[r3]), p3 >= 0, p3 <= 59 {
                return (p1 * 3600 + p2 * 60 + p3) * 1000
            }
            return (p1 * 60 + p2) * 1000
        }
        if let v = Double(trimmed), v.isFinite, v > 0, v <= maxSafeDurationMs {
            let ms = v < 10_000 ? v * 1000.0 : v
            if !ms.isFinite || ms <= 0 || ms > maxSafeDurationMs { return 0 }
            return Int64(ms)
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

    private static func extractArtistTokenSets(_ artists: String?) -> (primary: [String], aliases: [String]) {
        let norm = normalizeTrackText(artists)
        guard !norm.isEmpty else { return ([], []) }
        let stripped = norm.replacingOccurrences(of: #"\([^)]*\)|\[[^\]]*\]|\{[^\}]*\}"#, with: " ", options: .regularExpression)
        let primaryRaw = splitArtistTokens(stripped)
        let primary = primaryRaw.isEmpty ? splitArtistTokens(norm) : primaryRaw
        var aliases = [String]()
        if let regex = try? NSRegularExpression(pattern: #"\(([^)]*)\)|\[([^\]]*)\]|\{([^\}]*)\}"#) {
            let ns = norm as NSString
            let matches = regex.matches(in: norm, range: NSRange(location: 0, length: ns.length))
            for match in matches {
                for grp in 1...3 {
                    let range = match.range(at: grp)
                    if range.location != NSNotFound {
                        let inner = ns.substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
                        let hasLive = inner.range(of: liveVersionPattern, options: [.regularExpression, .caseInsensitive]) != nil
                        let hasSevere = severeVersionPatterns.contains {
                            inner.range(of: $0, options: [.regularExpression, .caseInsensitive]) != nil
                        }
                        if !hasLive && !hasSevere {
                            for tok in splitArtistTokens(inner) where !primary.contains(tok) && !aliases.contains(tok) {
                                aliases.append(tok)
                            }
                        }
                    }
                }
            }
        }
        return (primary, aliases)
    }

    private static func artistTokensMatch(_ target: String, _ candidate: String) -> Bool {
        if candidate == target { return true }
        return min(candidate.count, target.count) >= 2 && (candidate.contains(target) || target.contains(candidate))
    }

    private static func normalizeAlbumForCompare(_ raw: String) -> String {
        let norm = normalizeTrackText(raw)
        guard !norm.isEmpty else { return "" }
        let core = compactTrackText(stripBracketSuffixes(norm))
        return core.isEmpty ? compactTrackText(norm) : core
    }

    private static func albumsMatch(_ targetAlbum: String, _ candidateAlbum: String) -> Bool {
        let t = normalizeAlbumForCompare(targetAlbum)
        let c = normalizeAlbumForCompare(candidateAlbum)
        guard t.count >= 2 && c.count >= 2 else { return false }
        if t == "unknown" || t == "unknownalbum" || c == "unknown" || c == "unknownalbum" { return false }
        return t == c || c.contains(t) || t.contains(c)
    }

    private static func evaluateRankingSignals(
        targetTitle: String,
        targetArtists: String,
        expectedDurationMs: Int64,
        targetAlbum: String,
        info: TrackCandidateInfo
    ) -> (hasVersionPenalty: Bool, coreAndArtistReliable: Bool, durationTrustTier: Int, artistMatchTier: Int, albumMatched: Bool, durationDiffMs: Int64) {
        let targetRawNorm = normalizeTrackText(targetTitle)
        let candRawNorm = normalizeTrackText(info.title)
        let targetCoreStr = stripBracketSuffixes(targetRawNorm)
        let candCoreStr = stripBracketSuffixes(candRawNorm)
        let targetRawCompact = compactTrackText(targetRawNorm)
        let candRawCompact = compactTrackText(candRawNorm)
        let targetCore = compactTrackText(targetCoreStr).isEmpty ? targetRawCompact : compactTrackText(targetCoreStr)
        let candCore = compactTrackText(candCoreStr).isEmpty ? candRawCompact : compactTrackText(candCoreStr)

        let titleCoreReliable = targetCore.isEmpty || candCore == targetCore || (!candRawCompact.isEmpty && candRawCompact == targetRawCompact)

        let targetSet = extractArtistTokenSets(targetArtists)
        let candSet = extractArtistTokenSets(info.artists)
        let hasTargetArtist = !targetSet.primary.isEmpty || !targetSet.aliases.isEmpty
        let candAll = Array(Set(candSet.primary + candSet.aliases))
        let candWhole = compactTrackText(normalizeTrackText(info.artists))
        let candEffectivePool = unknownArtistPlaceholders.contains(candWhole)
            ? []
            : candAll.filter { !unknownArtistPlaceholders.contains($0) }
        let candEffectivePrimaryRaw = candEffectivePool.isEmpty ? [] : candSet.primary.filter { !unknownArtistPlaceholders.contains($0) }
        let candEffectivePrimary = candEffectivePrimaryRaw.isEmpty ? candEffectivePool : candEffectivePrimaryRaw

        var artistReliable = true
        var artistMatchTier = 0
        if hasTargetArtist {
            if candEffectivePool.isEmpty {
                artistReliable = false
                artistMatchTier = 0
            } else {
                let pMatched = targetSet.primary.filter { t in candEffectivePool.contains { c in artistTokensMatch(t, c) } }.count
                let aMatched = targetSet.aliases.filter { t in candEffectivePool.contains { c in artistTokensMatch(t, c) } }.count
                let anyMatched = pMatched > 0 || aMatched > 0
                let allTargetMatched = (!targetSet.primary.isEmpty && pMatched == targetSet.primary.count) ||
                    (!targetSet.aliases.isEmpty && aMatched == targetSet.aliases.count)
                let targetAll = Array(Set(targetSet.primary + targetSet.aliases))
                let hasExtra = candEffectivePrimary.contains { c in !targetAll.contains { t in artistTokensMatch(t, c) } }
                artistReliable = anyMatched
                if allTargetMatched && !hasExtra { artistMatchTier = 3 }
                else if allTargetMatched { artistMatchTier = 2 }
                else if anyMatched { artistMatchTier = 1 }
                else { artistMatchTier = 0 }
            }
        }

        let candLive = candRawNorm.range(of: liveVersionPattern, options: [.regularExpression, .caseInsensitive]) != nil
        let targetLive = targetRawNorm.range(of: liveVersionPattern, options: [.regularExpression, .caseInsensitive]) != nil
        let hasUndesiredVersion = severeVersionPatterns.contains {
            candRawNorm.range(of: $0, options: [.regularExpression, .caseInsensitive]) != nil &&
                targetRawNorm.range(of: $0, options: [.regularExpression, .caseInsensitive]) == nil
        }
        let hasMissingRequestedVersion = severeVersionPatterns.contains {
            targetRawNorm.range(of: $0, options: [.regularExpression, .caseInsensitive]) != nil &&
                candRawNorm.range(of: $0, options: [.regularExpression, .caseInsensitive]) == nil
        }
        let hasVersionPenalty = (candLive && !targetLive) || (targetLive && !candLive) || hasUndesiredVersion || hasMissingRequestedVersion

        var durationTrustTier = 0
        var durationDiffMs = Int64.max
        if expectedDurationMs > shortTrackDurationThresholdMs && info.durationMs > 0 {
            durationDiffMs = abs(info.durationMs - expectedDurationMs)
            let ratio = Double(durationDiffMs) / Double(expectedDurationMs)
            if durationDiffMs <= trustedDurationDiffMs && ratio <= 0.20 { durationTrustTier = 3 }
            else if durationDiffMs <= toleratedDurationDiffMs && ratio <= 0.20 { durationTrustTier = 2 }
            else if ratio <= 0.20 { durationTrustTier = 1 }
            else { durationTrustTier = -1 }
        }

        return (
            hasVersionPenalty: hasVersionPenalty,
            coreAndArtistReliable: titleCoreReliable && artistReliable,
            durationTrustTier: durationTrustTier,
            artistMatchTier: artistMatchTier,
            albumMatched: albumsMatch(targetAlbum, info.album),
            durationDiffMs: durationDiffMs
        )
    }

    private struct RankedEntry<E> {
        let item: E
        let score: Int
        let index: Int
        let hasVersionPenalty: Bool
        let coreAndArtistReliable: Bool
        let durationTrustTier: Int
        let artistMatchTier: Int
        let albumMatched: Bool
        let durationDiffMs: Int64
    }

    static func rankCandidateInfos<T>(
        _ items: [T],
        targetTitle: String,
        targetArtists: String,
        expectedDurationMs: Int64,
        targetAlbum: String = "",
        extractor: (T) -> TrackCandidateInfo
    ) -> [T] {
        let scored: [RankedEntry<T>] = items.prefix(maxSearchCandidates).enumerated().compactMap { idx, item in
            let info = extractor(item)
            let s = scoreCandidateMatch(
                targetTitle: targetTitle,
                targetArtists: targetArtists,
                expectedDurationMs: expectedDurationMs,
                candidateTitle: info.title,
                candidateArtists: info.artists,
                candidateDurationMs: info.durationMs
            )
            guard s >= minCandidatePassScore else { return nil }
            let sig = evaluateRankingSignals(
                targetTitle: targetTitle,
                targetArtists: targetArtists,
                expectedDurationMs: expectedDurationMs,
                targetAlbum: targetAlbum,
                info: info
            )
            return RankedEntry(
                item: item,
                score: s,
                index: idx,
                hasVersionPenalty: sig.hasVersionPenalty,
                coreAndArtistReliable: sig.coreAndArtistReliable,
                durationTrustTier: sig.durationTrustTier,
                artistMatchTier: sig.artistMatchTier,
                albumMatched: sig.albumMatched,
                durationDiffMs: sig.durationDiffMs
            )
        }
        return scored.sorted { a, b in
            if a.hasVersionPenalty != b.hasVersionPenalty { return !a.hasVersionPenalty && b.hasVersionPenalty }
            if a.coreAndArtistReliable != b.coreAndArtistReliable { return a.coreAndArtistReliable && !b.coreAndArtistReliable }
            if a.durationTrustTier != b.durationTrustTier { return a.durationTrustTier > b.durationTrustTier }
            if a.artistMatchTier != b.artistMatchTier { return a.artistMatchTier > b.artistMatchTier }
            if a.albumMatched != b.albumMatched { return a.albumMatched && !b.albumMatched }
            if a.score != b.score { return a.score > b.score }
            if a.durationDiffMs != b.durationDiffMs { return a.durationDiffMs < b.durationDiffMs }
            return a.index < b.index
        }.map { $0.item }
    }

    private static func rankCandidates(
        _ items: [[String: Any]],
        targetTitle: String,
        targetArtists: String,
        expectedDurationMs: Int64,
        extractor: ([String: Any]) -> TrackCandidateInfo
    ) -> [[String: Any]] {
        return rankCandidateInfos(
            items,
            targetTitle: targetTitle,
            targetArtists: targetArtists,
            expectedDurationMs: expectedDurationMs,
            extractor: extractor
        )
    }

    var syncHostsProvider: (() -> Set<String>)?
    internal let healthTracker: SourceHealthTracker
    private let clockMs: () -> Int64
    private let customSourceRunner: ((String, WorkerCancelToken) -> UnblockResult?)?
    private let customProbeHandler: ((URLRequest) -> (statusCode: Int, headers: [String: String])?)?
    private let raceQueue = DispatchQueue(label: "com.xiaopang.naiwamusic.unblock.race", attributes: .concurrent)

    private struct CachedUnblockEntry {
        let result: UnblockResult
        let expiresAtMs: Int64
    }
    private let cacheLock = NSLock()
    private var verifiedUrlCache: [String: CachedUnblockEntry] = [:]
    private var verifiedUrlCacheOrder: [String] = []

    private static let activeTokenKey = "com.xiaopang.naiwamusic.activeCancelToken"
    private static var currentCancelToken: WorkerCancelToken? {
        get { Thread.current.threadDictionary[activeTokenKey] as? WorkerCancelToken }
        set {
            if let v = newValue {
                Thread.current.threadDictionary[activeTokenKey] = v
            } else {
                Thread.current.threadDictionary.removeObject(forKey: activeTokenKey)
            }
        }
    }

    private let redirectDelegate: SafeRedirectSessionDelegate
    private let session: URLSession
    private let customLxRedirectDelegate: SafeRedirectSessionDelegate
    private let customLxSession: URLSession
    private let syncRedirectDelegate: SafeRedirectSessionDelegate
    private let syncSession: URLSession
    private let mediaProbeRedirectDelegate: SafeRedirectSessionDelegate
    private let mediaProbeSession: URLSession

    convenience init() {
        self.init(
            clockMs: { Int64(Date().timeIntervalSince1970 * 1000.0) },
            customSourceRunner: nil,
            customProbeHandler: nil
        )
    }

    init(
        clockMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000.0) },
        customSourceRunner: ((String, WorkerCancelToken) -> UnblockResult?)? = nil,
        customProbeHandler: ((URLRequest) -> (statusCode: Int, headers: [String: String])?)? = nil
    ) {
        self.clockMs = clockMs
        self.customSourceRunner = customSourceRunner
        self.customProbeHandler = customProbeHandler
        self.healthTracker = SourceHealthTracker(clockMs: clockMs)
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
        let probeCfg = URLSessionConfiguration.ephemeral
        probeCfg.timeoutIntervalForRequest = Self.probeHttpTimeoutSec
        probeCfg.timeoutIntervalForResource = Self.probeHttpTimeoutSec
        probeCfg.httpShouldSetCookies = false
        let probeDel = SafeRedirectSessionDelegate(allowedSuffixes: nil)
        self.mediaProbeRedirectDelegate = probeDel
        self.mediaProbeSession = URLSession(configuration: probeCfg, delegate: probeDel, delegateQueue: nil)
        let syncDel = SafeRedirectSessionDelegate(
            allowedSuffixes: nil,
            requireHttps: true
        )
        self.syncRedirectDelegate = syncDel
        self.syncSession = URLSession(configuration: cfg, delegate: syncDel, delegateQueue: nil)
    }

    func clearVerifiedCache() {
        cacheLock.lock()
        verifiedUrlCache.removeAll()
        verifiedUrlCacheOrder.removeAll()
        cacheLock.unlock()
    }

    private func getCachedVerifiedResult(_ key: String) -> UnblockResult? {
        let now = clockMs()
        cacheLock.lock()
        defer { cacheLock.unlock() }
        guard let entry = verifiedUrlCache[key] else { return nil }
        if now >= entry.expiresAtMs {
            verifiedUrlCache.removeValue(forKey: key)
            verifiedUrlCacheOrder.removeAll { $0 == key }
            return nil
        }
        var hit = entry.result
        hit.fromCache = true
        return hit
    }

    private func putCachedVerifiedResult(_ key: String, result: UnblockResult) {
        guard result.verified else { return }
        let exp = clockMs() + Self.verifiedUrlCacheTtlMs
        cacheLock.lock()
        if verifiedUrlCache[key] == nil && verifiedUrlCache.count >= Self.maxVerifiedCacheEntries {
            if let oldest = verifiedUrlCacheOrder.first {
                verifiedUrlCacheOrder.removeFirst()
                verifiedUrlCache.removeValue(forKey: oldest)
            }
        }
        verifiedUrlCacheOrder.removeAll { $0 == key }
        verifiedUrlCacheOrder.append(key)
        var clean = result
        clean.verified = true
        clean.fromCache = false
        verifiedUrlCache[key] = CachedUnblockEntry(result: clean, expiresAtMs: exp)
        cacheLock.unlock()
    }

    func unblock(
        songId: String,
        songName: String,
        artists: String,
        enabledSources: [String] = MusicUnblockEngine.defaultEnabledSources,
        expectedDurationMs: Int64 = 0,
        isCancelled: (() -> Bool)? = nil,
        skipProbe: Bool = false,
        forceRefresh: Bool = false
    ) -> UnblockResult? {
        let keyword = "\(songName) \(artists)".trimmingCharacters(in: .whitespacesAndNewlines)
        guard !keyword.isEmpty || !songId.isEmpty else { return nil }
        if isCancelled?() == true { return nil }

        let isNumericSongId = !songId.isEmpty && songId.allSatisfy { $0.isNumber }
        var rawCandidates = enabledSources.isEmpty ? Self.defaultEnabledSources : enabledSources
        if customSourceRunner == nil {
            if isNumericSongId && !rawCandidates.contains(where: { $0.lowercased() == "pyncmd" }) {
                rawCandidates.append("pyncmd")
            }
            if !keyword.isEmpty && !rawCandidates.contains(where: {
                let l = $0.lowercased()
                return l == "gdmusic" || l == "qq" || l == "joox"
            }) {
                rawCandidates.append("gdmusic")
            }
        }

        let allCandidates = rawCandidates.filter {
            customSourceRunner != nil || Self.isSourceApplicable($0, songId: songId, keyword: keyword)
        }
        let cacheKey = "\(songId.trimmingCharacters(in: .whitespacesAndNewlines))|\(Self.normalizeTrackText(songName))|\(Self.normalizeTrackText(artists))|\(allCandidates.map { SourceHealthTracker.normalizeSourceKey($0) }.joined(separator: ","))"

        if !skipProbe && !forceRefresh, let cached = getCachedVerifiedResult(cacheKey) {
            return cached
        }

        if let decodedExt = Self.decodeExternalTrackId(songId), decodedExt.provider == "joox" {
            if let directExt = resolveDirectExternalUrl(
                provider: "joox",
                externalId: decodedExt.rawId,
                expectedDurationMs: expectedDurationMs,
                skipProbe: skipProbe
            ), directExt.url.hasPrefix("http") {
                if !skipProbe { putCachedVerifiedResult(cacheKey, result: directExt) }
                return directExt
            }
            if isCancelled?() == true { return nil }
        }

        guard !allCandidates.isEmpty else { return nil }
        let partitioned = healthTracker.partitionSources(allCandidates)
        let deadlineMs = clockMs() + Self.totalUnblockTimeoutMs

        if !partitioned.healthy.isEmpty {
            let orderedHealthy = partitioned.healthy.filter { Self.primaryTierSources.contains($0) } +
                partitioned.healthy.filter { !Self.primaryTierSources.contains($0) }
            let budgetMs = max(1, deadlineMs - clockMs())
            if let raced = raceConcurrentSources(
                sources: SourceHealthTracker.independentFirst(orderedHealthy),
                songId: songId,
                keyword: keyword,
                songName: songName,
                artists: artists,
                expectedDurationMs: expectedDurationMs,
                timeoutMs: budgetMs,
                isCancelled: isCancelled,
                skipProbe: skipProbe
            ), raced.url.hasPrefix("http") {
                if isCancelled?() == true { return nil }
                if !skipProbe { putCachedVerifiedResult(cacheKey, result: raced) }
                return raced
            }
        } else if !partitioned.cooled.isEmpty {
            let budgetMs = max(1, deadlineMs - clockMs())
            if let fallback = raceConcurrentSources(
                sources: Array(partitioned.cooled.prefix(Self.maxConcurrentSources)),
                songId: songId,
                keyword: keyword,
                songName: songName,
                artists: artists,
                expectedDurationMs: expectedDurationMs,
                timeoutMs: budgetMs,
                isCancelled: isCancelled,
                skipProbe: skipProbe
            ), fallback.url.hasPrefix("http") {
                if !skipProbe { putCachedVerifiedResult(cacheKey, result: fallback) }
                return fallback
            }
        }
        return nil
    }

    private func executeSourceSearch(
        sourceKey: String,
        songId: String,
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Int64,
        token: WorkerCancelToken
    ) -> UnblockResult? {
        if token.isCancelled { return nil }
        if let runner = customSourceRunner {
            return runner(sourceKey, token)
        }
        let isNumericSongId = !songId.isEmpty && songId.allSatisfy { $0.isNumber }
        switch sourceKey.lowercased() {
        case "pyncmd":
            return isNumericSongId ? searchPyncmd(songId: songId, expectedDurationMs: expectedDurationMs) : nil
        case "kuwo":
            return keyword.isEmpty ? nil : searchKuwo(keyword: keyword, songName: songName, artists: artists, expectedDurationMs: expectedDurationMs)
        case "kugou":
            return keyword.isEmpty ? nil : searchKugou(keyword: keyword, songName: songName, artists: artists, expectedDurationMs: expectedDurationMs)
        case "migu":
            return keyword.isEmpty ? nil : searchMigu(keyword: keyword, songName: songName, artists: artists, expectedDurationMs: expectedDurationMs)
        case "gdmusic", "qq", "joox":
            return keyword.isEmpty ? nil : searchGdMusic(keyword: keyword, songName: songName, artists: artists, expectedDurationMs: expectedDurationMs)
        default:
            return nil
        }
    }

    private func raceConcurrentSources(
        sources: [String],
        songId: String,
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Int64,
        timeoutMs: Int64,
        isCancelled: (() -> Bool)? = nil,
        skipProbe: Bool = false
    ) -> UnblockResult? {
        guard !sources.isEmpty, timeoutMs > 0, isCancelled?() != true else { return nil }
        let doneSem = DispatchSemaphore(value: 0)
        let stateLock = NSLock()
        var queue = sources
        var inFlight = 0
        var finished = false
        var winnerResult: UnblockResult?
        var activeTokens: [String: WorkerCancelToken] = [:]

        func finishLocked(with res: UnblockResult?) {
            guard !finished else { return }
            finished = true
            winnerResult = res
            let tokensToCancel = Array(activeTokens.values)
            activeTokens.removeAll()
            stateLock.unlock()
            for t in tokensToCancel {
                t.cancelAll()
            }
            doneSem.signal()
        }

        func pumpLocked() {
            if finished {
                stateLock.unlock()
                return
            }
            var toLaunch: [(String, WorkerCancelToken)] = []
            while inFlight < Self.maxConcurrentSources && !queue.isEmpty && !finished {
                let src = queue.removeFirst()
                let tok = WorkerCancelToken(skipProbe: skipProbe)
                activeTokens[src] = tok
                inFlight += 1
                toLaunch.append((src, tok))
            }
            if inFlight == 0 && queue.isEmpty && !finished {
                finishLocked(with: nil)
                return
            }
            stateLock.unlock()

            for (src, tok) in toLaunch {
                raceQueue.async { [weak self] in
                    guard let self = self else {
                        doneSem.signal()
                        return
                    }
                    Self.currentCancelToken = tok
                    let res = self.executeSourceSearch(
                        sourceKey: src,
                        songId: songId,
                        keyword: keyword,
                        songName: songName,
                        artists: artists,
                        expectedDurationMs: expectedDurationMs,
                        token: tok
                    )
                    Self.currentCancelToken = nil

                    stateLock.lock()
                    activeTokens.removeValue(forKey: src)
                    inFlight -= 1
                    if finished {
                        stateLock.unlock()
                        return
                    }
                    if isCancelled?() == true {
                        finishLocked(with: nil)
                        return
                    }
                    if var valid = res, valid.url.hasPrefix("http"), !tok.isCancelled {
                        self.healthTracker.recordSuccess(src)
                        valid.verified = !skipProbe
                        finishLocked(with: valid)
                        return
                    }
                    if !tok.isCancelled {
                        self.healthTracker.recordFailure(src)
                    }
                    pumpLocked()
                }
            }
        }

        stateLock.lock()
        pumpLocked()

        let waitResult = doneSem.wait(timeout: .now() + Double(timeoutMs) / 1000.0)
        if waitResult == .timedOut {
            stateLock.lock()
            if !finished {
                finished = true
                let timedOutSources = Array(activeTokens.keys)
                let tokensToCancel = Array(activeTokens.values)
                activeTokens.removeAll()
                stateLock.unlock()
                for t in tokensToCancel {
                    t.cancelAll()
                }
                for s in timedOutSources {
                    healthTracker.recordFailure(s)
                }
                return nil
            }
            let captured = winnerResult
            stateLock.unlock()
            return captured
        }

        stateLock.lock()
        let captured = winnerResult
        stateLock.unlock()
        return captured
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
                let bitrate = ((urlObj["br"] as? Int) ?? 320) * 1000
                guard validateCandidateAudioUrl(playUrl, expectedDurationMs: expectedDurationMs, bitrateBps: bitrate) else { continue }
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
               validateCandidateAudioUrl(playUrl, expectedDurationMs: expectedDurationMs, bitrateBps: 320_000) {
                return UnblockResult(url: playUrl, br: 320000, size: 0, platform: "kuwo")
            }

            let altApi = "http://www.kuwo.cn/api/v1/www/music/playUrl?mid=\(rid)&type=music&httpsStatus=1&br=320kmp3"
            if let altBody = httpGetText(altApi, headers: ["User-Agent": Self.defaultUA, "Referer": "http://www.kuwo.cn/"]),
               let altJson = parseJsonObject(altBody),
               let data = altJson["data"] as? [String: Any],
               let altUrl = (data["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               altUrl.hasPrefix("http"),
               validateCandidateAudioUrl(altUrl, expectedDurationMs: expectedDurationMs, bitrateBps: 320_000) {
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
            let bitrate = ((pData["bitrate"] as? Int) ?? 320) * 1000
            if !chosen.isEmpty, validateCandidateAudioUrl(chosen, expectedDurationMs: expectedDurationMs, bitrateBps: bitrate) {
                return UnblockResult(url: chosen, br: bitrate, size: 0, platform: "kugou")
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
                    if finalUrl.hasPrefix("http"), validateCandidateAudioUrl(finalUrl, expectedDurationMs: expectedDurationMs, bitrateBps: 320_000) {
                        return UnblockResult(url: finalUrl, br: 320000, size: 0, platform: "migu")
                    }
                }
            }
            let direct = "https://app.pd.nf.migu.cn/MIGUM3.0/v1.0/content/sub/listenSong.do?channel=mx&copyrightId=\(copyrightId)&contentId=\(contentId)&toneFlag=HQ&resourceType=2&userId=15548614588710179085069&netType=00"
            if validateCandidateAudioUrl(direct, expectedDurationMs: expectedDurationMs, bitrateBps: 320_000) {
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
                let br = ((urlObj["br"] as? Int) ?? 320) * 1000
                if playUrl.hasPrefix("http"), validateCandidateAudioUrl(playUrl, expectedDurationMs: expectedDurationMs, bitrateBps: br) {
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
        guard isCustomLx || isSyncRequest else {
            return [
                "statusCode": 403,
                "headers": [:],
                "body": "Blocked HTTP proxy request: explicit scope (lx or sync) is required",
                "finalUrl": url
            ]
        }
        guard let nsUrl = URL(string: url) else {
            return ["statusCode": 403, "headers": [:], "body": "Blocked non-allowlisted or unsafe URL", "finalUrl": url]
        }
        let savedSyncHosts = syncHostsProvider?() ?? []
        let lxBlocked = SafeHttpGuard.customLxBlockedDomains.union(savedSyncHosts)
        let isAllowed: Bool
        if isCustomLx {
            isAllowed = SafeHttpGuard.validateCustomLxUrlAndResolve(nsUrl, blockedSuffixes: lxBlocked)
        } else {
            isAllowed = SafeHttpGuard.validateSyncUrlAndResolve(nsUrl, allowedSyncHosts: savedSyncHosts)
        }
        guard isAllowed else {
            return [
                "statusCode": 403,
                "headers": [:],
                "body": isCustomLx
                    ? "Blocked unsafe or restricted LX URL"
                    : "Blocked non-allowlisted or non-HTTPS sync URL",
                "finalUrl": url
            ]
        }

        let safeTimeoutSec = timeoutMs.isFinite ? min(30.0, max(3.0, timeoutMs / 1000.0)) : 15.0
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = safeTimeoutSec
        cfg.timeoutIntervalForResource = safeTimeoutSec + 2.0
        cfg.httpShouldSetCookies = false

        var req = URLRequest(url: nsUrl, timeoutInterval: safeTimeoutSec)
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
        _ = sem.wait(timeout: .now() + safeTimeoutSec + 2.0)
        if isCustomLx || isSyncRequest {
            targetSession.finishTasksAndInvalidate()
        }

        let maxProxyBytes = 4 * 1024 * 1024
        if let data = respData, data.count > maxProxyBytes {
            return [
                "statusCode": 502,
                "headers": [:],
                "body": "Proxy response exceeded size limit",
                "finalUrl": finalUrl
            ]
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

    static func parseContentRangeInfo(
        statusCode: Int,
        contentLengthHeader: String?,
        contentRangeHeader: String?
    ) -> (valid: Bool, totalBytes: Int64?) {
        if statusCode == 206 {
            let range = (contentRangeHeader ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if range.isEmpty { return (true, nil) }
            guard let regex = try? NSRegularExpression(pattern: #"^bytes\s+(\d+)-(\d+)/(\d+|\*)$"#, options: [.caseInsensitive]),
                  let match = regex.firstMatch(in: range, range: NSRange(range.startIndex..., in: range)),
                  match.numberOfRanges > 3,
                  let rStart = Range(match.range(at: 1), in: range),
                  let rEnd = Range(match.range(at: 2), in: range),
                  let rTotal = Range(match.range(at: 3), in: range),
                  let start = Int64(range[rStart]),
                  let end = Int64(range[rEnd]),
                  start >= 0, end >= start else {
                return (false, nil)
            }
            let totalStr = String(range[rTotal])
            if totalStr == "*" { return (true, nil) }
            guard let total = Int64(totalStr), total > 0 else { return (false, nil) }
            return (true, total)
        }
        let cl = (contentLengthHeader ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if cl.isEmpty { return (true, nil) }
        guard let parsed = Int64(cl), parsed > 0 else { return (false, nil) }
        return (true, parsed)
    }

    static func isValidAudioContentType(_ contentType: String?, rawUrl: String = "") -> Bool {
        let normalized = (contentType ?? "")
            .split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
            .first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        if normalized.isEmpty {
            return rawUrl.range(of: #"\.(?:mp3|flac|m4a|aac|ogg|oga|wav|opus)(?:$|[?#])"#, options: [.regularExpression, .caseInsensitive]) != nil
        }
        if disallowedAudioContentTypes.contains(normalized) { return false }
        if normalized.hasPrefix("text/") || normalized.hasPrefix("image/") ||
            normalized.hasPrefix("multipart/") || normalized.hasPrefix("font/") {
            return false
        }
        if normalized.hasPrefix("audio/") { return true }
        return normalized == "application/ogg" ||
            normalized == "application/octet-stream" ||
            normalized == "binary/octet-stream" ||
            normalized == "video/mp4"
    }

    static func isReasonableAudioByteSize(
        totalBytes: Int64?,
        expectedDurationMs: Int64 = 0,
        bitrateBps: Int = 0
    ) -> Bool {
        guard let totalBytes = totalBytes else { return true }
        let minValid = (expectedDurationMs > 0 && expectedDurationMs < shortTrackDurationThresholdMs)
            ? minShortTrackAudioBytes
            : minValidAudioBytes
        if totalBytes < minValid { return false }
        if expectedDurationMs >= 90_000 {
            let safeDurationMs = Double(min(expectedDurationMs, 86_400_000))
            let normalizedBps: Double
            if bitrateBps > 0 && bitrateBps < 2000 {
                normalizedBps = Double(bitrateBps) * 1000.0
            } else if bitrateBps >= 2000 {
                normalizedBps = Double(bitrateBps)
            } else {
                normalizedBps = 0
            }
            if normalizedBps > 0 {
                let estimatedMs = (Double(totalBytes) * 8000.0) / normalizedBps
                if estimatedMs < safeDurationMs * 0.38 {
                    return false
                }
            } else {
                let minDurationBytes = (safeDurationMs / 1000.0) * 4400.0
                if Double(totalBytes) < minDurationBytes {
                    return false
                }
            }
        }
        return true
    }

    private func validateCandidateAudioUrl(
        _ url: String,
        expectedDurationMs: Int64 = 0,
        bitrateBps: Int = 0
    ) -> Bool {
        if isSuspiciousKuwoPlaceholderUrl(url) { return false }
        if Self.currentCancelToken?.isCancelled == true { return false }
        if Self.currentCancelToken?.skipProbe == true { return true }
        return checkAudioUrlReachable(url, expectedDurationMs: expectedDurationMs, bitrateBps: bitrateBps)
    }

    func checkAudioUrlReachable(
        _ url: String,
        expectedDurationMs: Int64 = 0,
        bitrateBps: Int = 0,
        strictProbeEndpoint: Bool = false
    ) -> Bool {
        if strictProbeEndpoint && SafeHttpGuard.validateStrictProbeUrlSyntax(url) == nil {
            return false
        }
        if isSuspiciousKuwoPlaceholderUrl(url) { return false }
        if Self.currentCancelToken?.isCancelled == true { return false }
        guard let u = URL(string: url) else { return false }

        var rangeReq = URLRequest(url: u, timeoutInterval: Self.probeHttpTimeoutSec)
        rangeReq.httpMethod = "GET"
        rangeReq.setValue(Self.defaultUA, forHTTPHeaderField: "User-Agent")
        rangeReq.setValue("bytes=0-1", forHTTPHeaderField: "Range")

        if let customProbe = customProbeHandler {
            guard let mocked = customProbe(rangeReq) else { return false }
            guard mocked.statusCode == 200 || mocked.statusCode == 206 else { return false }
            let lowerHeaders = Dictionary(uniqueKeysWithValues: mocked.headers.map { ($0.key.lowercased(), $0.value) })
            guard Self.isValidAudioContentType(lowerHeaders["content-type"], rawUrl: url) else { return false }
            let info = Self.parseContentRangeInfo(
                statusCode: mocked.statusCode,
                contentLengthHeader: lowerHeaders["content-length"],
                contentRangeHeader: lowerHeaders["content-range"]
            )
            guard info.valid else { return false }
            return Self.isReasonableAudioByteSize(
                totalBytes: info.totalBytes,
                expectedDurationMs: expectedDurationMs,
                bitrateBps: bitrateBps
            )
        }

        var capturedHttp: HTTPURLResponse?
        if strictProbeEndpoint {
            capturedHttp = PinnedAudioProbe.request(u, agent: Self.defaultUA,
                timeout: Self.probeHttpTimeoutSec, token: Self.currentCancelToken)
        } else {
            guard SafeHttpGuard.validatePublicHttpUrlAndResolve(u) else { return false }
            let rangeSem = DispatchSemaphore(value: 0)
            let task = mediaProbeSession.dataTask(with: rangeReq)
            mediaProbeRedirectDelegate.registerHeaderOnlyProbe(taskId: task.taskIdentifier) { httpResp, _ in
                capturedHttp = httpResp
                rangeSem.signal()
            }
            Self.currentCancelToken?.register { task.cancel() }
            task.resume()
            if rangeSem.wait(timeout: .now() + Self.probeHttpTimeoutSec + 0.15) == .timedOut {
                task.cancel()
                return false
            }
        }

        guard let http = capturedHttp, http.statusCode == 200 || http.statusCode == 206 else {
            return false
        }
        let ct = http.value(forHTTPHeaderField: "Content-Type")
        guard Self.isValidAudioContentType(ct, rawUrl: url) else { return false }
        let info = Self.parseContentRangeInfo(
            statusCode: http.statusCode,
            contentLengthHeader: http.value(forHTTPHeaderField: "Content-Length"),
            contentRangeHeader: http.value(forHTTPHeaderField: "Content-Range")
        )
        guard info.valid else { return false }
        return Self.isReasonableAudioByteSize(
            totalBytes: info.totalBytes,
            expectedDurationMs: expectedDurationMs,
            bitrateBps: bitrateBps
        )
    }

    private func httpGetGdText(_ url: String) -> String? {
        let response = fetchGdResponse(url)
        if Self.currentCancelToken?.isCancelled != true { healthTracker.recordGdConnection(response != nil) }
        return response
    }

    private func fetchGdResponse(_ url: String) -> String? {
        if Self.currentCancelToken?.isCancelled == true { return nil }
        guard let u = URL(string: url), Self.isSafePublicHttpUrl(u) else { return nil }
        let headers = gdHeaders()
        for attempt in 0..<3 {
            if Self.currentCancelToken?.isCancelled == true { return nil }
            var req = URLRequest(url: u, timeoutInterval: Self.searchHttpTimeoutSec)
            req.httpMethod = "GET"
            for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
            let sem = DispatchSemaphore(value: 0)
            var result: String?
            var retryableStatus = false
            let task = session.dataTask(with: req) { data, resp, _ in
                if let http = resp as? HTTPURLResponse {
                    if http.statusCode == 503 || http.statusCode == 429 {
                        retryableStatus = true
                    } else if (200...299).contains(http.statusCode), let d = data {
                        result = String(data: d, encoding: .utf8)
                    }
                }
                sem.signal()
            }
            Self.currentCancelToken?.register { task.cancel() }
            task.resume()
            if sem.wait(timeout: .now() + Self.searchHttpTimeoutSec + 0.3) == .timedOut {
                task.cancel()
            }
            if let text = result { return text }
            if Self.currentCancelToken?.isCancelled == true { return nil }
            if retryableStatus && attempt < 2 {
                Thread.sleep(forTimeInterval: attempt == 0 ? 0.55 : 0.95)
                continue
            }
            return nil
        }
        return nil
    }

    private func httpGetText(_ url: String, headers: [String: String]) -> String? {
        if Self.currentCancelToken?.isCancelled == true { return nil }
        guard let u = URL(string: url), Self.isSafePublicHttpUrl(u) else { return nil }
        var req = URLRequest(url: u, timeoutInterval: Self.searchHttpTimeoutSec)
        req.httpMethod = "GET"
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        let sem = DispatchSemaphore(value: 0)
        var result: String?
        let task = session.dataTask(with: req) { data, resp, _ in
            if let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode),
               let d = data {
                result = String(data: d, encoding: .utf8)
            }
            sem.signal()
        }
        Self.currentCancelToken?.register { task.cancel() }
        task.resume()
        if sem.wait(timeout: .now() + Self.searchHttpTimeoutSec + 0.3) == .timedOut {
            task.cancel()
        }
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

    private func resolveDirectExternalUrl(
        provider: String,
        externalId: String,
        expectedDurationMs: Int64 = 0,
        skipProbe: Bool = false
    ) -> UnblockResult? {
        guard provider == "joox", !externalId.isEmpty else { return nil }
        let baseUrl = "https://music-api.gdstudio.xyz/api.php"
        let urlEndpoint = "\(baseUrl)?types=url&source=joox&id=\(enc(externalId))&br=320"
        guard let urlBody = httpGetGdText(urlEndpoint),
              let urlObj = parseJsonObject(urlBody),
              let rawUrl = urlObj["url"] as? String else { return nil }
        let cleaned = rawUrl.replacingOccurrences(of: "\\", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedBr = ((urlObj["br"] as? Int) ?? 320) * 1000
        if cleaned.hasPrefix("http"),
           !isSuspiciousKuwoPlaceholderUrl(cleaned),
           (skipProbe || checkAudioUrlReachable(cleaned, expectedDurationMs: expectedDurationMs, bitrateBps: resolvedBr)) {
            let size = (urlObj["size"] as? NSNumber)?.int64Value ?? 0
            return UnblockResult(url: cleaned, br: resolvedBr, size: size, platform: "gdmusic:joox", verified: !skipProbe)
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
