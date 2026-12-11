import Foundation
import Observation

/// All user settings, persisted as ONE Codable snapshot under the key "settings.v1". Loading sanitises
/// everything against the schema: unknown keys are dropped, missing keys defaulted, values clamped.
@Observable final class WallpaperSettings {
    static let storageKey = "settings.v1"

    let schema: ParamSchema

    var isEnabled: Bool { didSet { mutated() } }
    private(set) var look: [String: Double]
    var soundEnabled: Bool { didSet { mutated() } }
    var volume: Double { didSet { mutated() } }
    var quality: Quality { didSet { mutated() } }
    var frameRate: Int { didSet { mutated() } }
    var backgroundSource: BackgroundSource { didSet { mutated() } }
    private(set) var customBackgroundBookmark: Data?
    var displayMode: DisplayMode { didSet { mutated() } }
    var pauseOnBattery: Bool { didSet { mutated() } }
    var pauseInLowPowerMode: Bool { didSet { mutated() } }

    /// Called synchronously once per mutation (once for batch operations like applyPreset).
    var onChange: (() -> Void)?

    private let defaults: any SettingsStore
    private var flushWorkItem: DispatchWorkItem?
    @ObservationIgnored private var customBackgroundURLCache: (bookmark: Data, url: URL)?

    // Every field optional: a snapshot written by an older/newer build never wipes what it doesn't know.
    // Only look OVERRIDES are stored: untouched parameters always follow the bundled js/params.js,
    // whose defaults are actively retuned. The legacy full `look` field is decoded but ignored.
    private struct Snapshot: Codable {
        var isEnabled: Bool?
        var look: [String: Double]?
        var lookOverrides: [String: Double]?
        var soundEnabled: Bool?
        var volume: Double?
        var quality: Quality?
        var frameRate: Int?
        var backgroundSource: BackgroundSource?
        var customBackgroundBookmark: Data?
        var displayMode: DisplayMode?
        var pauseOnBattery: Bool?
        var pauseInLowPowerMode: Bool?
    }

    init(schema: ParamSchema, defaults: any SettingsStore = UserDefaults.standard) {
        self.schema = schema
        self.defaults = defaults
        var isEnabled = true
        var look = Self.defaultLook(schema: schema)
        var soundEnabled = false
        var volume = 0.6
        var quality = Quality.high
        var frameRate = 60
        var backgroundSource = BackgroundSource.city
        var bookmark: Data?
        var displayMode = DisplayMode.all
        var pauseOnBattery = false
        var pauseInLowPowerMode = true

        if let data = defaults.data(forKey: Self.storageKey),
           let snap = try? JSONDecoder().decode(Snapshot.self, from: data) {
            if let v = snap.isEnabled { isEnabled = v }
            if let v = snap.soundEnabled { soundEnabled = v }
            if let v = snap.volume { volume = min(1, max(0, v)) }
            if let v = snap.quality { quality = v }
            if let v = snap.frameRate { frameRate = v }
            if let v = snap.backgroundSource { backgroundSource = v }
            if let v = snap.customBackgroundBookmark { bookmark = v }
            if let v = snap.displayMode { displayMode = v }
            if let v = snap.pauseOnBattery { pauseOnBattery = v }
            if let v = snap.pauseInLowPowerMode { pauseInLowPowerMode = v }
            // Overlay the stored overrides on the CURRENT schema defaults: unknown keys dropped,
            // values clamped; everything untouched follows the bundled params.js as it is retuned.
            if let overrides = snap.lookOverrides {
                for spec in schema.lookParams {
                    if let stored = overrides[spec.key] {
                        look[spec.key] = min(spec.max, max(spec.min, stored))
                    }
                }
            }
        }
        if !allowedFrameRates.contains(frameRate) { frameRate = 60 }

        self.isEnabled = isEnabled
        self.look = look
        self.soundEnabled = soundEnabled
        self.volume = volume
        self.quality = quality
        self.frameRate = frameRate
        self.backgroundSource = backgroundSource
        self.customBackgroundBookmark = bookmark
        self.displayMode = displayMode
        self.pauseOnBattery = pauseOnBattery
        self.pauseInLowPowerMode = pauseInLowPowerMode
    }

    private static func defaultLook(schema: ParamSchema) -> [String: Double] {
        var look: [String: Double] = [:]
        for spec in schema.lookParams { look[spec.key] = spec.def }
        return look
    }

    func value(for key: String) -> Double { look[key] ?? 0 }

