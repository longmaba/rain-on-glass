import Testing
import Foundation
@testable import RainOnGlass

struct FormattingTests {
    @Test func titleCased() {
        #expect("Rain intensity".titleCased == "Rain Intensity")
        #expect("Index of refraction".titleCased == "Index of Refraction")
        #expect("Image blur in drops".titleCased == "Image Blur in Drops")
        #expect("Cat's-eye bokeh".titleCased == "Cat's-Eye Bokeh")
        #expect("Re-fog speed".titleCased == "Re-Fog Speed")
        #expect("Drop roundness (°)".titleCased == "Drop Roundness (°)")
    }

    /// Fraction-digit count derived from the step (locale-independent: both separators accepted).
    private static func fractionDigits(_ string: String) -> Int {
        for separator in [".", ","] {
            if let index = string.lastIndex(of: separator.first!) {
                return string.distance(from: string.index(after: index), to: string.endIndex)
            }
        }
        return 0
    }

    @Test func paramFormat() {
        #expect(ParamFormat.string(1, step: 1) == "1")
        #expect(Self.fractionDigits(ParamFormat.string(0.5, step: 2)) == 0)
        #expect(Self.fractionDigits(ParamFormat.string(0.5, step: 0.5)) == 1)
        #expect(Self.fractionDigits(ParamFormat.string(0.5, step: 0.1)) == 1)
        #expect(Self.fractionDigits(ParamFormat.string(0.5, step: 0.05)) == 2)
        #expect(Self.fractionDigits(ParamFormat.string(0.5, step: 0.01)) == 2)
        #expect(Self.fractionDigits(ParamFormat.string(0.5, step: 0.001)) == 3)
        #expect(ParamFormat.string(1.5, step: 1).hasPrefix("1") || ParamFormat.string(1.5, step: 1).hasPrefix("2"))
    }

    @Test func presetSymbol() {
        #expect(PresetSymbol.name(for: "Night drizzle") == "cloud.drizzle.fill")
        #expect(PresetSymbol.name(for: "Downpour") == "cloud.heavyrain.fill")
        #expect(PresetSymbol.name(for: "After the storm") == "cloud.moon.fill")
        #expect(PresetSymbol.name(for: "Fogged window") == "cloud.fog.fill")
        #expect(PresetSymbol.name(for: "Windy squall") == "wind")
        #expect(PresetSymbol.name(for: "Anything else") == "cloud.rain.fill")
    }

    @Test func statusText() {
        #expect(StatusText.string(for: .off) == "Off")
        #expect(StatusText.string(for: .starting) == "Starting…")
        #expect(StatusText.string(for: .running(displays: 1)) == "On")
        #expect(StatusText.string(for: .running(displays: 2)) == "On · 2 Displays")
        #expect(StatusText.string(for: .paused(.battery)) == "Paused on Battery Power")
        #expect(StatusText.string(for: .paused(.lowPowerMode)) == "Paused in Low Power Mode")
        #expect(StatusText.string(for: .paused(.locked)) == "Paused")
        #expect(StatusText.string(for: .failed("x")) == "Couldn’t Start")
    }
}
