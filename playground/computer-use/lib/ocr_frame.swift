import Foundation
import Vision
import AppKit
import CoreGraphics

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: ocr_frame.swift <image-path>\n", stderr)
    exit(2)
}

let imagePath = CommandLine.arguments[1]
guard let nsImage = NSImage(contentsOfFile: imagePath),
      let cgImage = nsImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fputs("Failed to load image: \(imagePath)\n", stderr)
    exit(1)
}

let imgW = cgImage.width
let imgH = cgImage.height

// Sample pixels to detect mostly-black sleep/blank screen
func checkMostlyBlack(_ img: CGImage) -> Bool {
    let w = img.width
    let h = img.height
    guard w > 0 && h > 0 else { return true }
    let bytesPerPixel = 4
    let bytesPerRow = w * bytesPerPixel
    var data = [UInt8](repeating: 0, count: h * bytesPerRow)
    guard let ctx = CGContext(
        data: &data,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: bytesPerRow,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return false }
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))

    // Sample a 24x16 grid in the content area (skip top ~8% titlebar)
    var brightCount = 0
    var totalCount = 0
    let startY = Int(Double(h) * 0.08)
    for gy in 0..<16 {
        let py = startY + ((h - startY - 1) * gy) / 15
        for gx in 0..<24 {
            let px = (w - 1) * gx / 23
            let offset = py * bytesPerRow + px * bytesPerPixel
            let r = Int(data[offset])
            let g = Int(data[offset + 1])
            let b = Int(data[offset + 2])
            if r > 20 || g > 20 || b > 20 {
                brightCount += 1
            }
            totalCount += 1
        }
    }
    return Double(brightCount) / Double(max(1, totalCount)) < 0.03
}

let isMostlyBlack = checkMostlyBlack(cgImage)

var items: [[String: Any]] = []
let request = VNRecognizeTextRequest { req, err in
    if let err = err {
        fputs("OCR error: \(err)\n", stderr)
        return
    }
    guard let observations = req.results as? [VNRecognizedTextObservation] else { return }
    for obs in observations {
        guard let top = obs.topCandidates(1).first else { continue }
        let box = obs.boundingBox
        // Vision bbox origin is bottom-left normalized [0,1]
        let x = box.minX * Double(imgW)
        let y = (1.0 - box.maxY) * Double(imgH)
        let width = box.width * Double(imgW)
        let height = box.height * Double(imgH)
        items.append([
            "text": top.string,
            "confidence": top.confidence,
            "x": Int(round(x)),
            "y": Int(round(y)),
            "width": Int(round(width)),
            "height": Int(round(height)),
            "cx": Int(round(x + width / 2.0)),
            "cy": Int(round(y + height / 2.0))
        ])
    }
}
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "en-US"]
request.usesLanguageCorrection = false

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
try handler.perform([request])

items.sort { a, b in
    let ay = (a["y"] as? Int) ?? 0
    let by = (b["y"] as? Int) ?? 0
    if abs(ay - by) > 10 { return ay < by }
    return ((a["x"] as? Int) ?? 0) < ((b["x"] as? Int) ?? 0)
}

let out: [String: Any] = [
    "imageWidth": imgW,
    "imageHeight": imgH,
    "isMostlyBlack": isMostlyBlack,
    "count": items.count,
    "items": items
]

let json = try JSONSerialization.data(withJSONObject: out, options: [.prettyPrinted, .sortedKeys])
FileHandle.standardOutput.write(json)
print()
