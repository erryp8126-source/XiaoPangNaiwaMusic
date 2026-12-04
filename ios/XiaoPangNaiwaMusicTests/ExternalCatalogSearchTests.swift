import Foundation
import XCTest

final class ExternalCatalogSearchTests: XCTestCase {
    func testPartialFailuresRetryAndKeepIndependentCursors() {
        var clock: TimeInterval = 0
        let lock = NSLock()
        var delays: [TimeInterval] = []
        let engine = ExternalCatalogSearch(now: { clock }, pause: { delay in
            lock.lock()
            delays.append(delay)
            lock.unlock()
        })
        var qqPages: [Int] = []
        var jooxPages: [Int] = []
        var miguPages: [Int] = []
        let loaders: [String: ExternalCatalogSearch.Loader] = [
            "qq": { page in
                qqPages.append(page)
                return CatalogPage(songs: [], full: false)
            },
            "joox": { page in
                jooxPages.append(page)
                throw URLError(.timedOut)
            },
            "migu": { page in
                miguPages.append(page)
                if miguPages.count == 1 { throw CatalogSearchError.invalidResponse }
                return CatalogPage(songs: [], full: true)
            }
        ]
        let first = engine.search(query: "Ada", page: 1, limit: 20, pages: nil, account: "account", loaders: loaders)
        XCTAssertEqual(first["providers"] as? [String: String], ["qq": "ok", "joox": "timeout", "migu": "ok"])
        let next = ["qq": 0, "joox": 1, "migu": 2]
        XCTAssertEqual(first["nextPages"] as? [String: Int], next)
        XCTAssertEqual(first["hasMore"] as? Bool, true)
        XCTAssertEqual(delays, [0.25, 0.25])
        _ = engine.search(query: "Ada", page: 2, limit: 20, pages: next, account: "account", loaders: loaders)
        XCTAssertEqual(qqPages, [1])
        XCTAssertEqual(miguPages, [1, 1, 2])
        XCTAssertEqual(jooxPages, [1, 1, 1, 1])
        clock = 300
        _ = engine.search(query: "Ada", page: 1, limit: 20, pages: nil, account: "account", loaders: loaders)
        XCTAssertEqual(qqPages, [1, 1])
        let failed = engine.search(query: "missing", page: 1, limit: 20, pages: nil, account: "", loaders: [
            "migu": { _ in throw CatalogSearchError.invalidResponse }
        ])
        XCTAssertEqual(failed["providers"] as? [String: String], ["migu": "error"])
        XCTAssertEqual(failed["hasMore"] as? Bool, false)
    }

    func testRanksOriginalsAndDeduplicatesFeaturedArtistsWithCoverFallback() {
        func song(_ source: String, _ name: String, _ names: [String], _ cover: String = "") -> [String: Any] {
            ["provider": source, "name": name, "artists": names.map { ["name": $0] },
             "picId": "invalid", "picUrl": cover]
        }
        let ranked = ExternalCatalogSearch.rank([
            song("joox", "Moon (Live)", ["Ada"]),
            song("migu", "Moon （Ft. Bob）", ["Ada"], "https://migu.cn/art.jpg"),
            song("joox", "Moon", ["Bob", "Ada"]),
            song("joox", "Moon", ["Ada"]),
            song("joox", "Ada Sunrise", ["Ada"])
        ], query: "Ada")
        XCTAssertEqual(ranked.compactMap { $0["name"] as? String }, ["Ada Sunrise", "Moon", "Moon (Live)", "Moon"])
        XCTAssertEqual(ranked.last?["provider"] as? String, "joox")
        XCTAssertEqual(ranked.last?["picUrl"] as? String, "https://migu.cn/art.jpg")
        XCTAssertEqual(ExternalCatalogSearch.jooxCover("bad/path"), "")
        XCTAssertTrue(ExternalCatalogSearch.jooxCover("abcdef1234").hasSuffix("/abcdef1234/500"))
    }

    func testPreservesDifferentRecordingsWithTheSameTitleAndArtists() {
        func song(_ source: String, _ track: String, _ album: String, _ duration: Int, _ cover: String = "") -> [String: Any] {
            ["provider": source, "trackId": track, "name": "Moon", "album": album, "dt": duration,
             "artists": [["name": "Ada"]], "picUrl": cover]
        }
        let ranked = ExternalCatalogSearch.rank([
            song("joox", "studio", "LP", 185000),
            song("migu", "studio-copy", "LP", 186000, "https://migu.cn/studio.jpg"),
            song("joox", "alternate", "Sessions", 185000),
            song("qq", "long", "LP", 188000),
            song("joox", "second-take", "LP", 185000)
        ], query: "Ada")
        XCTAssertEqual(ranked.compactMap { $0["trackId"] as? String }, ["studio", "alternate", "long", "second-take"])
        XCTAssertEqual(ranked[0]["picUrl"] as? String, "https://migu.cn/studio.jpg")
        XCTAssertEqual(ranked[1]["picUrl"] as? String, "")
    }
}