    /// Clamp to [min, max], snap to step from min, round to 6 decimals. Non-look keys are ignored.
    func setValue(_ value: Double, for key: String) {
        guard look[key] != nil, let spec = schema[key] else { return }
        var v = min(spec.max, max(spec.min, value))
        if spec.step > 0 {
            v = spec.min + ((v - spec.min) / spec.step).rounded() * spec.step
            v = min(spec.max, max(spec.min, v))
        }
        v = (v * 1_000_000).rounded() / 1_000_000
        guard look[key] != v else { return }
        look[key] = v
        mutated()
    }

    /// True when every look value is at its schema default.
    var isDefaultLook: Bool {
        for spec in schema.lookParams {
            if abs((look[spec.key] ?? spec.def) - spec.def) > 1e-6 { return false }
        }
        return true
    }

    /// The first preset whose (defaults + preset values) exactly matches the current look.
    var selectedPreset: String? {
        for preset in schema.presets {
            var expected = Self.defaultLook(schema: schema)
            for (key, value) in preset.values where expected[key] != nil { expected[key] = value }
            var match = true
            for (key, value) in expected {
                if abs((look[key] ?? 0) - value) > 1e-6 { match = false; break }
            }
            if match { return preset.name }
        }
        return nil
    }

    func applyPreset(_ name: String) {
        guard let preset = schema.presets.first(where: { $0.name == name }) else { return }
        var newLook = Self.defaultLook(schema: schema)
        for (key, value) in preset.values where newLook[key] != nil { newLook[key] = value }
        look = newLook
        mutated()
    }

    func resetLook() {
        look = Self.defaultLook(schema: schema)
        mutated()
    }

    /// The resolved custom background file. Resolution is cached (this is read on every sync(), i.e.
    /// on every slider tick); a stale-but-resolvable bookmark is refreshed in storage.
    var customBackgroundURL: URL? {
        guard let data = customBackgroundBookmark else { return nil }
        if let cache = customBackgroundURLCache, cache.bookmark == data { return cache.url }
        var stale = false
        guard let url = try? URL(resolvingBookmarkData: data, bookmarkDataIsStale: &stale) else { return nil }
        if stale, let refreshed = try? url.bookmarkData() {
            customBackgroundBookmark = refreshed
            customBackgroundURLCache = (refreshed, url)
            // Persist the refreshed bookmark, but this is not a user-visible change.
            scheduleFlush()
        } else {
            customBackgroundURLCache = (data, url)
        }
        return url
    }

    func setCustomBackground(_ url: URL?) {
        if let url {
            customBackgroundBookmark = try? url.bookmarkData()
        } else {
            customBackgroundBookmark = nil
        }
        customBackgroundURLCache = nil
        mutated()
    }

    /// Reset the given look keys to their schema defaults (one onChange).
    func reset(keys: [String]) {
        var newLook = look
        for key in keys {
            if newLook[key] != nil, let spec = schema[key] {
                newLook[key] = spec.def
            }
        }
        look = newLook
        mutated()
    }

    /// The full parameter set for the web page: the look, the quality-derived keys, audio and volume,
    /// layerView forced to the final image. Only keys that exist in the schema are emitted.
    /// `pixelRatio` is per screen: quality is a pixel budget, so it depends on the screen's size.
    func pageParams(audioOn: Bool, pixelRatio: Double) -> [String: Double] {
        var result: [String: Double] = [:]
        func put(_ key: String, _ value: Double) { if schema[key] != nil { result[key] = value } }
        for (key, value) in look { put(key, value) }
        put("pixelRatio", pixelRatio)
        put("waterResolution", quality.waterResolution)
        put("bokehSamples", quality.bokehSamples)
        put("audio", audioOn ? 1 : 0)
        put("volume", min(1, max(0, volume)))
        put("layerView", 0)
        return result
    }

    // MARK: persistence

    private func mutated() {
        scheduleFlush()
        onChange?()
    }

    private func scheduleFlush() {
        flushWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in self?.flush() }
        flushWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: item)
    }

    /// Write pending changes now (persistence is debounced ~0.3 s otherwise).
    func flush() {
        flushWorkItem?.cancel()
        flushWorkItem = nil
        var overrides: [String: Double] = [:]
        for (key, value) in look {
            if let spec = schema[key], abs(value - spec.def) > 1e-9 { overrides[key] = value }
        }
        let snap = Snapshot(
            isEnabled: isEnabled, look: nil, lookOverrides: overrides.isEmpty ? nil : overrides,
            soundEnabled: soundEnabled, volume: volume,
            quality: quality, frameRate: frameRate, backgroundSource: backgroundSource,
            customBackgroundBookmark: customBackgroundBookmark, displayMode: displayMode,
            pauseOnBattery: pauseOnBattery, pauseInLowPowerMode: pauseInLowPowerMode
        )
        if let data = try? JSONEncoder().encode(snap) {
            defaults.setData(data, forKey: Self.storageKey)
        }
    }
}
