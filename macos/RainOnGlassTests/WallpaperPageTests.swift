import Testing
import Foundation
import AppKit
import WebKit
import AVFoundation
import XCTest
@testable import RainOnGlass

/// Integration tests against the real bundled web app in a real WKWebView. rAF needs an un-occluded
/// window, so every page lives in a small borderless floating window in the top-left of the screen.
@Suite(.serialized)
struct WallpaperPageTests {

    final class Fixture {
        let server: WebAssetServer
        let window: NSWindow
        let page: WallpaperPage

        init(webRoot: URL? = nil) {
            let root = webRoot ?? Bundle.main.resourceURL!.appendingPathComponent("web")
            server = WebAssetServer(webRoot: root)
            let screen = NSScreen.screens.first!
            let frame = NSRect(x: screen.visibleFrame.minX, y: screen.visibleFrame.maxY - 540,
                               width: 960, height: 540)
            window = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.level = .floating
            window.isReleasedWhenClosed = false
            page = WallpaperPage(assetServer: server)
            page.webView.frame = NSRect(x: 0, y: 0, width: 960, height: 540)
            window.contentView = page.webView
            window.orderFrontRegardless()
        }

        func close() {
            page.invalidate()
            window.close()
        }
    }

    struct StateOptions {
        var preset: String?
        var frameRate: Int = 30
        var quality: Quality?
        var sound = false
        var volume = 0.0
        var suspended = false
        var background: PageState.Background?
    }

    static func makeState(lightningOff: Bool = false, _ configure: (inout StateOptions) -> Void = { _ in }) -> PageState {
        var options = StateOptions()
        configure(&options)
        return withStore { defaults in
            let settings = WallpaperSettings(schema: testSchema, defaults: defaults)
            if let preset = options.preset { settings.applyPreset(preset) }
            if let quality = options.quality { settings.quality = quality }
            settings.frameRate = options.frameRate
            settings.soundEnabled = options.sound
            settings.volume = options.volume
            let audioOn = options.sound && !options.suspended
            var state = PageState(params: settings.pageParams(audioOn: audioOn, pixelRatio: settings.quality.pixelRatio(forLongSidePoints: 2560)),
                                  maxFps: options.frameRate,
                                  backgroundFps: Double(options.frameRate) / Double(settings.quality.backgroundDivisor),
                                  bloomInterval: settings.quality.bloomInterval,
                                  suspended: options.suspended,
                                  background: options.background)
            if lightningOff { state.params["lightning"] = 0 }
            return state
        }
    }

    static func waitFor(_ timeout: TimeInterval, _ condition: () async -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if await condition() { return true }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return await condition()
    }

    static func waitForPhase(_ page: WallpaperPage, _ timeout: TimeInterval) async -> WallpaperPage.Phase {
        _ = await waitFor(timeout) { page.phase != .loading }
        return page.phase
    }

    static func evalInt(_ page: WallpaperPage, _ js: String) async -> Int {
        ((try? await page.evaluate(js)) as? NSNumber)?.intValue ?? -1
    }

    static func evalDouble(_ page: WallpaperPage, _ js: String) async -> Double {
        ((try? await page.evaluate(js)) as? NSNumber)?.doubleValue ?? -1
    }

    static func evalBool(_ page: WallpaperPage, _ js: String) async -> Bool {
        ((try? await page.evaluate(js)) as? NSNumber)?.boolValue ?? false
    }

    static func evalString(_ page: WallpaperPage, _ js: String) async -> String? {
        try? await page.evaluate(js) as? String
    }

    static func saveSnapshot(_ page: WallpaperPage, _ name: String) async -> Int {
        guard let jpeg = await page.snapshotJPEG() else { return 0 }
        try? FileManager.default.createDirectory(at: artifactsDirectory(), withIntermediateDirectories: true)
        print("artifacts directory: \(artifactsDirectory().path)")
        writeData(jpeg, to: artifactsDirectory().appendingPathComponent(name))
        return jpeg.count
    }

