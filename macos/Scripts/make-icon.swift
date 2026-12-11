#!/usr/bin/swift
//
// make-icon.swift — compose the macOS app icon from a capture of the renderer itself.
//
// The art is produced with headless Chrome:
//   node tools/capture.js --url "index.html?seed=<S>&ui=0&dropSize=2&rainIntensity=0.5&mistRate=0.6&fogAmount=0.45&bokehSize=1.3&sceneBrightness=1.8&exposure=1.15&saturation=1.25&vignette=0.1&grain=0.08&dirt=0.1&lightning=0&bloom=0.8" --t 8 --size 2048x2048 --out out/icon/seed<S>.png
//
// Usage:
//   swift Scripts/make-icon.swift --art <png> --crop <x>,<y>,<size> --out <AppIcon.appiconset dir>
//   swift Scripts/make-icon.swift --sheet <out.png> <art…>          (contact sheet of candidates)
//
// The shipped icon is seed 23, crop 640,1020,800 (x, y from the top-left of the 2048x2048 capture).

import AppKit
import SwiftUI

// MARK: composition

/// The continuous-corner body path: 824x824 centered in 1024, corner radius 185.4.
func bodyPath(canvas: CGFloat = 1024) -> CGPath {
    let size: CGFloat = 824
    let origin = (canvas - size) / 2
    let rect = CGRect(x: origin, y: origin, width: size, height: size)
    return Path(roundedRect: rect, cornerRadius: 185.4, style: .continuous).cgPath
}

func loadImage(_ url: URL) -> CGImage? {
    guard let data = try? Data(contentsOf: url),
          let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(source, 0, nil)
}

/// Draw the full icon composition at 1024x1024: shadow, clipped art fill, sheen, vignette, edge stroke.
func composeIcon(art: CGImage, crop: CGRect) -> CGImage? {
    let canvas = 1024
    guard let ctx = CGContext(data: nil, width: canvas, height: canvas, bitsPerComponent: 8,
                              bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    let path = bodyPath(canvas: CGFloat(canvas))
    let bodyRect = CGRect(x: 100, y: 100, width: 824, height: 824)

    // Drop shadow under the body: black 35%, blur 24, 12 px down (flipped ctx: y up).
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -12), blur: 24, color: CGColor(gray: 0, alpha: 0.35))
    ctx.addPath(path)
    ctx.setFillColor(CGColor(gray: 0, alpha: 1))
    ctx.fillPath()
    ctx.restoreGState()

    // Art crop scaled to fill the body, clipped to it.
    ctx.saveGState()
    ctx.addPath(path)
    ctx.clip()
    guard let cropped = art.cropping(to: crop) else { return nil }
    // Verified empirically: this bitmap context is visually y-up in the output PNG, and
    // CGContextDrawImage places the image upright in it — no flip.
    ctx.draw(cropped, in: bodyRect)

    // Top sheen: white 12% -> clear over the top 45%.
    let sheenColors = [CGColor(gray: 1, alpha: 0.12), CGColor(gray: 1, alpha: 0)] as CFArray
    if let sheen = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: sheenColors, locations: [0, 1]) {
        let top = CGPoint(x: 512, y: bodyRect.maxY)
        let bottom = CGPoint(x: 512, y: bodyRect.maxY - bodyRect.height * 0.45)
        ctx.drawLinearGradient(sheen, start: top, end: bottom, options: [])
    }

    // Edge vignette: radial, clear -> black 22%.
    let vigColors = [CGColor(gray: 0, alpha: 0), CGColor(gray: 0, alpha: 0.22)] as CFArray
    if let vig = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: vigColors, locations: [0.55, 1]) {
        let center = CGPoint(x: 512, y: 512)
        ctx.drawRadialGradient(vig, startCenter: center, startRadius: 0,
                               endCenter: center, endRadius: 600, options: [])
    }

    // Inner edge stroke: 3 px, white 22% at the top fading to 6% at the bottom.
    ctx.saveGState()
    ctx.addPath(path)
    ctx.clip()
    ctx.setLineWidth(6) // clipped to the inside half -> effective 3 px inner stroke
    ctx.addPath(path)
    ctx.replacePathWithStrokedPath()
    ctx.clip()
    let strokeColors = [CGColor(gray: 1, alpha: 0.22), CGColor(gray: 1, alpha: 0.06)] as CFArray
    if let stroke = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: strokeColors, locations: [0, 1]) {
        ctx.drawLinearGradient(stroke, start: CGPoint(x: 512, y: bodyRect.maxY),
                               end: CGPoint(x: 512, y: bodyRect.minY), options: [])
    }
    ctx.restoreGState()
    ctx.restoreGState()

    return ctx.makeImage()
}

func pngData(_ image: CGImage, size: Int) -> Data? {
    guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
                                        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
                                        isPlanar: false, colorSpaceName: .deviceRGB,
                                        bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    NSGraphicsContext.current?.imageInterpolation = .high
    let rect = NSRect(x: 0, y: 0, width: size, height: size)
    NSImage(cgImage: image, size: NSSize(width: 1024, height: 1024)).draw(in: rect)
    NSGraphicsContext.restoreGraphicsState()
    return bitmap.representation(using: .png, properties: [:])
}

// MARK: argument handling

var args = Array(CommandLine.arguments.dropFirst())

func value(for flag: String) -> String? {
    guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
    return args[i + 1]
}

