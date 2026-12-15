// Decode a local asset using AVFoundation. The request is data, never interpolated into source.
import AVFoundation
import Foundation
import ImageIO

struct Request: Decodable {
    struct Crop: Decodable { let x, y, width, height: Int }
    struct Size: Decodable { let width, height: Int }
    struct Audio: Decodable { let start, end: Double }
    let path: String
    let timestamps: [Double]?
    let crop: Crop?
    let size: Size?
    let audio: Audio?
}

enum Failure: Error { case invalidMedia }
func time(_ seconds: Double) -> CMTime { CMTime(seconds: seconds, preferredTimescale: 1_000_000) }

func readAudio(_ asset: AVAsset, _ range: Request.Audio) throws -> Data {
    guard let track = asset.tracks(withMediaType: .audio).first else { throw Failure.invalidMedia }
    let reader = try AVAssetReader(asset: asset)
    reader.timeRange = CMTimeRange(start: time(range.start), end: time(range.end))
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
        AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 24000, AVNumberOfChannelsKey: 1,
        AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false
    ])
    guard reader.canAdd(output) else { throw Failure.invalidMedia }
    reader.add(output)
    guard reader.startReading() else { throw Failure.invalidMedia }
    var pcm = Data()
    while let sample = output.copyNextSampleBuffer() {
        guard let buffer = CMSampleBufferGetDataBuffer(sample) else { throw Failure.invalidMedia }
        let length = CMBlockBufferGetDataLength(buffer)
        let offset = pcm.count
        guard offset + length <= 300 * 48000 else { throw Failure.invalidMedia }
        pcm.count += length
        let status = pcm.withUnsafeMutableBytes { (dst: UnsafeMutableRawBufferPointer) in
            CMBlockBufferCopyDataBytes(buffer, atOffset: 0, dataLength: length, destination: dst.baseAddress!.advanced(by: offset))
        }
        guard status == noErr else { throw Failure.invalidMedia }
    }
    guard reader.status == .completed, pcm.count >= 600 else { throw Failure.invalidMedia }
    var wav = Data("RIFF".utf8)
    func append<T: FixedWidthInteger>(_ value: T) {
        withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) }
    }
    append(UInt32(36 + pcm.count))
    wav.append(contentsOf: "WAVEfmt ".utf8)
    append(UInt32(16)); append(UInt16(1)); append(UInt16(1))
    append(UInt32(24000)); append(UInt32(48000)); append(UInt16(2)); append(UInt16(16))
    wav.append(contentsOf: "data".utf8)
    append(UInt32(pcm.count))
    wav.append(pcm)
    return wav
}

func decode(_ request: Request) throws {
    let asset = AVURLAsset(url: URL(fileURLWithPath: request.path), options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
    guard let video = asset.tracks(withMediaType: .video).first else { throw Failure.invalidMedia }
    if request.timestamps == nil && request.audio == nil {
        let size = video.naturalSize.applying(video.preferredTransform)
        let metadata: [String: Any] = ["width": Int(abs(size.width).rounded()), "height": Int(abs(size.height).rounded()),
            "duration_seconds": asset.duration.seconds, "source_fps": video.nominalFrameRate,
            "has_audio": !asset.tracks(withMediaType: .audio).isEmpty]
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: metadata))
        return
    }
    if let times = request.timestamps, let crop = request.crop, let size = request.size {
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        let rect = CGRect(x: crop.x, y: crop.y, width: crop.width, height: crop.height)
        for timestamp in times {
            try autoreleasepool {
                let original = try generator.copyCGImage(at: time(timestamp), actualTime: nil)
                guard let cropped = original.cropping(to: rect),
                      let ctx = CGContext(data: nil, width: size.width, height: size.height, bitsPerComponent: 8,
                        bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
                    else { throw Failure.invalidMedia }
                ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: size.width, height: size.height))
                let data = NSMutableData()
                guard let frame = ctx.makeImage(), let dest = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil)
                    else { throw Failure.invalidMedia }
                CGImageDestinationAddImage(dest, frame, nil)
                guard CGImageDestinationFinalize(dest) else { throw Failure.invalidMedia }
                print(data.base64EncodedString(options: []))
            }
        }
    }
    if let audio = request.audio { print(try readAudio(asset, audio).base64EncodedString()) }
}

do {
    guard let json = ProcessInfo.processInfo.environment["VIDEO_REQUEST"] else { throw Failure.invalidMedia }
    try decode(JSONDecoder().decode(Request.self, from: Data(json.utf8)))
} catch { exit(1) }
