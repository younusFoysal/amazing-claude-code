// The microphone for the extension: a webview may not open one, so this does, and writes what it hears to
// stdout as 16-bit mono PCM. It lives exactly as long as its stdin is open - the extension host dying, however
// abruptly, closes it - so it can never be left listening.
//
//   microphone --list-devices          JSON [{"id","label"}]; asks for no permission
//   microphone --record [--device ID]  records until stdin closes
//   microphone --dry-run               the same life without the microphone, for the tests
//
// Exit: 0 stopped, 2 no permission, 3 the device would not open or went away.

import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation

let rate = 16_000.0
let chunkBytes: UInt32 = 1_600 // 50 ms
let ceilingSeconds = 150.0 // The extension stops after two minutes; this is for an extension that hangs.

func finish(_ code: Int32, _ words: String = "") -> Never {
    if !words.isEmpty { FileHandle.standardError.write((words + "\n").data(using: .utf8)!) }
    _exit(code)
}

// MARK: Devices

func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    // 0 is the main element; its name differs between SDKs.
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: 0)
}

func text(_ device: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var at = address(selector)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(device, &at, 0, nil, &size, &value) == noErr else { return nil }
    return value?.takeRetainedValue() as String?
}

func inputs() -> [[String: String]] {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var at = address(kAudioHardwarePropertyDevices)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &at, 0, nil, &size) == noErr, size > 0 else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &at, 0, nil, &size, &ids) == noErr else { return [] }
    return ids.compactMap { id in
        var streams = address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput)
        var bytes: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(id, &streams, 0, nil, &bytes) == noErr, bytes > 0,
              let uid = text(id, kAudioDevicePropertyDeviceUID), let name = text(id, kAudioObjectPropertyName) else { return nil }
        return ["id": uid, "label": name]
    }
}

// MARK: Recording

let heard: AudioQueueInputCallback = { _, queue, buffer, _, _, _ in
    var from = buffer.pointee.mAudioData
    var left = Int(buffer.pointee.mAudioDataByteSize)
    while left > 0 {
        let wrote = write(1, from, left)
        if wrote < 0 { if errno == EINTR { continue }; finish(0) }
        from += wrote
        left -= wrote
    }
    AudioQueueEnqueueBuffer(queue, buffer, 0, nil)
}

func record(_ device: String) {
    var format = AudioStreamBasicDescription(
        mSampleRate: rate, mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
        mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2, mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
    var made: AudioQueueRef?
    guard AudioQueueNewInput(&format, heard, nil, nil, nil, 0, &made) == noErr, let queue = made else { finish(3, "unavailable") }
    // A device that has been unplugged since it was chosen: the system's default is better than silence.
    if !device.isEmpty, inputs().contains(where: { $0["id"] == device }) {
        var uid = device as CFString
        _ = withUnsafePointer(to: &uid) { AudioQueueSetProperty(queue, kAudioQueueProperty_CurrentDevice, $0, UInt32(MemoryLayout<CFString>.size)) }
    }
    for _ in 0..<6 {
        var buffer: AudioQueueBufferRef?
        guard AudioQueueAllocateBuffer(queue, chunkBytes, &buffer) == noErr, let buffer = buffer else { finish(3, "unavailable") }
        AudioQueueEnqueueBuffer(queue, buffer, 0, nil)
    }
    guard AudioQueueStart(queue, nil) == noErr else { finish(3, "unavailable") }
    AudioQueueAddPropertyListener(queue, kAudioQueueProperty_IsRunning, { _, queue, _ in
        var running: UInt32 = 1
        var size = UInt32(MemoryLayout<UInt32>.size)
        if AudioQueueGetProperty(queue, kAudioQueueProperty_IsRunning, &running, &size) == noErr, running == 0 { finish(3, "stopped") }
    }, nil)
}

// MARK: Start

let arguments = CommandLine.arguments
if arguments.contains("--list-devices") {
    let data = (try? JSONSerialization.data(withJSONObject: inputs())) ?? Data("[]".utf8)
    FileHandle.standardOutput.write(data)
    exit(0)
}
let dry = arguments.contains("--dry-run")
guard dry || arguments.contains("--record") else { finish(64, "usage: microphone --list-devices | --record [--device ID]") }

// First of all, and before any microphone: the question for permission is already worth giving up on.
Thread.detachNewThread {
    var byte: UInt8 = 0
    while true {
        let got = read(0, &byte, 1)
        if got == 0 || (got < 0 && errno != EINTR) { finish(0) }
    }
}
DispatchQueue.global().asyncAfter(deadline: .now() + ceilingSeconds) { finish(0) }

if !dry {
    let at = arguments.firstIndex(of: "--device").map { $0 + 1 } ?? arguments.count
    let device = at < arguments.count ? arguments[at] : ""
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: record(device)
    case .notDetermined:
        AVCaptureDevice.requestAccess(for: .audio) { granted in
            DispatchQueue.main.async { if granted { record(device) } else { finish(2, "denied") } }
        }
    default: finish(2, "denied")
    }
}
dispatchMain()
