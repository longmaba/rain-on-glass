import Testing
import Foundation
import AppKit
@testable import RainOnGlass

struct WebAssetServerTests {
    private func server() -> WebAssetServer {
        WebAssetServer(webRoot: Bundle.main.resourceURL!.appendingPathComponent("web"))
    }

    @Test func rootAndIndexResolve() {
        let s = server()
        for path in ["/", "/index.html"] {
            guard case .file(let url, let mime) = s.resource(forPath: path) else {
                Issue.record("\(path) did not resolve to a file")
                continue
            }
            #expect(url.lastPathComponent == "index.html")
            #expect(mime.hasPrefix("text/html"))
        }
    }

    @Test func jsFileResolvesWithMime() {
        let s = server()
        guard case .file(_, let mime) = s.resource(forPath: "/js/main.js") else {
            Issue.record("main.js did not resolve")
            return
        }
        #expect(mime == "text/javascript; charset=utf-8")
    }

    @Test func traversalAndMissingRejected() {
        let s = server()
        #expect(s.resource(forPath: "/js/../../Info.plist") == .notFound)
        #expect(s.resource(forPath: "/%2e%2e/x") == .notFound)
        #expect(s.resource(forPath: "/nope.js") == .notFound)
    }

    @Test func registeredMediaResolves() throws {
        let s = server()
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".png")
        try Data([0x89, 0x50, 0x4e, 0x47]).write(to: temp)
        defer { try? FileManager.default.removeItem(at: temp) }
        let item = try #require(BackgroundResolver.mediaItem(forFile: temp))
        let background = s.register(item)
        #expect(background.url == "/media/\(item.token)")
        guard case .media(let found) = s.resource(forPath: background.url) else {
            Issue.record("registered media did not resolve")
            return
        }
        #expect(found == item)
        #expect(s.resource(forPath: "/media/0000000000000000") == .notFound)
    }

    @Test func parseRangeTable() {
        typealias R = WebAssetServer.RangeRequest
        #expect(WebAssetServer.parseRange(nil, fileLength: 1000) == .full)
        #expect(WebAssetServer.parseRange("bytes=0-99", fileLength: 1000) == .partial(0...99))
        #expect(WebAssetServer.parseRange("bytes=100-", fileLength: 1000) == .partial(100...999))
        #expect(WebAssetServer.parseRange("bytes=-500", fileLength: 1000) == .partial(500...999))
        #expect(WebAssetServer.parseRange("bytes=1000-", fileLength: 1000) == .unsatisfiable)
        #expect(WebAssetServer.parseRange("garbage", fileLength: 1000) == .full)
        // End clamped to length-1.
        #expect(WebAssetServer.parseRange("bytes=0-99999", fileLength: 1000) == .partial(0...999))
        #expect(WebAssetServer.parseRange("bytes=0-99,200-299", fileLength: 1000) == .full)
    }

    @Test func downsampledJPEG() throws {
        // Generate a 3000x2000 PNG.
        let width = 3000, height = 2000
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        for i in stride(from: 0, to: pixels.count, by: 4) {
            pixels[i] = 255; pixels[i + 3] = 255
        }
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let context = CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8,
                                bytesPerRow: width * 4, space: colorSpace,
                                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        let image = context.makeImage()!
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".png")
        let dest = CGImageDestinationCreateWithURL(temp as CFURL, "public.png" as CFString, 1, nil)!
        CGImageDestinationAddImage(dest, image, nil)
        CGImageDestinationFinalize(dest)
        defer { try? FileManager.default.removeItem(at: temp) }

        let data = try #require(WebAssetServer.downsampledJPEG(contentsOf: temp, maxPixelSize: 2560))
        let source = CGImageSourceCreateWithData(data as CFData, nil)!
        let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as! [String: Any]
        let w = (props[kCGImagePropertyPixelWidth as String] as? NSNumber)?.intValue ?? 0
        let h = (props[kCGImagePropertyPixelHeight as String] as? NSNumber)?.intValue ?? 0
        #expect(max(w, h) <= 2560)
        #expect(w > 0 && h > 0)
    }
}
