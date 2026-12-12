import Testing
import Foundation
@testable import RainOnGlass

struct QualityTests {

    private func ratios(_ points: Double) -> [Quality: Double] {
        var result: [Quality: Double] = [:]
        for quality in Quality.allCases {
            result[quality] = quality.pixelRatio(forLongSidePoints: points)
        }
        return result
    }

    @Test func pixelBudgetPerScreenSize() {
        // 2560-pt screen: high and ultra exactly hit the 2560-px budget.
        var r = ratios(2560)
        #expect(r[.low] == 0.5)
        #expect(r[.medium] == 0.75)
        #expect(r[.high] == 1.0)
        #expect(r[.ultra] == 1.0)
        // 1512-pt (a 14" MacBook Pro): the budget allows supersampling.
        r = ratios(1512)
        #expect(r[.low] == 0.85)
        #expect(r[.medium] == 1.27)
        #expect(r[.high] == 1.69)
        #expect(r[.ultra] == 1.69)
        // 1024-pt: the ratio caps at 2.0.
        r = ratios(1024)
        #expect(r[.low] == 1.25)
        #expect(r[.medium] == 1.88)
        #expect(r[.high] == 2.0)
        #expect(r[.ultra] == 2.0)
        // 6016-pt (Pro Display XDR): the ratio floors at 0.5.
        #expect(Quality.low.pixelRatio(forLongSidePoints: 6016) == 0.5)
    }

    @Test func presets() {
        #expect(Quality.low.bokehSamples == 48)
        #expect(Quality.medium.bokehSamples == 64)
        #expect(Quality.high.bokehSamples == 96)
        #expect(Quality.ultra.bokehSamples == 128)
        #expect(Quality.low.backgroundDivisor == 4)
        #expect(Quality.medium.backgroundDivisor == 3)
        #expect(Quality.high.backgroundDivisor == 2)
        #expect(Quality.ultra.backgroundDivisor == 1)
        #expect(Quality.low.bloomInterval == 2)
        #expect(Quality.medium.bloomInterval == 2)
        #expect(Quality.high.bloomInterval == 2)
        #expect(Quality.ultra.bloomInterval == 1)
        for quality in Quality.allCases {
            #expect(quality.waterResolution == 1.0)
        }
        #expect(Quality.low.renderWidth == 1280)
        #expect(Quality.medium.renderWidth == 1920)
        #expect(Quality.high.renderWidth == 2560)
        #expect(Quality.ultra.renderWidth == 2560)
    }
}