if let sheetPath = value(for: "--sheet") {
    var sheetCrop = CGRect(x: 640, y: 1020, width: 800, height: 800)
    if let cropArg = value(for: "--crop") {
        let parts = cropArg.split(separator: ",").compactMap { Double($0) }
        if parts.count == 3 { sheetCrop = CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[2]) }
    }
    // Contact sheet: same crop of every art file, composed as icons, 3x2 grid at 512 px each,
    // seed number (parsed from the file name) drawn under each.
    let arts = args.filter { !$0.hasPrefix("--") && $0 != sheetPath && !$0.contains(",") }
    var entries: [(label: String, art: CGImage)] = []
    for path in arts {
        let url = URL(fileURLWithPath: path)
        guard let art = loadImage(url) else { continue }
        let digits = url.deletingPathExtension().lastPathComponent.filter(\.isNumber)
        entries.append((label: digits.isEmpty ? url.lastPathComponent : digits, art: art))
    }
    entries.sort { (Int($0.label) ?? 0) < (Int($1.label) ?? 0) }
    let cell: CGFloat = 512
    let labelHeight: CGFloat = 44
    let gap: CGFloat = 24
    let cols = 3
    let rows = (entries.count + cols - 1) / cols
    let width = Int(CGFloat(cols) * cell + CGFloat(cols + 1) * gap)
    let height = Int(CGFloat(rows) * (cell + labelHeight) + CGFloat(rows + 1) * gap)
    guard let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                              bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { exit(1) }
    ctx.setFillColor(CGColor(gray: 0.13, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    // The bitmap context's memory order is y-down == the PNG's visual order, so layout is direct.
    func labelImage(_ text: String) -> CGImage? {
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 28, weight: .medium),
            .foregroundColor: NSColor.white,
        ]
        let attributed = NSAttributedString(string: text, attributes: attrs)
        let size = attributed.size()
        let image = NSImage(size: size, flipped: false) { rect in
            attributed.draw(in: rect)
            return true
        }
        return image.cgImage(forProposedRect: nil, context: nil, hints: nil)
    }
    // The context is visually y-up in the output PNG (verified): convert visual-from-top layout.
    for (index, entry) in entries.enumerated() {
        let col = index % cols
        let row = index / cols
        let x = gap + CGFloat(col) * (cell + gap)
        let yTop = gap + CGFloat(row) * (cell + labelHeight + gap)
        let y = CGFloat(height) - yTop - cell
        guard let icon = composeIcon(art: entry.art, crop: sheetCrop) else { continue }
        ctx.saveGState()
        ctx.translateBy(x: x, y: y)
        ctx.scaleBy(x: cell / 1024, y: cell / 1024)
        ctx.draw(icon, in: CGRect(x: 0, y: 0, width: 1024, height: 1024))
        ctx.restoreGState()
        if let label = labelImage("seed \(entry.label)") {
            // Same upright drawing rule as the art: direct draw in this visually-y-up context.
            let w = CGFloat(label.width)
            let h = CGFloat(label.height)
            ctx.draw(label, in: CGRect(x: x + (cell - w) / 2, y: y - 10 - h, width: w, height: h))
        }
    }
    if let image = ctx.makeImage(),
       let bitmap = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) {
        try? bitmap.write(to: URL(fileURLWithPath: sheetPath))
        print("sheet written: \(sheetPath)")
    }
    exit(0)
}

guard let artPath = value(for: "--art"),
      let cropArg = value(for: "--crop"),
      let outDir = value(for: "--out") else {
    print("usage: make-icon.swift --art <png> --crop <x>,<y>,<size> --out <appiconset dir> | --sheet <out.png> <art…>")
    exit(1)
}

let cropParts = cropArg.split(separator: ",").compactMap { Double($0) }
guard cropParts.count == 3 else { print("bad crop"); exit(1) }
// crop x,y are measured from the TOP-left of the art; CGImage cropping is also top-left — no flip needed.
let crop = CGRect(x: cropParts[0], y: cropParts[1], width: cropParts[2], height: cropParts[2])

let artURL = URL(fileURLWithPath: artPath)
guard let art = loadImage(artURL) else { print("cannot load art"); exit(1) }
guard let icon = composeIcon(art: art, crop: crop) else { print("composition failed"); exit(1) }

// Write the cropped art itself when the output is the committed Design source (--art-out).
if let artOut = value(for: "--art-out"), let cropped = art.cropping(to: crop),
   let data = pngData(cropped, size: Int(crop.width)) {
    try? data.write(to: URL(fileURLWithPath: artOut))
    print("art written: \(artOut)")
}

let setDir = URL(fileURLWithPath: outDir)
try? FileManager.default.createDirectory(at: setDir, withIntermediateDirectories: true)

// 16/32/128/256/512 pt at 1x and 2x.
struct Slot { let pt: Int; let scale: Int; var pixels: Int { pt * scale } }
let slots = [16, 32, 128, 256, 512].flatMap { pt in [Slot(pt: pt, scale: 1), Slot(pt: pt, scale: 2)] }
var images: [[String: Any]] = []
for slot in slots {
    let name = "icon_\(slot.pt)x\(slot.pt)@\(slot.scale)x.png"
    if let data = pngData(icon, size: slot.pixels) {
        try? data.write(to: setDir.appendingPathComponent(name))
        images.append([
            "size": "\(slot.pt)x\(slot.pt)",
            "idiom": "mac",
            "filename": name,
            "scale": "\(slot.scale)x",
        ])
    }
}
let contents: [String: Any] = [
    "images": images,
    "info": ["author": "xcode", "version": 1],
]
if let json = try? JSONSerialization.data(withJSONObject: contents, options: [.prettyPrinted, .sortedKeys]) {
    try? json.write(to: setDir.appendingPathComponent("Contents.json"))
}
print("appiconset written: \(outDir)")
