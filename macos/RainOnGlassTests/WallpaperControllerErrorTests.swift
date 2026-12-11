import Testing
@testable import RainOnGlass
import Foundation

struct WallpaperControllerErrorTests {
    @Test @MainActor func backgroundErrorComputation() {
        let settings = WallpaperSettings(schema: testSchema, defaults: InMemorySettingsStore())
        let controller = WallpaperController(settings: settings, power: PowerMonitor(),
                                             assetServer: WebAssetServer(webRoot: Bundle.main.resourceURL!
                                                .appendingPathComponent("web")))
        #expect(controller.backgroundError == nil)
        // A resolver error wins and is recomputed; a page error shows when there is no resolver error.
        controller.pageBackgroundError = "page failed"
        #expect(controller.backgroundError == "page failed")
        controller.resolverBackgroundError = "cannot resolve"
        #expect(controller.backgroundError == "cannot resolve")
        controller.resolverBackgroundError = nil // a later sync() resolving fine clears it
        #expect(controller.backgroundError == "page failed")
        controller.pageBackgroundError = nil
        #expect(controller.backgroundError == nil)
    }
}
