import Testing
import AppKit
import SwiftUI
@testable import RainOnGlass

/// Offscreen UI snapshots for visual review: the menu-bar panel in its states and every Settings tab,
/// in light and dark. Written to <temp>/RainOnGlassTests/ui/, copied into macos/build/artifacts/ui by
/// make test.
@Suite(.serialized)
struct UISnapshotTests {

    static let outputDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("RainOnGlassTests/ui")

    // MARK: rendering helpers

    /// Render a view hierarchy into a 2x PNG. Returns the file URL.
    @MainActor static func renderPNG(rootView: NSView, size: NSSize, appearance: NSAppearance.Name,
                                     name: String) throws -> URL {
        rootView.appearance = NSAppearance(named: appearance)
        rootView.layoutSubtreeIfNeeded()
        let scale = 2
        guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil,
                                            pixelsWide: Int(size.width) * scale,
                                            pixelsHigh: Int(size.height) * scale,
                                            bitsPerSample: 8,
                                            samplesPerPixel: 4,
                                            hasAlpha: true,
                                            isPlanar: false,
                                            colorSpaceName: .deviceRGB,
                                            bytesPerRow: 0,
                                            bitsPerPixel: 0) else {
            throw NSError(domain: "UISnapshotTests", code: 1)
        }
        bitmap.size = size // makes the bitmap '2x'
        rootView.cacheDisplay(in: NSRect(origin: .zero, size: size), to: bitmap)
        guard let png = bitmap.representation(using: .png, properties: [:]) else {
            throw NSError(domain: "UISnapshotTests", code: 2)
        }
        try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)
        let url = outputDir.appendingPathComponent("\(name)-\(appearance == .darkAqua ? "dark" : "light").png")
        try png.write(to: url)
        return url
    }

    /// Host a SwiftUI view in a real (offscreen, ordered-in) window over an explicit backdrop, so layout
    /// passes run for real and the background colour is part of the captured layer tree.
    @MainActor static func hostPanel<V: View>(_ view: V, width: CGFloat, appearance: NSAppearance.Name) -> (NSWindow, NSView) {
        let hosting = NSHostingView(rootView: view)
        hosting.appearance = NSAppearance(named: appearance)
        hosting.frame = NSRect(origin: .zero, size: NSSize(width: width, height: 600))
        hosting.layoutSubtreeIfNeeded()
        let fitting = hosting.fittingSize
        hosting.frame = NSRect(origin: .zero, size: fitting)
        let backdrop = NSView(frame: NSRect(origin: .zero, size: fitting))
        backdrop.wantsLayer = true
        backdrop.appearance = NSAppearance(named: appearance)
        NSAppearance(named: appearance)?.performAsCurrentDrawingAppearance {
            backdrop.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
        }
        backdrop.addSubview(hosting)
        let window = NSWindow(contentRect: NSRect(origin: NSPoint(x: -20000, y: -20000), size: fitting),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: appearance)
        window.contentView = backdrop
        window.orderBack(nil)
        window.layoutIfNeeded()
        // Let SwiftUI complete its render pass for the new appearance.
        RunLoop.current.run(until: Date().addingTimeInterval(0.15))
        window.displayIfNeeded()
        return (window, backdrop)
    }

    static func assertNonTrivial(_ url: URL, _ sourceLocation: SourceLocation = #_sourceLocation) throws {
        let data = try Data(contentsOf: url)
        #expect(data.count > 8_000, "\(url.lastPathComponent) is suspiciously small (\(data.count) bytes)",
                sourceLocation: sourceLocation)
        guard let bitmap = NSBitmapImageRep(data: data) else {
            Issue.record("cannot read back \(url.lastPathComponent)", sourceLocation: sourceLocation)
            return
        }
        // Not a single flat colour: sample a grid.
        var colors = Set<Int>()
        let steps = 16
        for x in stride(from: 0, to: max(bitmap.pixelsWide, 1), by: max(bitmap.pixelsWide / steps, 1)) {
            for y in stride(from: 0, to: max(bitmap.pixelsHigh, 1), by: max(bitmap.pixelsHigh / steps, 1)) {
                if let color = bitmap.colorAt(x: x, y: y) {
                    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
                    color.getRed(&r, green: &g, blue: &b, alpha: &a)
                    colors.insert(Int(r * 128) * 256 * 256 + Int(g * 128) * 256 + Int(b * 128))
                }
            }
        }
        #expect(colors.count > 1, "\(url.lastPathComponent) is a flat colour", sourceLocation: sourceLocation)
    }

    // MARK: panel snapshots

    @MainActor private func makeModel() -> AppModel {
        AppModel(schema: (try? ParamSchema.loadBundled()) ?? testSchema,
                 defaults: InMemorySettingsStore())
    }

    @Test @MainActor func panelSnapshots() throws {
        struct Variant {
            let name: String
            let configure: (AppModel) -> Void
        }
        let variants: [Variant] = [
            Variant(name: "panel-on") { model in
                model.controller.status = .running(displays: 1)
            },
            Variant(name: "panel-sound") { model in
                model.controller.status = .running(displays: 2)
                model.settings.soundEnabled = true
                model.settings.volume = 0.65
                model.settings.applyPreset("Downpour")
                model.settings.soundEnabled = true
            },
            Variant(name: "panel-failed") { model in
                model.controller.status = .failed("The renderer did not come up within 45 seconds")
            },
            Variant(name: "panel-off") { model in
                model.settings.isEnabled = false
                model.controller.status = .off
            },
        ]
        for variant in variants {
            for appearance: NSAppearance.Name in [.darkAqua, .aqua] {
                let model = makeModel()
                variant.configure(model)
                let (window, backdrop) = Self.hostPanel(MenuPanelView(model: model), width: 300,
                                                        appearance: appearance)
                let url = try Self.renderPNG(rootView: backdrop, size: backdrop.frame.size,
                                             appearance: appearance, name: variant.name)
                try Self.assertNonTrivial(url)
                window.orderOut(nil)
            }
        }
    }

    // MARK: settings snapshots

    @Test @MainActor func settingsSnapshots() throws {
        let tabs: [(name: String, index: Int, configure: (AppModel) -> Void)] = [
            ("settings-general", 0, { _ in }),
            ("settings-rain", 1, { _ in }),
            ("settings-scene", 2, { model in
                let temp = FileManager.default.temporaryDirectory
                    .appendingPathComponent("holiday-timelapse.mp4")
                try? Data(repeating: 0, count: 128).write(to: temp)
                model.settings.setCustomBackground(temp)
                model.settings.backgroundSource = .custom
                model.controller.pageBackgroundError = "The chosen background file could not be read"
            }),
            ("settings-performance", 3, { _ in }),
            ("settings-about", 4, { _ in }),
        ]
        for tab in tabs {
            let model = makeModel()
            tab.configure(model)
            let controller = SettingsWindowController(model: model,
                                                      defaults: InMemorySettingsStore(),
                                                      frameAutosaveName: nil)
            (controller.window.contentViewController as? NSTabViewController)?.selectedTabViewItemIndex = tab.index
            // Order in far offscreen so a real layout pass (incl. toolbar) runs.
            controller.window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
            controller.window.orderBack(nil)
            controller.window.layoutIfNeeded()
            controller.window.displayIfNeeded()
            guard let frameView = controller.window.contentView?.superview else {
                Issue.record("no frame view for \(tab.name)")
                continue
            }
            for appearance: NSAppearance.Name in [.darkAqua, .aqua] {
                controller.window.appearance = NSAppearance(named: appearance)
                frameView.layoutSubtreeIfNeeded()
                RunLoop.current.run(until: Date().addingTimeInterval(0.15))
                controller.window.displayIfNeeded()
                let url = try Self.renderPNG(rootView: frameView, size: frameView.frame.size,
                                             appearance: appearance, name: tab.name)
                try Self.assertNonTrivial(url)
            }
            controller.window.close()
        }
    }
}