    // MARK: T1 boot

    @Test func t1boots() async throws {
        let fixture = Fixture()
        defer { fixture.close() }
        fixture.page.load(Self.makeState())
        let phase = await Self.waitForPhase(fixture.page, 60)
        #expect(phase == .ready)
        #expect(await Self.evalBool(fixture.page, "RAIN.error === null"))
        let stats = await fixture.page.stats()
        #expect((stats?.width ?? 0) > 0)
        #expect((stats?.height ?? 0) > 0)
        let size = await Self.saveSnapshot(fixture.page, "wallpaper-city.jpg")
        #expect(size > 20_000)
    }

    // MARK: T2 URL state

    @Test func t2urlState() async throws {
        let fixture = Fixture()
        defer { fixture.close() }
        fixture.page.load(Self.makeState { $0.preset = "Downpour" })
        let phase = await Self.waitForPhase(fixture.page, 60)
        #expect(phase == .ready)
        #expect(await Self.evalDouble(fixture.page, "RAIN.params.rainIntensity") == 0.95)
        #expect(await Self.evalInt(fixture.page, "RAIN.stats().maxFps") == 30)
        #expect(await Self.evalInt(fixture.page, "RAIN.stats().backgroundFps") == 15)  // fixture: 30 fps, High (every 2nd frame)
        #expect(await Self.evalInt(fixture.page, "RAIN.stats().bloomInterval") == 2)
        let display = await Self.evalString(fixture.page,
            "getComputedStyle(document.getElementById('ui-root')).display")
        #expect(display == "none")
        // The bridge pushes backgroundFps changes through RAIN.setBackgroundFps.
        fixture.page.apply(Self.makeState { $0.preset = "Downpour"; $0.quality = .ultra })
        let ultra = await Self.waitFor(5) {
            let fps = await Self.evalInt(fixture.page, "RAIN.stats().backgroundFps")
            let bloom = await Self.evalInt(fixture.page, "RAIN.stats().bloomInterval")
            return fps == 30 && bloom == 1
        }
        #expect(ultra)
    }

    // MARK: T3 apply

    @Test func t3apply() async throws {
        let fixture = Fixture()
        defer { fixture.close() }
        fixture.page.load(Self.makeState())
        let phase = await Self.waitForPhase(fixture.page, 60)
        #expect(phase == .ready)
        fixture.page.apply(Self.makeState { state in
            state.frameRate = 60
        })
        var state = Self.makeState { $0.frameRate = 60 }
        state.params["fogAmount"] = 0.2
        fixture.page.apply(state)
        let ok = await Self.waitFor(5) {
            let fog = await Self.evalDouble(fixture.page, "RAIN.params.fogAmount")
            let fps = await Self.evalInt(fixture.page, "RAIN.stats().maxFps")
            return fog == 0.2 && fps == 60
        }
        #expect(ok)
    }

    // MARK: T4 suspend / resume

    @Test(.enabled(if: DisplaySession.isRenderingPossible,
                   "needs an unlocked, awake display: WebKit suspends rAF while the screen is locked or asleep"))
    func t4suspendResume() async throws {
        let fixture = Fixture()
        defer { fixture.close() }
        fixture.page.load(Self.makeState())
        let phase = await Self.waitForPhase(fixture.page, 60)
        #expect(phase == .ready)

        fixture.page.apply(Self.makeState { $0.suspended = true })
        try? await Task.sleep(for: .milliseconds(500))
        let frameBefore = await Self.evalInt(fixture.page, "RAIN.stats().frame")
        try? await Task.sleep(for: .seconds(1))
        let frameAfter = await Self.evalInt(fixture.page, "RAIN.stats().frame")
        #expect(frameBefore == frameAfter)

        fixture.page.apply(Self.makeState())
        let grew = await Self.waitFor(3) {
            await Self.evalInt(fixture.page, "RAIN.stats().frame") > frameAfter
        }
        #expect(grew)
    }

