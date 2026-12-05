import Foundation

struct CatalogPage {
    let songs: [[String: Any]]
    let full: Bool
}

enum CatalogSearchError: Error {
    case invalidResponse
}

final class ExternalCatalogSearch {
    typealias Loader = (Int) throws -> CatalogPage
    private struct Cached {
        let page: CatalogPage
        let expires: TimeInterval
    }
    private struct Key: Hashable {
        let provider: String
        let query: String
        let page: Int
        let limit: Int
        let account: String
    }
    private struct Result {
        let status: String
        let songs: [[String: Any]]
        let next: Int
    }
    private final class Results {
        let lock = NSLock()
        var values: [String: Result] = [:]
        func save(_ result: Result, for provider: String) {
            lock.lock()
            values[provider] = result
            lock.unlock()
        }
    }
    private let lock = NSLock()
    private var cache: [Key: Cached] = [:]
    private let now: () -> TimeInterval
    private let pause: (TimeInterval) -> Void

    init(now: @escaping () -> TimeInterval = { Date().timeIntervalSince1970 },
         pause: @escaping (TimeInterval) -> Void = Thread.sleep(forTimeInterval:)) {
        self.now = now
        self.pause = pause
    }

    func search(query: String, page: Int, limit: Int, pages: [String: Int]?, account: String,
                loaders: [String: Loader]) -> [String: Any] {
        let providers = ["qq", "joox", "migu"]
        let group = DispatchGroup()
        let results = Results()
        for provider in providers {
            let current = pages.map { $0[provider] ?? 0 } ?? page
            guard let loader = loaders[provider], (1...10).contains(current) else { continue }
            let key = Key(provider: provider, query: query, page: current, limit: limit, account: provider == "qq" ? account : "")
            DispatchQueue.global(qos: .userInitiated).async(group: group) {
                results.save(self.load(key, loader: loader), for: provider)
            }
        }
        group.wait()
        let ordered = providers.compactMap { results.values[$0] }
        return [
            "songs": Self.rank(ordered.flatMap(\.songs), query: query),
            "providers": results.values.mapValues(\.status),
            "nextPages": results.values.mapValues(\.next),
            "hasMore": ordered.contains { $0.status == "ok" && $0.next > 0 }
        ]
    }

    private func load(_ key: Key, loader: Loader) -> Result {
        lock.lock()
        let cached = cache[key].flatMap { $0.expires > now() ? $0.page : nil }
        lock.unlock()
        do {
            let page: CatalogPage
            if let cached = cached {
                page = cached
            } else {
                do {
                    page = try loader(key.page)
                } catch {
                    pause(0.45)
                    page = try loader(key.page)
                }
                lock.lock()
                cache[key] = Cached(page: page, expires: now() + 300)
                if cache.count > 256, let oldest = cache.min(by: { $0.value.expires < $1.value.expires }) {
                    cache.removeValue(forKey: oldest.key)
                }
                lock.unlock()
            }
            return Result(status: "ok", songs: page.songs, next: page.full && key.page < 10 ? key.page + 1 : 0)
        } catch {
            let nsErr = error as NSError
            let timedOut = (error as? URLError)?.code == .timedOut ||
                (nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorTimedOut) ||
                String(describing: error).lowercased().contains("timeout")
            return Result(status: timedOut ? "timeout" : "error", songs: [], next: key.page)
        }
    }

