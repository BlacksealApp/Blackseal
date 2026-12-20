import Foundation
import NaturalLanguage

let input = FileHandle.standardInput.readDataToEndOfFile()
let words = try JSONDecoder().decode([String].self, from: input)
var related = [String: [String]]()
if let model = NLEmbedding.wordEmbedding(for: .english) {
    for word in words.prefix(16) {
        related[word] = model.neighbors(for: word, maximumCount: 8).map { $0.0 }
    }
}
FileHandle.standardOutput.write(try JSONEncoder().encode(related))
