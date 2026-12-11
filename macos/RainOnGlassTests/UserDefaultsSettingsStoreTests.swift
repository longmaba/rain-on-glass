import Testing
import Foundation
@testable import RainOnGlass

struct UserDefaultsSettingsStoreTests {
    /// The one sanctioned use of UserDefaults.standard in tests: in the test host this is the separate
    /// Debug domain (com.longmaba.RainOnGlass.debug), never the user's real app domain. Exercises the
    /// production conformance end-to-end — a broken conformance (e.g. one whose setter recurses into
    /// itself) crashes or hangs here rather than in the user's hands.
    @Test func productionConformanceRoundTrips() {
        let store: any SettingsStore = UserDefaults.standard
        let dataKey = "test.settingsStore.\(UUID().uuidString)"
        let stringKey = "test.settingsStore.\(UUID().uuidString)"
        defer {
            store.setData(nil, forKey: dataKey)
            store.setString(nil, forKey: stringKey)
        }

        let blob = Data([1, 2, 3, 250])
        store.setData(blob, forKey: dataKey)
        #expect(store.data(forKey: dataKey) == blob)

        store.setString("hello", forKey: stringKey)
        #expect(store.string(forKey: stringKey) == "hello")

        store.setData(nil, forKey: dataKey)
        #expect(store.data(forKey: dataKey) == nil)
        store.setString(nil, forKey: stringKey)
        #expect(store.string(forKey: stringKey) == nil)
    }
}
