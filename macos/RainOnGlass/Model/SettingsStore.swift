import Foundation

/// The slice of UserDefaults the app needs, so tests can substitute in-memory storage instead of
/// creating real preference domains on disk.
protocol SettingsStore {
    func data(forKey key: String) -> Data?
    func setData(_ data: Data?, forKey key: String)
    func string(forKey key: String) -> String?
    func setString(_ string: String?, forKey key: String)
}

extension UserDefaults: SettingsStore {
    func setData(_ data: Data?, forKey key: String) {
        if let data { set(data, forKey: key) } else { removeObject(forKey: key) }
    }

    func setString(_ string: String?, forKey key: String) {
        if let string { set(string, forKey: key) } else { removeObject(forKey: key) }
    }
}