    private struct Identity: Hashable {
        let name: String
        let artists: [String]
    }
    private static func normalize(_ value: String) -> String {
        MusicUnblockEngine.foldTraditionalChinese(value.precomposedStringWithCompatibilityMapping)
            .replacingOccurrences(of: "[【〔「\\[]", with: "(", options: .regularExpression)
            .replacingOccurrences(of: "[】〕」\\]]", with: ")", options: .regularExpression)
            .lowercased()
            .replacingOccurrences(of: #"(?<![a-z])(?:featuring|feat|ft)(?![a-z])\.?\s*"#, with: "feat ", options: .regularExpression)
            .replacingOccurrences(of: #"\s*([()])\s*"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
    private static func artists(_ song: [String: Any]) -> [String] {
        ((song["artists"] as? [[String: Any]]) ?? []).compactMap { ($0["name"] as? String).map(normalize) }
    }
    private static func identity(_ song: [String: Any]) -> Identity {
        var people = artists(song)
        var title = normalize(song["name"] as? String ?? "")
        let pattern = #"(?:\(feat ([^)]*)\)| feat (.+))$"#
        if let regex = try? NSRegularExpression(pattern: pattern),
           let match = regex.firstMatch(in: title, range: NSRange(title.startIndex..., in: title)),
           let whole = Range(match.range, in: title) {
            for group in 1..<match.numberOfRanges {
                if let part = Range(match.range(at: group), in: title) {
                    let list = String(title[part]).replacingOccurrences(of: #"\s*(?:,|&|、|/|\band\b)\s*"#, with: ",", options: .regularExpression)
                    people += list.split(separator: ",").map { normalize(String($0)) }
                }
            }
            title.removeSubrange(whole)
        }
        return Identity(name: title, artists: Array(Set(people.filter { !$0.isEmpty })).sorted())
    }
    static func jooxCover(_ id: String) -> String {
        id.range(of: #"^[a-fA-F0-9]{8,40}$"#, options: .regularExpression) == nil ? "" :
            "https://image.joox.com/JOOXcover/0/\(id)/500"
    }
    static func rank(_ songs: [[String: Any]], query: String) -> [[String: Any]] {
        func provider(_ song: [String: Any]) -> String { song["provider"] as? String ?? "" }
        func trackId(_ song: [String: Any]) -> String { song["trackId"] as? String ?? "" }
        func album(_ song: [String: Any]) -> String { normalize(song["album"] as? String ?? "") }
        func duration(_ song: [String: Any]) -> Double { (song["dt"] as? NSNumber)?.doubleValue ?? 0 }
        func compatible(_ a: [String: Any], _ b: [String: Any]) -> Bool {
            let aAlbum = album(a), bAlbum = album(b)
            let aDuration = duration(a), bDuration = duration(b)
            return (provider(a) != provider(b) || trackId(a).isEmpty || trackId(b).isEmpty || trackId(a) == trackId(b))
                && (aAlbum.isEmpty || bAlbum.isEmpty || aAlbum == bAlbum)
                && (aDuration <= 0 || bDuration <= 0 || abs(aDuration - bDuration) <= 2000)
        }
        var tracks: Set<[String]> = []
        var byTitle: [Identity: [Int]] = [:]
        var groups: [[[String: Any]]] = []
        for song in songs {
            let id = trackId(song)
            if !id.isEmpty && !tracks.insert([provider(song), id]).inserted { continue }
            let title = identity(song)
            let matches = (byTitle[title] ?? []).filter { index in groups[index].allSatisfy { compatible(song, $0) } }
            if matches.count == 1 {
                groups[matches[0]].append(song)
            } else {
                byTitle[title, default: []].append(groups.count)
                groups.append([song])
            }
        }
        let unique = groups.map { group -> [String: Any] in
            var song = group.first { ["qq", "joox"].contains(provider($0)) } ?? group[0]
            if provider(song) == "joox" {
                let cover = group.lazy.filter { provider($0) == "migu" }
                    .compactMap { ($0["picUrl"] as? String).flatMap { $0.isEmpty ? nil : $0 } }.first
                song["picUrl"] = cover ?? jooxCover(song["picId"] as? String ?? "")
            }
            return song
        }
        let keyword = normalize(query)
        let artistQuery = songs.contains { artists($0).contains(keyword) }
        func score(_ song: [String: Any]) -> Int {
            let title = normalize(song["name"] as? String ?? "")
            let names = artists(song)
            let variant = names.count > 1 || title.range(of: #"(?<![a-z])(live|cover|karaoke|instrumental|dj|ktv|feat|remix)(?![a-z])|合唱|翻唱|伴奏|现场|現場|混音"#, options: .regularExpression) != nil
            return (artistQuery && names.first == keyword ? 8 : 0) + (variant ? 0 : 4) +
                (title == keyword ? 3 : title.hasPrefix(keyword) ? 2 : title.contains(keyword) ? 1 : 0)
        }
        return unique.enumerated().sorted {
            let a = score($0.element), b = score($1.element)
            return a == b ? $0.offset < $1.offset : a > b
        }.map(\.element)
    }
}
