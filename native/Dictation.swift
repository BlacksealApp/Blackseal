import Foundation
import Speech
import AVFoundation

let engine = AVAudioEngine()
let request = SFSpeechAudioBufferRecognitionRequest()
var task: SFSpeechRecognitionTask?
var recognizer: SFSpeechRecognizer?
var latest = ""
var listening = false
var finishing = false

func report(_ kind: String, _ text: String = "") {
    guard var line = try? JSONSerialization.data(withJSONObject: ["kind": kind, "text": text]) else { return }
    line.append(10)
    FileHandle.standardOutput.write(line)
}

func stopCapture() {
    if listening {
        listening = false
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        request.endAudio()
    }
}

func finish(_ error: String? = nil) -> Never {
    stopCapture()
    if let error = error, latest.isEmpty {
        report("error", error)
    } else if latest.isEmpty {
        report("error", "No speech detected. Try again.")
    } else {
        report("final", latest)
    }
    exit(0)
}

func stop() {
    if finishing { return }
    finishing = true
    if !listening { exit(0) }
    stopCapture()
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { finish() }
}

func begin() {
    guard let speech = SFSpeechRecognizer(), speech.supportsOnDeviceRecognition, speech.isAvailable else {
        finish("On-device speech is unavailable. Check your Mac’s Dictation language in Keyboard settings.")
    }
    recognizer = speech
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else { finish("Select a microphone in Sound settings.") }
    task = speech.recognitionTask(with: request) { result, error in
        DispatchQueue.main.async {
            if let result = result {
                latest = result.bestTranscription.formattedString
                if result.isFinal { finish() }
                report("partial", latest)
            }
            if error != nil { finish("Couldn’t recognize speech. Check your microphone and Dictation settings.") }
        }
    }
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
        request.append(buffer)
    }
    do {
        engine.prepare()
        try engine.start()
        listening = true
        report("listening")
        DispatchQueue.main.asyncAfter(deadline: .now() + 55) { stop() }
    } catch {
        finish("Couldn’t start the microphone.")
    }
}

FileHandle.standardInput.readabilityHandler = { handle in
    let data = handle.availableData
    if data.isEmpty { handle.readabilityHandler = nil }
    DispatchQueue.main.async {
        if data.isEmpty {
            if !finishing { exit(0) }
            return
        }
        stop()
    }
}
AVCaptureDevice.requestAccess(for: .audio) { granted in
    guard granted else {
        DispatchQueue.main.async { finish("Allow microphone access in Privacy & Security.") }
        return
    }
    SFSpeechRecognizer.requestAuthorization { status in
        DispatchQueue.main.async {
            guard status == .authorized else { finish("Allow Speech Recognition in Privacy & Security.") }
            begin()
        }
    }
}
RunLoop.main.run()
