import Foundation
import WebKit
import ImageIO
import UniformTypeIdentifiers

/// Serves the bundled web app and user-chosen media to the wallpaper pages from the custom scheme
/// `rainonglass://app/`, so media is same-origin and WebGL texture uploads stay untainted.
///
/// WKURLSchemeHandler callbacks are delivered on the main thread, and a WKURLSchemeTask must never be
/// touched after its stop() — that raises an exception and crashes the app. All mutable state and every
/// task callback therefore live on the main thread, and both handler callbacks update that state
/// synchronously (via MainActor.assumeIsolated — an async hop would let an already-queued driver
/// continuation deliver into a task WebKit has stopped). Liveness is re-checked right before each
/// didReceive/didFinish, and stop() cancels the serving Task. Only the blocking work (file reads,
/// ImageIO) runs off the main thread, one driver Task per request so a long video range never blocks
/// the other requests.
@MainActor final class WebAssetServer: NSObject, WKURLSchemeHandler {
    static let scheme = "rainonglass"
    static let baseURL = URL(string: "rainonglass://app/")!

    let webRoot: URL

    private var liveTasks: [ObjectIdentifier: Task<Void, Never>] = [:]
    private var registry: [String: MediaItem] = [:]
    private var registryOrder: [String] = []        // oldest first, capped at 8
    private var jpegCache: [String: Data] = [:]     // last 2 image results by token
    private var jpegCacheOrder: [String] = []

    init(webRoot: URL) {
        self.webRoot = webRoot.standardizedFileURL
    }

    // MARK: registry

    /// Register a media file; its served URL is "/media/<token>". The registry keeps the 8 most recent.
    func register(_ item: MediaItem) -> PageState.Background {
        if registry[item.token] == nil {
            registry[item.token] = item
            registryOrder.append(item.token)
            while registryOrder.count > 8 {
                let evicted = registryOrder.removeFirst()
                registry.removeValue(forKey: evicted)
            }
        }
        return PageState.Background(kind: item.kind, url: "/media/\(item.token)")
    }

    enum Resource: Equatable {
        case file(URL, mime: String)
        case media(MediaItem)
        case notFound
    }

