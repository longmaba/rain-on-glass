import AppKit
import CryptoKit
import UniformTypeIdentifiers

/// A media file usable as the scene behind the glass, with a stable content token for caching.
struct MediaItem: Equatable {
    let fileURL: URL
    let kind: PageState.Background.Kind
    /// First 16 hex chars of SHA-256("path|mtime|size") — changes whenever the file does.
    let token: String
}

enum BackgroundResolver {
    static func mediaItem(forFile url: URL) -> MediaItem? {
        // The desktop picture is typically a symlink (e.g. DefaultDesktop.heic); resolve it, since the
        // resource values of the symlink itself describe the link, not the image.
        let url = url.resolvingSymlinksInPath()
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey,
                                                             .contentModificationDateKey, .contentTypeKey]),
              values.isRegularFile == true,
              let type = values.contentType else { return nil }
        guard FileManager.default.isReadableFile(atPath: url.path) else { return nil }
        let kind: PageState.Background.Kind
        if type.conforms(to: .image) { kind = .image }
        else if type.conforms(to: .movie) { kind = .video }
        else { return nil }
        let mtime = values.contentModificationDate?.timeIntervalSince1970 ?? 0
        let size = values.fileSize ?? 0
        let digest = SHA256.hash(data: Data("\(url.path)|\(mtime)|\(size)".utf8))
        let token = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
        return MediaItem(fileURL: url, kind: kind, token: token)
    }

    static func desktopPicture(for screen: NSScreen) -> MediaItem? {
        guard let url = NSWorkspace.shared.desktopImageURL(for: screen) else { return nil }
        return mediaItem(forFile: url)
    }
}
