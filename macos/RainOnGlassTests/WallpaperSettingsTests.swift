import Testing
import Foundation
@testable import RainOnGlass

struct WallpaperSettingsTests {
    private func makeSettings(_ defaults: InMemorySettingsStore) -> WallpaperSettings {
        WallpaperSettings(schema: testSchema, defaults: defaults)
    }

    @Test func firstRunDefaults() {
        withStore { defaults in
            let settings = makeSettings(defaults)
            #expect(settings.isEnabled)
            #expect(settings.frameRate == 60)
            #expect(settings.quality == .high)
            #expect(!settings.soundEnabled)
            #expect(settings.isDefaultLook)
            #expect(settings.selectedPreset == nil)
            #expect(settings.value(for: "rainIntensity") == testSchema["rainIntensity"]!.def)
        }
    }

    @Test func applyThenResetLookIsDefault() {
        withStore { defaults in
            let settings = makeSettings(defaults)
            settings.applyPreset("Downpour")
            #expect(!settings.isDefaultLook)
            settings.resetLook()
            #expect(settings.isDefaultLook)
        }
    }

    @Test func flushPersistsOnlyOverrides() {
        withStore { defaults in
            let settings = makeSettings(defaults)
            settings.applyPreset("Downpour")
            settings.flush()
            let data = defaults.data(forKey: WallpaperSettings.storageKey)!
            let json = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
            #expect(json["look"] == nil)
            let overrides = json["lookOverrides"] as? [String: Double]
            #expect(overrides != nil)
            // Exactly the Downpour keys that differ from their schema defaults.
            let preset = testSchema.presets.first { $0.name == "Downpour" }!
            var expected = Set<String>()
            for (key, value) in preset.values {
                if let spec = testSchema[key], abs(value - spec.def) > 1e-9 { expected.insert(key) }
            }
            #expect(Set(overrides?.keys ?? [:].keys) == expected)
        }
    }

    @Test func overridesFollowRetunedDefaults() {
        withStore { defaults in
            // Save an override for one key under the current schema.
            let first = makeSettings(defaults)
            first.setValue(0.9, for: "rainIntensity")
            first.flush()

            // Reopen with a schema whose default for an UNTOUCHED key (fogAmount) changed.
            var newParams = testSchema.params
            let index = newParams.firstIndex { $0.key == "fogAmount" }!
            let spec = newParams[index]
            newParams[index] = ParamSpec(key: spec.key, group: spec.group, label: spec.label,
                                         def: spec.def + 0.11, min: spec.min, max: spec.max,
                                         step: spec.step, isBool: spec.isBool)
            let newSchema = ParamSchema(params: newParams, presets: testSchema.presets)
            let reopened = WallpaperSettings(schema: newSchema, defaults: defaults)
            #expect(reopened.value(for: "fogAmount") == spec.def + 0.11)
            #expect(reopened.value(for: "rainIntensity") == 0.9)
        }
    }

    @Test func legacyFullLookSnapshotIsIgnored() {
        withStore { defaults in
            // Legacy format (never shipped beyond the first day): a full look. It is ignored entirely.
            let json: [String: Any] = [
                "frameRate": 15,
                "look": ["rainIntensity": 0.05, "fogAmount": 0.05],
            ]
            defaults.setData(try! JSONSerialization.data(withJSONObject: json), forKey: WallpaperSettings.storageKey)
            let settings = makeSettings(defaults)
            #expect(settings.isDefaultLook)
            #expect(settings.frameRate == 15)
        }
    }

    @Test func applyPreset() {
        withStore { defaults in
            let settings = makeSettings(defaults)
            settings.applyPreset("Downpour")
            #expect(settings.selectedPreset == "Downpour")
            #expect(settings.value(for: "rainIntensity") == 0.95)
            // Keys not in the preset are back at schema defaults (dirt is not in Downpour).
            #expect(settings.value(for: "dirt") == testSchema["dirt"]!.def)
        }
    }

    @Test func tweakingValueClearsPreset() {
        withStore { defaults in
            let settings = makeSettings(defaults)
            settings.setValue(0.9, for: "rainIntensity")
            #expect(settings.selectedPreset == nil)
        }
    }

    @Test func setValueClampsAndSnaps() {
        withStore { defaults in
            let settings = makeSettings(defaults)
            settings.setValue(5, for: "rainIntensity")
            #expect(settings.value(for: "rainIntensity") == 1)
            settings.setValue(0.123456, for: "rainIntensity")
            #expect(settings.value(for: "rainIntensity") == 0.12)
        }
    }

