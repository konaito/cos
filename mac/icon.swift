import AppKit

let source = NSImage(contentsOfFile: CommandLine.arguments[1])!
let iconset = CommandLine.arguments[2]

for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = points * scale
        let bitmap = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        // macOS のアイコンは、1024 の枠の中の 824 に描く。
        let margin = CGFloat(pixels) * 100 / 1024
        source.draw(in: NSRect(x: 0, y: 0, width: pixels, height: pixels).insetBy(dx: margin, dy: margin))
        let name = "icon_\(points)x\(points)\(scale == 2 ? "@2x" : "").png"
        try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: "\(iconset)/\(name)"))
    }
}
