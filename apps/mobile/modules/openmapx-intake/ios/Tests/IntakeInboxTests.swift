import Foundation
import XCTest
@testable import IntakeInbox
final class IntakeInboxTests: XCTestCase {
  var root: URL!
  override func setUpWithError() throws { root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString); try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true) }
  override func tearDownWithError() throws { try? FileManager.default.removeItem(at: root) }
  func testRestartChunksAndExplicitCompletion() throws {
    let store = try IntakeInbox(root: root, writer: "host")
    let item = try store.putText("Berlin")
    let restored = try IntakeInbox(root: root, writer: "extension")
    XCTAssertEqual(try restored.list().first?.id, item.id)
    XCTAssertEqual(try restored.read(item.id, offset: 0).data, Data("Berlin".utf8).base64EncodedString())
    try restored.complete(item.id); try restored.complete(item.id)
    XCTAssertTrue(try restored.list().isEmpty)
    XCTAssertThrowsError(try restored.read("../private", offset: 0))
  }
  func testCapsTTLAndFullInboxErrors() throws {
    var time: Int64 = 1000
    let store = try IntakeInbox(root: root, writer: "host", now: { time })
    XCTAssertThrowsError(try store.putText(String(repeating: "a", count: 4097)))
    for _ in 0..<8 { _ = try store.putText("Berlin") }
    XCTAssertThrowsError(try store.putText("Paris"))
    for _ in 0..<3 { try store.recordError("inbox-full") }
    XCTAssertEqual(try store.list().count, 10)
    time += 86_400_000
    XCTAssertTrue(try store.list().isEmpty)
  }
  func testDocumentAuthorityAndDeleteAfterCopy() throws {
    let inbox = root.appendingPathComponent("Documents/Inbox")
    try FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
    let file = inbox.appendingPathComponent("route.gpx")
    try Data("<gpx/>".utf8).write(to: file)
    let store = try IntakeInbox(root: root.appendingPathComponent("owned"), writer: "host")
    XCTAssertThrowsError(try store.captureDocument(file, osInbox: inbox, openInPlace: true))
    let outside = root.appendingPathComponent("private.gpx")
    try Data("private".utf8).write(to: outside)
    XCTAssertThrowsError(try store.captureDocument(outside, osInbox: inbox, openInPlace: false))
    let symlink = inbox.appendingPathComponent("link.gpx")
    try FileManager.default.createSymbolicLink(at: symlink, withDestinationURL: outside)
    XCTAssertThrowsError(try store.captureDocument(symlink, osInbox: inbox, openInPlace: false))
    XCTAssertEqual(try store.captureDocument(file, osInbox: inbox, openInPlace: false).byteLength, 6)
    XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
  }
  func testLiveOtherWriterStagingIsKept() throws {
    let store = try IntakeInbox(root: root, writer: "host", now: { 100000 })
    let stage = root.appendingPathComponent("staging/extension")
    try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: true)
    let live = stage.appendingPathComponent("99000-\(UUID().uuidString)")
    let stale = stage.appendingPathComponent("1000-\(UUID().uuidString)")
    try Data().write(to: live); try Data().write(to: stale)
    _ = try store.list()
    XCTAssertTrue(FileManager.default.fileExists(atPath: live.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: stale.path))
  }
}