    /// "/" maps to index.html. Paths must stay inside webRoot after standardising (traversal is rejected).
    func resource(forPath path: String) -> Resource {
        guard let decoded = path.removingPercentEncoding else { return .notFound }
        if decoded.hasPrefix("/media/") {
            let token = String(decoded.dropFirst("/media/".count))
            if let item = registry[token] { return .media(item) }
            return .notFound
        }
        let relative = decoded == "/" ? "index.html" : String(decoded.dropFirst())
        let url = webRoot.appendingPathComponent(relative).standardizedFileURL
        let rootPath = webRoot.path.hasSuffix("/") ? webRoot.path : webRoot.path + "/"
        guard url.path.hasPrefix(rootPath) else { return .notFound }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory), !isDirectory.boolValue else {
            return .notFound
        }
        return .file(url, mime: Self.mimeType(forPathExtension: url.pathExtension))
    }

    // MARK: Range requests

    enum RangeRequest: Equatable {
        case full
        case partial(ClosedRange<Int64>)
        case unsatisfiable
    }

    /// Parses a single-range "bytes=…" header. Anything malformed or multi-range falls back to .full.
    static func parseRange(_ header: String?, fileLength: Int64) -> RangeRequest {
        guard let header, header.hasPrefix("bytes=") else { return .full }
        let spec = header.dropFirst("bytes=".count)
        guard !spec.contains(","), let dash = spec.firstIndex(of: "-") else { return .full }
        let startPart = spec[spec.startIndex..<dash]
        let endPart = spec[spec.index(after: dash)...]
        if startPart.isEmpty {
            // Suffix: the last n bytes.
            guard let n = Int64(endPart), n > 0, fileLength > 0 else { return .full }
            let count = min(n, fileLength)
            return .partial((fileLength - count)...(fileLength - 1))
        }
        guard let start = Int64(startPart) else { return .full }
        guard start < fileLength else { return .unsatisfiable }
        let end: Int64
        if endPart.isEmpty {
            end = fileLength - 1
        } else if let parsed = Int64(endPart) {
            end = min(parsed, fileLength - 1)
        } else {
            return .full
        }
        guard end >= start else { return .full }
        return .partial(start...end)
    }

    static func mimeType(forPathExtension ext: String) -> String {
        switch ext.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        default:
            if let type = UTType(filenameExtension: ext), let mime = type.preferredMIMEType {
                return mime
            }
            return "application/octet-stream"
        }
    }

    // MARK: image downsampling

    /// ImageIO thumbnail: decode + downscale in one step, longest side at most maxPixelSize, JPEG 0.9.
    nonisolated static func downsampledJPEG(contentsOf url: URL, maxPixelSize: Int) -> Data? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
        else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return data as Data
    }

    /// One file chunk of at most 1 MB, read off the main thread. Delivery is pull-based — the driver
    /// awaits one chunk at a time — so even a multi-GB range never accumulates in memory.
    nonisolated static func readChunk(url: URL, offset: Int64, count: Int) async -> Data? {
        await Task.detached {
            guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
            defer { try? handle.close() }
            guard let _ = try? handle.seek(toOffset: UInt64(offset)) else { return nil }
            guard let data = try? handle.read(upToCount: count), !data.isEmpty else { return nil }
            return data
        }.value
    }

    nonisolated static func readFile(_ url: URL) async -> Data? {
        await Task.detached { try? Data(contentsOf: url) }.value
    }

    nonisolated static func downsampledImageData(_ url: URL, maxPixelSize: Int) async -> Data? {
        await Task.detached { downsampledJPEG(contentsOf: url, maxPixelSize: maxPixelSize) }.value
    }

    // MARK: WKURLSchemeHandler

    // The handler callbacks are delivered on the main thread, so state updates must happen
    // synchronously: an async hop would let a driver continuation that was queued before stop()
    // deliver into the stopped task — an NSException crash.
    nonisolated func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        MainActor.assumeIsolated {
            let id = ObjectIdentifier(urlSchemeTask as AnyObject)
            let driver = Task { @MainActor [weak self, weak urlSchemeTask] in
                guard let self, let urlSchemeTask else { return }
                await self.serve(urlSchemeTask, id: id)
            }
            self.liveTasks[id] = driver
        }
    }

    nonisolated func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {
        MainActor.assumeIsolated {
            let id = ObjectIdentifier(urlSchemeTask as AnyObject)
            self.liveTasks.removeValue(forKey: id)?.cancel()
        }
    }

    /// Liveness check: the task is being served only while its driver is registered (stop() removes it).
    private func isLive(_ id: ObjectIdentifier) -> Bool {
        liveTasks[id] != nil
    }

    private func finish(_ id: ObjectIdentifier) {
        liveTasks.removeValue(forKey: id)
    }

    private func serve(_ task: any WKURLSchemeTask, id: ObjectIdentifier) async {
        let path = task.request.url?.path ?? "/"
        let resource = resource(forPath: path)
        switch resource {
        case .notFound:
            respondError(task, id: id, status: 404)
        case .file(let url, let mime):
            await serveStaticFile(task, id: id, url: url, mime: mime)
        case .media(let item):
            switch item.kind {
            case .image:
                await serveImageMedia(task, id: id, item: item)
            case .video:
                let rangeHeader = task.request.value(forHTTPHeaderField: "Range")
                await serveVideoMedia(task, id: id, item: item, rangeHeader: rangeHeader)
            }
        }
    }

    private func respondError(_ task: any WKURLSchemeTask, id: ObjectIdentifier, status: Int) {
        guard isLive(id), let url = task.request.url else { return }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        task.didReceive(response)
        task.didFinish()
        finish(id)
    }

    private func serveStaticFile(_ task: any WKURLSchemeTask, id: ObjectIdentifier, url: URL, mime: String) async {
        guard let data = await Self.readFile(url) else {
            respondError(task, id: id, status: 404)
            return
        }
        guard isLive(id), let requestURL = task.request.url else { finish(id); return }
        let response = HTTPURLResponse(url: requestURL, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
            "Content-Type": mime,
            "Content-Length": "\(data.count)",
            "Cache-Control": "no-store",
        ])!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
        finish(id)
    }

    /// Images are decoded + downsampled to at most 2560 px (the renderer samples them into a half-res
    /// target anyway) and served as JPEG; this also normalises HEIC/TIFF. The last 2 results are cached.
    private func serveImageMedia(_ task: any WKURLSchemeTask, id: ObjectIdentifier, item: MediaItem) async {
        var data = jpegCache[item.token]
        if data == nil {
            data = await Self.downsampledImageData(item.fileURL, maxPixelSize: 2560)
            if let data {
                if jpegCache[item.token] == nil {
                    jpegCacheOrder.append(item.token)
                    while jpegCacheOrder.count > 2 {
                        let evicted = jpegCacheOrder.removeFirst()
                        jpegCache.removeValue(forKey: evicted)
                    }
                }
                jpegCache[item.token] = data
            }
        }
        guard isLive(id) else { finish(id); return }
        guard let data else {
            respondError(task, id: id, status: 500)
            return
        }
        guard let requestURL = task.request.url else { finish(id); return }
        let response = HTTPURLResponse(url: requestURL, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
            "Content-Type": "image/jpeg",
            "Content-Length": "\(data.count)",
            "Cache-Control": "no-store",
        ])!
        task.didReceive(response)
        guard isLive(id) else { return }
        task.didReceive(data)
        guard isLive(id) else { return }
        task.didFinish()
        finish(id)
    }

    /// Video streams with proper Range support: 206 + Content-Range, 416 when unsatisfiable, 200 for a
    /// full request. Chunks of at most 1 MB keep memory flat for large files.
    private func serveVideoMedia(_ task: any WKURLSchemeTask, id: ObjectIdentifier, item: MediaItem,
                                 rangeHeader: String?) async {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: item.fileURL.path),
              let length = (attributes[.size] as? NSNumber)?.int64Value else {
            respondError(task, id: id, status: 404)
            return
        }
        let mime = Self.mimeType(forPathExtension: item.fileURL.pathExtension)
        let range = Self.parseRange(rangeHeader, fileLength: length)

        if range == .unsatisfiable {
            guard isLive(id), let requestURL = task.request.url else { finish(id); return }
            let response = HTTPURLResponse(url: requestURL, statusCode: 416, httpVersion: "HTTP/1.1", headerFields: [
                "Content-Range": "bytes */\(length)",
                "Accept-Ranges": "bytes",
            ])!
            task.didReceive(response)
            task.didFinish()
            finish(id)
            return
        }

        let contentRange: ClosedRange<Int64>? = length > 0 ? 0...(length - 1) : nil
        var status = 200
        var serveRange = contentRange
        if case .partial(let partial) = range {
            serveRange = partial
            status = 206
        }
        var headers = [
            "Content-Type": mime,
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
        ]
        var bytesToServe = length
        var startOffset: Int64 = 0
        if let serveRange {
            bytesToServe = serveRange.upperBound - serveRange.lowerBound + 1
            startOffset = serveRange.lowerBound
            headers["Content-Length"] = "\(bytesToServe)"
            if status == 206 {
                headers["Content-Range"] = "bytes \(serveRange.lowerBound)-\(serveRange.upperBound)/\(length)"
            }
        } else {
            headers["Content-Length"] = "0"
        }
        guard isLive(id), let requestURL = task.request.url else { finish(id); return }
        let response = HTTPURLResponse(url: requestURL, statusCode: status, httpVersion: "HTTP/1.1",
                                       headerFields: headers)!
        task.didReceive(response)

        guard bytesToServe > 0 else {
            guard isLive(id) else { return }
            task.didFinish()
            finish(id)
            return
        }
        var offset = startOffset
        var remaining = bytesToServe
        while remaining > 0 {
            guard isLive(id) else { return }
            let count = min(Int64(1024 * 1024), remaining)
            guard let chunk = await Self.readChunk(url: item.fileURL, offset: offset, count: Int(count)) else { break }
            guard isLive(id) else { return }
            task.didReceive(chunk)
            offset += Int64(chunk.count)
            remaining -= Int64(chunk.count)
        }
        guard isLive(id) else { return }
        task.didFinish()
        finish(id)
    }
}