    // MARK: T5 frame-rate cap

    @Test(.enabled(if: DisplaySession.isRenderingPossible,
                   "needs an unlocked, awake display: WebKit suspends rAF while the screen is locked or asleep"))
    func t5frameCap() async throws {
        let fixture = Fixture()
        defer { fixture.close() }
        fixture.page.load(Self.makeState { $0.frameRate = 15 })
        let phase = await Self.waitForPhase(fixture.page, 60)
        #expect(phase == .ready)

        func measure(seconds: Double) async -> Int {
            let f1 = await Self.evalInt(fixture.page, "RAIN.stats().frame")
            try? await Task.sleep(for: .milliseconds(Int(seconds * 1000)))
            let f2 = await Self.evalInt(fixture.page, "RAIN.stats().frame")
            return f2 - f1
        }

        let capped15 = await measure(seconds: 2)
        print("T5: frames over 2 s at cap 15: \(capped15)")
        #expect(capped15 <= 40)

        fixture.page.apply(Self.makeState { $0.frameRate = 60 })
        try? await Task.sleep(for: .milliseconds(300))
        let capped60 = await measure(seconds: 2)
        print("T5: frames over 2 s at cap 60: \(capped60)")
        #expect(capped60 >= 70)
    }

    // MARK: T5b background refresh rate

