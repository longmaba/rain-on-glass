import AppKit
import Foundation

/// The single dependency graph for the app. If the bundled schema cannot load, the app cannot function:
/// show an alert and terminate.
final class AppModel {
    static let shared = AppModel()

    let schema: ParamSchema
    let settings: WallpaperSettings
    let power: PowerMonitor
    let assetServer: WebAssetServer
    let controller: WallpaperController

    private var _settingsWindow: SettingsWindowController?

    /// Owned lazily: the window only exists once the user first opens it.
    var settingsWindow: SettingsWindowController {
        if let existing = _settingsWindow { return existing }
        let created = SettingsWindowController(model: self, defaults: settingsWindowStore)
        _settingsWindow = created
        return created
    }

    convenience init() {
        self.init(schema: Self.loadSchemaOrDie(), defaults: UserDefaults.standard)
    }

    /// Testable init: everything is built but nothing is started (no power monitoring, no windows).
    private let settingsWindowStore: any SettingsStore

    init(schema: ParamSchema, defaults: any SettingsStore) {
        self.schema = schema
        self.settingsWindowStore = defaults
        settings = WallpaperSettings(schema: schema, defaults: defaults)
        power = PowerMonitor()
        let webRoot = Bundle.main.resourceURL!.appendingPathComponent("web")
        assetServer = WebAssetServer(webRoot: webRoot)
        controller = WallpaperController(settings: settings, power: power, assetServer: assetServer)
    }

    private static func loadSchemaOrDie() -> ParamSchema {
        do {
            return try ParamSchema.loadBundled()
        } catch {
            let alert = NSAlert()
            alert.messageText = "Rain on Glass cannot start"
            alert.informativeText = "The bundled parameter schema is missing or invalid: \(error.localizedDescription)"
            alert.alertStyle = .critical
            alert.runModal()
            NSApplication.shared.terminate(nil)
            fatalError("schema failed to load: \(error)")
        }
    }
}
