import AppKit
import Foundation
import Observation

/// Owns one wallpaper window + page per display and keeps them in sync with the settings, the system
/// conditions and the screen configuration. sync() is idempotent and handles every trigger.
@Observable final class WallpaperController {
    enum Status: Equatable {
        case off, starting, running(displays: Int), paused(SuspendReason), failed(String)
    }

    var status: Status = .off
    /// Recomputed on every sync(): non-nil while a target screen's background cannot be resolved.
    var resolverBackgroundError: String?
    /// Set when a page reports a background failure; cleared when a page reports ok or the desired
    /// background URL changes.
    var pageBackgroundError: String?
    /// What the UI shows: a resolver failure wins over a page-reported one.
    var backgroundError: String? { resolverBackgroundError ?? pageBackgroundError }

    let settings: WallpaperSettings
    let power: PowerMonitor
    let assetServer: WebAssetServer

    private struct Entry {
        let window: WallpaperWindow
        let page: WallpaperPage
        var lastDesiredState: PageState?
    }

    private var entries: [CGDirectDisplayID: Entry] = [:]
    private var observers: [NSObjectProtocol] = []
    private var workspaceObservers: [NSObjectProtocol] = []
    private var desktopPictureTimer: Timer?
    private var started = false
    private var syncing = false

    init(settings: WallpaperSettings, power: PowerMonitor, assetServer: WebAssetServer) {
        self.settings = settings
        self.power = power
        self.assetServer = assetServer
    }

