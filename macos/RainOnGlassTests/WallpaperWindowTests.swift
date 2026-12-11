import Testing
import AppKit
@testable import RainOnGlass

struct WallpaperWindowTests {
    @Test @MainActor func windowConfiguration() {
        let screen = NSScreen.screens.first!
        let window = WallpaperWindow(screen: screen)
        defer { window.orderOut(nil) }
        #expect(window.level == NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow))))
        #expect(window.frame == screen.frame)
        #expect(window.ignoresMouseEvents)
        #expect(window.collectionBehavior.contains(.canJoinAllSpaces))
        #expect(window.collectionBehavior.contains(.stationary))
        #expect(!window.canBecomeKey)
        #expect(!window.canBecomeMain)
    }
}