    @Test func nonLookKeyIgnored() {
        withStore { defaults in
            let settings = makeSettings(defaults)
            settings.setValue(2.0, for: "pixelRatio")
            #expect(settings.value(for: "pixelRatio") == 0)
        }
    }

    @Test func persistenceRoundTrip() {
        withStore { defaults in
            let first = makeSettings(defaults)
            first.applyPreset("Downpour")
            first.frameRate = 15
            first.soundEnabled = true
            first.flush()
            let second = makeSettings(defaults)
            #expect(second.selectedPreset == "Downpour")
            #expect(second.frameRate == 15)
            #expect(second.soundEnabled)
        }
    }

    @Test func corruptStoredDataFallsBack() {
        withStore { defaults in
            defaults.setData(Data([0xde, 0xad, 0xbe, 0xef]), forKey: WallpaperSettings.storageKey)
            let settings = makeSettings(defaults)
            #expect(settings.isDefaultLook)
            #expect(settings.frameRate == 60)
        }
    }

    @Test func unknownStoredKeysDropped() {
        withStore { defaults in
            let first = makeSettings(defaults)
            first.applyPreset("Downpour")
            first.flush()
            // Hand-corrupt: inject an unknown key into the stored overrides.
            if var data = defaults.data(forKey: WallpaperSettings.storageKey),
               var json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               var overrides = json["lookOverrides"] as? [String: Double] {
                overrides["noSuchParam"] = 42
                json["lookOverrides"] = overrides
                data = try! JSONSerialization.data(withJSONObject: json)
                defaults.setData(data, forKey: WallpaperSettings.storageKey)
            }
            let second = makeSettings(defaults)
            #expect(second.value(for: "noSuchParam") == 0)
            #expect(second.selectedPreset == "Downpour")
        }
    }

    @Test func pageParamsQualityAndAudio() {
        withStore { defaults in
            let settings = makeSettings(defaults)
            for quality in Quality.allCases {
                settings.quality = quality
                let params = settings.pageParams(audioOn: true, pixelRatio: quality.pixelRatio(forLongSidePoints: 2560))
                #expect(params["pixelRatio"] == quality.pixelRatio(forLongSidePoints: 2560))
                #expect(params["waterResolution"] == quality.waterResolution)
                #expect(params["bokehSamples"] == quality.bokehSamples)
                #expect(params["audio"] == 1)
                #expect(params["layerView"] == 0)
                #expect(params["volume"] == 0.6)
                #expect(params["pixelRatio"] != nil)
                let off = settings.pageParams(audioOn: false, pixelRatio: 1)
                #expect(off["audio"] == 0)
            }
        }
    }

    @Test func sparseSnapshotKeepsWhatItHas() {
        withStore { defaults in
            // A snapshot with only frameRate and one override: the rest falls back to schema defaults.
            let json: [String: Any] = [
                "frameRate": 60,
                "lookOverrides": ["rainIntensity": 0.77],
            ]
            defaults.setData(try! JSONSerialization.data(withJSONObject: json), forKey: WallpaperSettings.storageKey)
            let settings = makeSettings(defaults)
            #expect(settings.frameRate == 60)
            #expect(settings.value(for: "rainIntensity") == 0.77)
            #expect(settings.value(for: "fogAmount") == testSchema["fogAmount"]!.def)
            #expect(settings.isEnabled)
            #expect(settings.quality == .high)
            #expect(!settings.soundEnabled)
        }
    }

    @Test func resetKeys() {
        withStore { defaults in
            let settings = makeSettings(defaults)
            settings.setValue(0.9, for: "rainIntensity")
            settings.setValue(0.1, for: "fogAmount")
            var count = 0
            settings.onChange = { count += 1 }
            settings.reset(keys: ["rainIntensity"])
            #expect(settings.value(for: "rainIntensity") == testSchema["rainIntensity"]!.def)
            #expect(settings.value(for: "fogAmount") == 0.1)
            #expect(count == 1)
        }
    }

    @Test func onChangeFiresOncePerApplyPreset() {
        withStore { defaults in
            let settings = makeSettings(defaults)
            var count = 0
            settings.onChange = { count += 1 }
            settings.applyPreset("Downpour")
            #expect(count == 1)
        }
    }
}
