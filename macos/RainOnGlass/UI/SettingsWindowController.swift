import AppKit
import SwiftUI

/// Closes on ⌘W and Esc regardless of what the app's main menu contains.
final class SettingsWindow: NSWindow {
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
           event.charactersIgnoringModifiers?.lowercased() == "w" {
            close()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { // Esc
            close()
            return
        }
        super.keyDown(with: event)
    }

    override func cancelOperation(_ sender: Any?) {
        close()
    }
}

enum SettingsTab: String, CaseIterable {
    case general = "General"
    case rain = "Rain"
    case scene = "Scene"
    case performance = "Performance"
    case about = "About"

    var symbol: String {
        switch self {
        case .general: return "gearshape"
        case .rain: return "cloud.rain"
        case .scene: return "photo"
        case .performance: return "gauge.with.dots.needle.67percent"
        case .about: return "info.circle"
        }
    }
}

/// A standard preferences window: toolbar tabs, fixed content size, Esc/⌘W close. AppKit-managed because
/// SwiftUI's Settings scene is unreliable to open from an LSUIElement menu-bar app.
final class SettingsWindowController: NSObject {
    static let selectedTabKey = "settings.selectedTab"

    let window: NSWindow
    private let tabController = NSTabViewController()
    private let defaults: any SettingsStore

    init(model: AppModel, defaults: any SettingsStore = UserDefaults.standard, frameAutosaveName: String? = "SettingsWindow") {
        self.defaults = defaults
        let window = SettingsWindow(
            contentRect: NSRect(origin: .zero, size: NSSize(width: 560, height: 460)),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.toolbarStyle = .preference
        if let frameAutosaveName { window.setFrameAutosaveName(frameAutosaveName) }
        window.isReleasedWhenClosed = false
        window.contentMinSize = NSSize(width: 560, height: 460)
        window.contentMaxSize = NSSize(width: 560, height: 460)
        self.window = window
        super.init()

        tabController.tabStyle = .toolbar
        for tab in SettingsTab.allCases {
            let item = NSTabViewItem(viewController: NSHostingController(rootView: Self.view(for: tab, model: model)))
            item.label = tab.rawValue
            item.image = NSImage(systemSymbolName: tab.symbol, accessibilityDescription: tab.rawValue)
            tabController.addTabViewItem(item)
        }
        window.contentViewController = tabController
        window.setContentSize(NSSize(width: 560, height: 460))

        if let saved = defaults.string(forKey: Self.selectedTabKey),
           let index = SettingsTab.allCases.firstIndex(where: { $0.rawValue == saved }) {
            tabController.selectedTabViewItemIndex = index
        }
        window.title = SettingsTab.allCases[tabController.selectedTabViewItemIndex].rawValue

        // A TabView managed by a TabViewController rejects a custom delegate — observe instead.
        selectionObserver = tabController.observe(\.selectedTabViewItemIndex) { [weak self] controller, _ in
            guard let self, controller.selectedTabViewItemIndex >= 0,
                  controller.selectedTabViewItemIndex < SettingsTab.allCases.count else { return }
            let label = SettingsTab.allCases[controller.selectedTabViewItemIndex].rawValue
            self.window.title = label
            self.defaults.setString(label, forKey: Self.selectedTabKey)
        }
    }

    private var selectionObserver: NSKeyValueObservation?

    @MainActor static func view(for tab: SettingsTab, model: AppModel) -> some View {
        switch tab {
        case .general: return AnyView(GeneralSettingsTab(model: model))
        case .rain: return AnyView(RainSettingsTab(model: model))
        case .scene: return AnyView(SceneSettingsTab(model: model))
        case .performance: return AnyView(PerformanceSettingsTab(model: model))
        case .about: return AnyView(AboutSettingsTab(model: model))
        }
    }

    private var centeredOnce = false

    func show() {
        NSApp.activate(ignoringOtherApps: true)
        if !centeredOnce {
            // Centre only when no frame was restored from the autosave name.
            if window.frameAutosaveName.isEmpty || !window.setFrameUsingName(window.frameAutosaveName) {
                window.center()
            }
            centeredOnce = true
        }
        window.makeKeyAndOrderFront(nil)
    }

}