    @Test(.enabled(if: DisplaySession.isRenderingPossible,
                   "needs an unlocked, awake display: WebKit suspends rAF while the screen is locked or asleep"))
    func t5bBackgroundRefresh() async throws {
        let fixture = Fixture()
        defer { fixture.close() }
        // Lightning off from the start: a random flash would force extra refreshes and inflate the count.
        fixture.page.load(Self.makeState(lightningOff: true) { $0.frameRate = 60 })
        let phase = await Self.waitForPhase(fixture.page, 60)
        #expect(phase == .ready)
        // High quality (divisor 2): the scene behind the glass refreshes on every 2nd frame.
        try? await Task.sleep(for: .milliseconds(300))
        let f1 = await Self.evalInt(fixture.page, "RAIN.stats().frame")
        let b1 = await Self.evalInt(fixture.page, "RAIN.renderer.stats().backgroundRenders")
        let m1 = await Self.evalInt(fixture.page, "RAIN.renderer.stats().bloomRenders")
        try? await Task.sleep(for: .seconds(2))
        let f2 = await Self.evalInt(fixture.page, "RAIN.stats().frame")
        let b2 = await Self.evalInt(fixture.page, "RAIN.renderer.stats().backgroundRenders")
        let m2 = await Self.evalInt(fixture.page, "RAIN.renderer.stats().bloomRenders")
        let frames = f2 - f1, background = b2 - b1, bloom = m2 - m1
        print("T5b: frames over 2 s at 60 fps: \(frames), background renders: \(background), bloom renders: \(bloom)")
        #expect(frames >= 70)
        #expect(background >= Int((Double(frames) * 0.4).rounded(.down)) && background <= Int((Double(frames) * 0.6).rounded(.up) + 0.5),
                "background renders must be 40-60% of the frame delta (every 2nd frame), got \(background) of \(frames)")
        #expect(bloom >= Int((Double(frames) * 0.4).rounded(.down)) && bloom <= Int((Double(frames) * 0.6).rounded(.up) + 0.5),
                "bloom renders must be 40-60% of the frame delta (every 2nd frame), got \(bloom) of \(frames)")
    }

    // MARK: T5c bloom interval

    @Test func t5cBloomInterval() async throws {
        let fixture = Fixture()
        defer { fixture.close() }
        // Suspended, so only the redraws below render; lightning off, a flash would redraw the bloom every frame.
        fixture.page.load(Self.makeState(lightningOff: true) { $0.suspended = true })
        let phase = await Self.waitForPhase(fixture.page, 60)
        #expect(phase == .ready)
        let suspended = await Self.waitFor(5) { await Self.evalBool(fixture.page, "RAIN.stats().suspended") }
        #expect(suspended)
        #expect(await Self.evalInt(fixture.page, "RAIN.stats().bloomInterval") == 2)
        // Unchanged redraws: the bloom is drawn on every 2nd one.
        let plain = await Self.evalInt(fixture.page,
            "(() => { const R = RAIN.renderer, b = R.bloomRenders; for (let i = 0; i < 6; i++) RAIN.advance(0); return R.bloomRenders - b; })()")
        #expect(plain == 3)
        // A parameter change redraws the background, and the bloom with it, every time.
        let forced = await Self.evalInt(fixture.page,
            "(() => { const R = RAIN.renderer, b = R.bloomRenders; for (const v of [0.31, 0.32, 0.33, 0.34]) RAIN.setParams({ fogAmount: v }); return R.bloomRenders - b; })()")
        #expect(forced == 4)
        #expect(await Self.evalBool(fixture.page, "RAIN.error === null"))
    }

    // MARK: T6 image background

    @Test func t6imageBackground() async throws {
        let png = try Self.makeGradientPNG(width: 3000, height: 2000)
        defer { try? FileManager.default.removeItem(at: png) }
        let fixture = Fixture()
        defer { fixture.close() }
        let item = try #require(BackgroundResolver.mediaItem(forFile: png))
        let background = fixture.server.register(item)

        final class Flag: @unchecked Sendable { var value = false }
        let flag = Flag()
        fixture.page.onBackgroundResult = { url, ok, _ in
            if ok && url != nil { flag.value = true }
        }
        fixture.page.load(Self.makeState { $0.background = background })
        let phase = await Self.waitForPhase(fixture.page, 60)
        #expect(phase == .ready)
        let gotOK = await Self.waitFor(10) { flag.value }
        #expect(gotOK)
        #expect(await Self.evalBool(fixture.page, "RAIN.renderer.stats().imageMode"))
        let size = await Self.saveSnapshot(fixture.page, "wallpaper-image.jpg")
        #expect(size > 20_000)
    }

    // MARK: T7 video background

    @Test func t7videoBackground() async throws {
        // A small generated H.264 clip (colour changes over time so currentTime progress is visible).
        // The test host may not touch the repo volume (TCC removable volumes), so no repo film.
        let film = FileManager.default.temporaryDirectory.appendingPathComponent("rog-testclip.mp4")
        try Self.writeTestClip(to: film)
        defer { try? FileManager.default.removeItem(at: film) }
        let fixture = Fixture()
        defer { fixture.close() }
        let item = try #require(BackgroundResolver.mediaItem(forFile: film))
        #expect(item.kind == .video)
        let background = fixture.server.register(item)

        final class Flag: @unchecked Sendable { var value = false }
        let flag = Flag()
        fixture.page.onBackgroundResult = { url, ok, _ in
            if ok && url != nil { flag.value = true }
        }
        fixture.page.load(Self.makeState { $0.background = background })
        let phase = await Self.waitForPhase(fixture.page, 60)
        #expect(phase == .ready)
        let gotOK = await Self.waitFor(20) { flag.value }
        #expect(gotOK)
        #expect(await Self.evalBool(fixture.page, "RAIN.renderer.stats().imageMode"))

        let t1 = await Self.evalDouble(fixture.page, "RainWallpaper.debug().video.currentTime")
        try? await Task.sleep(for: .seconds(1))
        let t2 = await Self.evalDouble(fixture.page, "RainWallpaper.debug().video.currentTime")
        #expect(t2 > t1)

        fixture.page.apply(Self.makeState { $0.background = background; $0.suspended = true })
        let paused = await Self.waitFor(3) {
            await Self.evalBool(fixture.page, "RainWallpaper.debug().video.paused")
        }
        #expect(paused)
        let size = await Self.saveSnapshot(fixture.page, "wallpaper-video.jpg")
        #expect(size > 20_000)
    }

    // MARK: T8 audio without a user gesture

    @Test func t8audio() async throws {
        let fixture = Fixture()
        defer { fixture.close() }
        fixture.page.load(Self.makeState { $0.sound = true; $0.volume = 0 })
        let phase = await Self.waitForPhase(fixture.page, 60)
        #expect(phase == .ready)
        let running = await Self.waitFor(3) {
            await Self.evalString(fixture.page, "RAIN.audio && RAIN.audio.stats().state") == "running"
        }
        #expect(running)

        fixture.page.apply(Self.makeState())
        let suspended = await Self.waitFor(2) {
            await Self.evalString(fixture.page, "RAIN.audio && RAIN.audio.stats().state") == "suspended"
        }
        #expect(suspended)
    }

    // MARK: T9 missing web app fails (no hang)

    @Test func t9missingWebAppFails() async throws {
        let empty = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: empty, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: empty) }
        let fixture = Fixture(webRoot: empty)
        defer { fixture.close() }
        fixture.page.load(Self.makeState())
        let failed = await Self.waitFor(55) {
            if case .failed = fixture.page.phase { return true }
            return false
        }
        #expect(failed)
    }

    // MARK: helpers

    /// A vertical RGB gradient PNG written to a temp file.
    static func makeGradientPNG(width: Int, height: Int) throws -> URL {
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        for y in 0..<height {
            for x in 0..<width {
                let i = (y * width + x) * 4
                pixels[i] = UInt8(x * 255 / width)
                pixels[i + 1] = UInt8(y * 255 / height)
                pixels[i + 2] = 200
                pixels[i + 3] = 255
            }
        }
        let context = CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8,
                                bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        let image = context.makeImage()!
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".png")
        let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil)!
        CGImageDestinationAddImage(dest, image, nil)
        CGImageDestinationFinalize(dest)
        return url
    }

    /// ~2 s of 320x180 H.264 at 30 fps, the frame colour cycling with time, written with AVAssetWriter.
    static func writeTestClip(to url: URL) throws {
        try? FileManager.default.removeItem(at: url)
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let settings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: 320,
            AVVideoHeightKey: 180,
        ]
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB,
            kCVPixelBufferWidthKey as String: 320,
            kCVPixelBufferHeightKey as String: 180,
        ])
        writer.add(input)
        writer.startWriting()
        writer.startSession(atSourceTime: .zero)
        let frames = 60
        var frame = 0
        while frame < frames {
            while !input.isReadyForMoreMediaData { Thread.sleep(forTimeInterval: 0.005) }
            var pixelBuffer: CVPixelBuffer?
            CVPixelBufferCreate(kCFAllocatorDefault, 320, 180, kCVPixelFormatType_32ARGB, nil, &pixelBuffer)
            guard let buffer = pixelBuffer else { throw NSError(domain: "test", code: 1) }
            CVPixelBufferLockBaseAddress(buffer, [])
            let base = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
            let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
            let red = UInt8((frame * 4) % 256)
            let green = UInt8(255 - (frame * 4) % 256)
            for y in 0..<180 {
                for x in 0..<320 {
                    let p = base + y * bytesPerRow + x * 4
                    p[0] = 255          // A (ARGB)
                    p[1] = red          // R
                    p[2] = green        // G
                    p[3] = 30           // B
                }
            }
            CVPixelBufferUnlockBaseAddress(buffer, [])
            let time = CMTime(value: CMTimeValue(frame), timescale: 30)
            adaptor.append(buffer, withPresentationTime: time)
            frame += 1
        }
        input.markAsFinished()
        let expectation = XCTestExpectation(description: "clip written")
        writer.finishWriting {
            expectation.fulfill()
        }
        XCTWaiter().wait(for: [expectation], timeout: 15)
        if writer.status != .completed {
            throw writer.error ?? NSError(domain: "test", code: 2)
        }
    }
}