    func start() {
        guard !started else { return }
        started = true
        settings.onChange = { [weak self] in self?.sync() }
        power.onChange = { [weak self] in self?.sync() }
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                        object: nil, queue: .main) { [weak self] _ in self?.sync() })
        // Workspace notifications are posted on the workspace's own center, not the default one.
        let wnc = NSWorkspace.shared.notificationCenter
        workspaceObservers.append(wnc.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification,
                                                  object: nil, queue: .main) { [weak self] _ in self?.sync() })
        workspaceObservers.append(wnc.addObserver(forName: NSWorkspace.screensDidWakeNotification,
                                                  object: nil, queue: .main) { [weak self] _ in self?.sync() })
        sync()
    }

    /// Tear everything down (used at quit).
    func stop() {
        started = false
        settings.onChange = nil
        power.onChange = nil
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        for observer in workspaceObservers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        workspaceObservers.removeAll()
        desktopPictureTimer?.invalidate()
        desktopPictureTimer = nil
        for (_, entry) in entries {
            entry.page.invalidate()
            entry.window.orderOut(nil)
        }
        entries.removeAll()
        status = .off
    }

    /// After .failed: reload every page.
    func retry() {
        for (_, entry) in entries {
            if let state = entry.lastDesiredState {
                entry.page.load(state)
            }
        }
        sync()
    }

    func flashLightning() {
        for (_, entry) in entries { entry.page.flashLightning() }
    }

    /// Stats of the primary display's page.
    func stats() async -> RendererStats? {
        guard let primary = NSScreen.screens.first, let id = Self.displayID(for: primary),
              let entry = entries[id] else { return nil }
        return await entry.page.stats()
    }

    nonisolated static func displayID(for screen: NSScreen) -> CGDirectDisplayID? {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
    }

    // MARK: sync

    func sync() {
        guard started, !syncing else { return }
        syncing = true
        defer { syncing = false }

        guard settings.isEnabled else {
            tearDownAll()
            status = .off
            updateDesktopPictureTimer()
            return
        }

        let allScreens = NSScreen.screens
        let targetScreens: [NSScreen]
        switch settings.displayMode {
        case .all: targetScreens = allScreens
        case .mainOnly: targetScreens = allScreens.first.map { [$0] } ?? []
        }

        var targetIDs = Set<CGDirectDisplayID>()
        let primaryID = allScreens.first.flatMap(Self.displayID(for:))
        let suspendReason = SuspensionPolicy.reason(power.conditions,
                                                    pauseOnBattery: settings.pauseOnBattery,
                                                    pauseInLowPowerMode: settings.pauseInLowPowerMode)
        var newBackgroundError: String?

        for screen in targetScreens {
            guard let id = Self.displayID(for: screen) else { continue }
            targetIDs.insert(id)

            // Resolve this screen's background.
            var background: PageState.Background?
            switch settings.backgroundSource {
            case .city:
                break
            case .desktopPicture:
                if let item = BackgroundResolver.desktopPicture(for: screen) {
                    background = assetServer.register(item)
                } else {
                    newBackgroundError = "The desktop picture could not be read"
                }
            case .custom:
                if let url = settings.customBackgroundURL, let item = BackgroundResolver.mediaItem(forFile: url) {
                    background = assetServer.register(item)
                } else {
                    newBackgroundError = "The chosen background file could not be read"
                }
            }

            let state = PageState.make(settings: settings,
                                       isPrimary: id == primaryID,
                                       suspendReason: suspendReason,
                                       background: background,
                                       screenLongSide: max(screen.frame.width, screen.frame.height))

            if var entry = entries[id] {
                if entry.window.frame != screen.frame {
                    entry.window.setFrame(screen.frame, display: true)
                }
                if state != entry.lastDesiredState {
                    if state.background?.url != entry.lastDesiredState?.background?.url {
                        pageBackgroundError = nil
                    }
                    entry.page.apply(state)
                    entry.lastDesiredState = state
                    entries[id] = entry
                }
            } else {
                let window = WallpaperWindow(screen: screen)
                let page = WallpaperPage(assetServer: assetServer)
                page.webView.autoresizingMask = [.width, .height]
                page.webView.frame = window.contentView?.bounds ?? .zero
                window.contentView?.addSubview(page.webView)
                let entry = Entry(window: window, page: page, lastDesiredState: state)
                wirePage(page, displayID: id)
                page.load(state)
                entries[id] = entry
            }
        }

        // Tear down windows for vanished / out-of-scope screens.
        for (id, entry) in entries where !targetIDs.contains(id) {
            tearDown(id: id, entry: entry)
        }

        // A resolver failure replaces the error; otherwise a page-reported failure survives until the
        // page reports ok or the desired background changes (handled in apply/backgroundResult paths).
        resolverBackgroundError = newBackgroundError
        updateStatus()
        updateDesktopPictureTimer()
    }

    private func wirePage(_ page: WallpaperPage, displayID: CGDirectDisplayID) {
        page.onPhaseChange = { [weak self] phase in
            guard let self, let entry = self.entries[displayID] else { return }
            // The window is visible exactly while its page is ready: while loading or after a failure
            // the desktop shows the normal wallpaper instead of a black/blank web view.
            if phase == .ready {
                entry.window.fadeIn()
            } else {
                entry.window.fadeOut { }
            }
            self.updateStatus()
        }
        page.onBackgroundResult = { [weak self] url, ok, message in
            guard let self else { return }
            if ok {
                self.pageBackgroundError = nil
            } else {
                self.pageBackgroundError = message ?? "The background could not be loaded"
            }
        }
    }

    private func updateStatus() {
        guard settings.isEnabled else { status = .off; return }
        for (_, entry) in entries {
            if case .failed(let message) = entry.page.phase {
                status = .failed(message)
                return
            }
        }
        if let reason = SuspensionPolicy.reason(power.conditions,
                                                pauseOnBattery: settings.pauseOnBattery,
                                                pauseInLowPowerMode: settings.pauseInLowPowerMode) {
            status = .paused(reason)
            return
        }
        if !entries.isEmpty, entries.values.allSatisfy({ $0.page.phase == .ready }) {
            status = .running(displays: entries.count)
        } else {
            status = .starting
        }
    }

    private func tearDown(id: CGDirectDisplayID, entry: Entry) {
        entries.removeValue(forKey: id)
        entry.page.invalidate()
        entry.window.fadeOut {
            entry.window.orderOut(nil)
        }
    }

    private func tearDownAll() {
        for (id, entry) in entries {
            tearDown(id: id, entry: entry)
        }
    }

    /// No public notification exists for wallpaper changes: re-resolve the desktop picture periodically.
    private func updateDesktopPictureTimer() {
        let needed = started && settings.isEnabled && settings.backgroundSource == .desktopPicture
        if needed, desktopPictureTimer == nil {
            desktopPictureTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
                self?.sync()
            }
        } else if !needed {
            desktopPictureTimer?.invalidate()
            desktopPictureTimer = nil
        }
    }
}
