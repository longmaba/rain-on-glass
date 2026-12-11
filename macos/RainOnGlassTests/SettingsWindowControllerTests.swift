import Testing
import AppKit
@testable import RainOnGlass

@Suite(.serialized)
struct SettingsWindowControllerTests {

    @MainActor private func makeModel() -> AppModel {
        AppModel(schema: testSchema, defaults: InMemorySettingsStore())
    }

    @Test @MainActor func showTabsAndRememberSelection() throws {
        let defaults = InMemorySettingsStore()
        let model = makeModel()
        let controller = SettingsWindowController(model: model, defaults: defaults, frameAutosaveName: nil)
        controller.show()
        #expect(controller.window.isVisible)

        // .toolbar tabStyle builds the toolbar lazily; the tab labels are what matters.
        let labels = controller.window.contentViewController.flatMap {
            ($0 as? NSTabViewController)?.tabViewItems.map(\.label)
        } ?? []
        #expect(labels == ["General", "Rain", "Scene", "Performance", "About"])

        let tabController = try #require(controller.window.contentViewController as? NSTabViewController)
        tabController.selectedTabViewItemIndex = 2 // Scene
        tabController.tabView.selectTabViewItem(at: 2)
        #expect(controller.window.title == "Scene")
        #expect(defaults.string(forKey: SettingsWindowController.selectedTabKey) == "Scene")

        // A second controller on the same defaults opens on the remembered tab.
        let second = SettingsWindowController(model: model, defaults: defaults, frameAutosaveName: nil)
        let secondTabs = try #require(second.window.contentViewController as? NSTabViewController)
        #expect(secondTabs.selectedTabViewItemIndex == 2)

        controller.window.close()
        second.window.close()
    }

    @Test @MainActor func escapeClosesWindow() {
        let model = makeModel()
        let controller = SettingsWindowController(model: model,
                                                  defaults: InMemorySettingsStore(), frameAutosaveName: nil)
        controller.show()
        #expect(controller.window.isVisible)
        let esc = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                                   timestamp: 0, windowNumber: controller.window.windowNumber,
                                   context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}",
                                   isARepeat: false, keyCode: 53)!
        controller.window.keyDown(with: esc)
        #expect(!controller.window.isVisible)
    }

    @Test @MainActor func commandWClosesWindow() {
        let model = makeModel()
        let controller = SettingsWindowController(model: model,
                                                  defaults: InMemorySettingsStore(), frameAutosaveName: nil)
        controller.show()
        #expect(controller.window.isVisible)
        let cmdW = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command,
                                    timestamp: 0, windowNumber: controller.window.windowNumber,
                                    context: nil, characters: "w", charactersIgnoringModifiers: "w",
                                    isARepeat: false, keyCode: 13)!
        #expect(controller.window.performKeyEquivalent(with: cmdW))
        #expect(!controller.window.isVisible)
    }
}

