import Testing
import Foundation
@testable import RainOnGlass

struct ParamSchemaTests {
    @Test func bundledSchemaLoads() throws {
        let schema = try ParamSchema.loadBundled()
        #expect(schema.params.count > 20)
    }

    @Test func rainIntensitySpec() {
        let spec = testSchema["rainIntensity"]
        #expect(spec != nil)
        #expect(spec?.def == 0.55)
        #expect(spec?.min == 0)
        #expect(spec?.max == 1)
        #expect(spec?.step == 0.01)
        #expect(spec?.isBool == false)
    }

    @Test func lightningIsBool() {
        let spec = testSchema["lightning"]
        #expect(spec?.isBool == true)
        #expect(spec?.def == 1)
        #expect(spec?.min == 0 && spec?.max == 1 && spec?.step == 1)
    }

    @Test func groupsStartWithRain() {
        #expect(testSchema.groups.first == "Rain")
    }

    @Test func presetsExact() {
        let names = testSchema.presets.map(\.name)
        #expect(names == ["Night drizzle", "Downpour", "After the storm", "Fogged window", "Windy squall"])
        let downpour = testSchema.presets.first { $0.name == "Downpour" }
        #expect(downpour?.values["rainIntensity"] == 0.95)
        let drizzle = testSchema.presets.first { $0.name == "Night drizzle" }
        #expect(drizzle?.values["lightning"] == 0)
    }

    @Test func lookParamsExcludeNonLookKeys() {
        let keys = Set(testSchema.lookParams.map(\.key))
        for key in ["pixelRatio", "audio", "volume", "layerView", "wipeSize"] {
            #expect(!keys.contains(key), "\(key) must not be a look param")
        }
        #expect(keys.contains("rainIntensity"))
    }

    @Test func malformedJSThrows() {
        #expect(throws: (any Error).self) {
            _ = try ParamSchema.load(paramsJS: "this is not valid javascript ((((")
        }
    }
}