extension IntakeInboxTests {
  func testActualFileSizeAndMalformedMetadataAreRejected() throws {
    let store = try IntakeInbox(root: root.appendingPathComponent("owned"), writer: "host")
    let file = root.appendingPathComponent("large.gpx")
    try Data(repeating: 65, count: IntakePolicy.fileBytes + 1).write(to: file)
    XCTAssertThrowsError(try store.putFile(file, name: "large.gpx"))
    XCTAssertTrue(try store.list().isEmpty)
    let item = try store.putText("Berlin")
    let meta = root.appendingPathComponent("owned/\(item.id)/metadata.json")
    var raw = item.dictionary; raw["path"] = "/private/file"
    try JSONSerialization.data(withJSONObject: raw).write(to: meta)
    XCTAssertTrue(try store.list().isEmpty)
  }
  func testConcurrentWritersDoNotExceedQuota() throws {
    let group = DispatchGroup(), lock = NSLock()
    var successes = 0
    for i in 0..<16 {
      group.enter()
      DispatchQueue.global().async {
        defer { group.leave() }
        if let store = try? IntakeInbox(root: self.root, writer: i % 2 == 0 ? "host" : "extension"), (try? store.putText("Berlin")) != nil {
          lock.lock(); successes += 1; lock.unlock()
        }
      }
    }
    XCTAssertEqual(group.wait(timeout: .now() + 10), .success)
    XCTAssertEqual(successes, 8)
    XCTAssertEqual(try IntakeInbox(root: root, writer: "host").list().count, 8)
  }
  func testChunksRequireAlignedOffsetsAndCancellationNeverCommits() throws {
    let store = try IntakeInbox(root: root.appendingPathComponent("owned"), writer: "host")
    let file = root.appendingPathComponent("route.gpx")
    try Data(repeating: 65, count: 50000).write(to: file)
    XCTAssertThrowsError(try store.putFile(file, name: "route.gpx", cancelled: { true }))
    XCTAssertTrue(try store.list().isEmpty)
    let item = try store.putFile(file, name: "route.gpx")
    XCTAssertEqual(try store.read(item.id, offset: 49152).byteLength, 848)
    XCTAssertTrue(try store.read(item.id, offset: 49152).eof)
    XCTAssertThrowsError(try store.read(item.id, offset: 1))
  }
}

extension IntakeInboxTests {
  func testSharedMetadataContract() throws {
    // The Android, iOS and TypeScript tests all consume the same untrusted descriptors.
    let module = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    let data = try Data(contentsOf: module.appendingPathComponent("android/src/test/resources/intake-metadata.json"))
    let fixture = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    let now = try XCTUnwrap(fixture["now"] as? Int64)
    let id = try XCTUnwrap(fixture["id"] as? String)
    for invalid in try XCTUnwrap(fixture["invalidIds"] as? [String]) {
      XCTAssertFalse(IntakePolicy.validID(invalid))
    }
    let longName = try XCTUnwrap(fixture["spoofedName"] as? String)
    let file = root.appendingPathComponent("source")
    try Data([65]).write(to: file)
    let store = try IntakeInbox(root: root.appendingPathComponent("long-name"), writer: "host")
    XCTAssertThrowsError(try store.putFile(file, name: longName)) { error in
      XCTAssertEqual(error as? IntakeFailure, .unsupported)
    }
    // JSONSerialization on Darwin strips a leading U+FEFF from individual
    // values. Preserve the source name as seen by the production decoder.
    struct Labels: Decodable {
      struct Example: Decodable {
        struct Item: Decodable { let name: String? }
        let item: Item
      }
      let cases: [Example]
    }
    let labels = try JSONDecoder().decode(Labels.self, from: data).cases
    let cases = try XCTUnwrap(fixture["cases"] as? [[String: Any]])
    for (index, example) in cases.enumerated() {
      let storeRoot = root.appendingPathComponent(String(index))
      let store = try IntakeInbox(root: storeRoot, writer: "host", now: { now })
      let dir = storeRoot.appendingPathComponent(id)
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
      var item = try XCTUnwrap(example["item"] as? [String: Any])
      item["name"] = labels[index].item.name
      item["id"] = id
      if item["createdAtMs"] == nil { item["createdAtMs"] = now }
      try JSONSerialization.data(withJSONObject: item).write(to: dir.appendingPathComponent("metadata.json"))
      if item["kind"] as? String != "error" {
        try Data([65]).write(to: dir.appendingPathComponent("data"))
      }
      let listed = try store.list()
      let valid = try XCTUnwrap(example["valid"] as? Bool)
      XCTAssertEqual(listed.count, valid ? 1 : 0, "case \(index)")
      if valid { XCTAssertTrue(NSDictionary(dictionary: try XCTUnwrap(listed.first).dictionary).isEqual(to: item)) }
    }
  }
}
