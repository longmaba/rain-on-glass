import Foundation
import CoreGraphics
@testable import RainOnGlass

/// In-memory settings storage for tests: no preference domains are ever created on disk.
func withStore<T>(_ body: (InMemorySettingsStore) throws -> T) rethrows -> T {
    try body(InMemorySettingsStore())
}

final class InMemorySettingsStore: SettingsStore {
    private var storage: [String: Any] = [:]

    func data(forKey key: String) -> Data? { storage[key] as? Data }
    func setData(_ data: Data?, forKey key: String) { storage[key] = data }
    func string(forKey key: String) -> String? { storage[key] as? String }
    func setString(_ string: String?, forKey key: String) { storage[key] = string }
}

let testSchema: ParamSchema = try! ParamSchema.loadBundled()

/// The test host is signed ad-hoc and has no TCC grant for the removable repo volume: creating files
/// there would pend user consent forever inside open(). Artifacts therefore go to the user temp dir;
/// the Makefile copies them into macos/build/artifacts after the run.
func artifactsDirectory() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("RainOnGlassTests", isDirectory: true)
}

/// True when the screen can actually animate a page: WebKit suspends rAF while the screen is locked
/// or asleep (every window is occluded then).
enum DisplaySession {
    nonisolated static var isRenderingPossible: Bool {
        if let dict = CGSessionCopyCurrentDictionary() as? [String: Any],
           let locked = dict["CGSSessionScreenIsLocked"] as? Int, locked != 0 {
            return false
        }
        return CGDisplayIsAsleep(CGMainDisplayID()) == 0
    }
}

/// Write without going through the TCC-pending path on the repo volume.
func writeData(_ data: Data, to url: URL) {
    FileManager.default.createFile(atPath: url.path, contents: data)
}
