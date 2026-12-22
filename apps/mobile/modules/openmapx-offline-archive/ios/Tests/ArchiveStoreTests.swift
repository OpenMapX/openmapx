import CryptoKit
import Foundation
import XCTest
@testable import OfflineArchiveStore

final class ArchiveStoreTests: XCTestCase {
  private var tempDir: URL!
  private var store: ArchiveStore!

  private let instanceA = String(repeating: "a", count: 64)
  private let instanceB = String(repeating: "b", count: 64)
  private let packageId = "omp2-" + String(repeating: "1", count: 64)
  private let assetKey = String(repeating: "c", count: 64)

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("openmapx-archive-test-\(UUID().uuidString)", isDirectory: true)
    store = try ArchiveStore(root: tempDir)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  func testRootAndInstanceDirectoriesExcludedFromBackup() throws {
    _ = try store.putPackage(instanceKey: instanceA, packageId: packageId, recordJson: "{\"id\":\"x\"}")
    let rootValues = try tempDir.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(rootValues.isExcludedFromBackup, true)
    let instanceValues = try tempDir
      .appendingPathComponent(instanceA)
      .resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(instanceValues.isExcludedFromBackup, true)
  }

  private var validRecord: String {
    "{\"id\":\"\(packageId)\",\"manifest\":{\"schemaVersion\":2,\"packageId\":\"\(packageId)\"}}"
  }

  private func revision() throws -> String {
    try XCTUnwrap(store.getPackage(instanceKey: instanceA, packageId: packageId)["revision"] as? String)
  }

  func testStaleDeletionPreservesActiveDownloadAndOtherEntries() throws {
    _ = try store.putPackage(instanceKey: instanceA, packageId: packageId, recordJson: validRecord)
    _ = try store.putPackage(instanceKey: instanceB, packageId: packageId, recordJson: validRecord)
    let stale = try revision()
    _ = try store.appendArchive(instanceKey: instanceA, packageId: packageId, base64Data: "YQ==", expectedByteLength: 1, revision: stale)
    XCTAssertThrowsError(try store.deletePackage(instanceKey: instanceA, packageId: packageId, revision: stale))
    XCTAssertEqual(try store.listPackages(instanceKey: instanceA).first?["partialBytes"] as? Int64, 1)
    _ = try store.deletePackage(instanceKey: instanceA, packageId: packageId, revision: revision())
    XCTAssertTrue(try store.listPackages(instanceKey: instanceA).isEmpty)
    XCTAssertEqual(try store.listPackages(instanceKey: instanceB).count, 1)
  }

  func testAppendReadTruncateFinalizeAndVerify() throws {
    _ = try store.putPackage(instanceKey: instanceA, packageId: packageId, recordJson: validRecord)
    let payload = Data((0..<40_000).map { UInt8($0 & 0xff) })
    let chunk1 = payload.subdata(in: 0..<24_576)
    let chunk2 = payload.subdata(in: 24_576..<40_000)

    let w1 = try store.appendArchive(
      instanceKey: instanceA,
      packageId: packageId,
      base64Data: chunk1.base64EncodedString(),
      expectedByteLength: chunk1.count, revision: revision()
    )
    XCTAssertEqual(w1["byteLength"] as? Int64, 24_576)

    let w2 = try store.appendArchive(
      instanceKey: instanceA,
      packageId: packageId,
      base64Data: chunk2.base64EncodedString(),
      expectedByteLength: chunk2.count, revision: revision()
    )
    XCTAssertEqual(w2["byteLength"] as? Int64, 40_000)

    // Ranged read across boundary
    let r1 = try store.readArchive(
      instanceKey: instanceA,
      packageId: packageId,
      stage: "partial",
      offset: 24_500,
      length: 200, revision: revision()
    )
    XCTAssertEqual(r1["byteLength"] as? Int, 200)
    XCTAssertEqual(Data(base64Encoded: r1["data"] as! String), payload.subdata(in: 24_500..<24_700))

    // Finalize with native SHA-256
    let expectedHash = sha256Hex(payload)
    let finalized = try store.finalizeArchive(
      instanceKey: instanceA,
      packageId: packageId,
      expectedSha256: expectedHash,
      expectedByteLength: Int64(payload.count), revision: revision()
    )
    XCTAssertEqual(finalized["sha256"] as? String, expectedHash)
    XCTAssertEqual(finalized["byteLength"] as? Int64, Int64(payload.count))

    // Partial gone, ready readable and verified
    let partialStat = try store.statArchive(instanceKey: instanceA, packageId: packageId, stage: "partial")
    XCTAssertEqual(partialStat["exists"] as? Bool, false)
    let readyStat = try store.statArchive(instanceKey: instanceA, packageId: packageId, stage: "ready")
    XCTAssertEqual(readyStat["exists"] as? Bool, true)
    XCTAssertEqual(readyStat["byteLength"] as? Int64, Int64(payload.count))

    let verified = try store.verifyArchive(
      instanceKey: instanceA,
      packageId: packageId,
      expectedSha256: expectedHash,
      expectedByteLength: Int64(payload.count), revision: revision()
    )
    XCTAssertEqual(verified["ok"] as? Bool, true)
  }

  func testCorruptFinalizeAndVerifyRejectTruncatedAndBitFlipped() throws {
    _ = try store.putPackage(instanceKey: instanceA, packageId: packageId, recordJson: validRecord)
    let payload = Data("hello offline archive".utf8)
    let expectedHash = sha256Hex(payload)

    // Wrong checksum at finalize
    _ = try store.appendArchive(
      instanceKey: instanceA,
      packageId: packageId,
      base64Data: payload.base64EncodedString(),
      expectedByteLength: payload.count, revision: revision()
    )
    XCTAssertThrowsError(
      try store.finalizeArchive(
        instanceKey: instanceA,
        packageId: packageId,
        expectedSha256: String(repeating: "0", count: 64),
        expectedByteLength: Int64(payload.count), revision: revision()
      )
    ) { error in
      XCTAssertEqual(error as? ArchiveStoreError, .checksumMismatch)
    }
    // Corrupt partial was removed and ready does not exist
    XCTAssertEqual(
      try store.statArchive(instanceKey: instanceA, packageId: packageId, stage: "ready")["exists"] as? Bool,
      false
    )

    // Finalize cleanly, then bit-flip on disk -> verify fails and deletes ready file
    _ = try store.appendArchive(
      instanceKey: instanceA,
      packageId: packageId,
      base64Data: payload.base64EncodedString(),
      expectedByteLength: payload.count, revision: revision()
    )
    _ = try store.finalizeArchive(
      instanceKey: instanceA,
      packageId: packageId,
      expectedSha256: expectedHash,
      expectedByteLength: Int64(payload.count), revision: revision()
    )
    let readyFile = tempDir.appendingPathComponent("\(instanceA)/packages/\(packageId).pmtiles")
    var mutated = try Data(contentsOf: readyFile)
    mutated[0] ^= 0xff
    try mutated.write(to: readyFile)

    let bitFlipCheck = try store.verifyArchive(
      instanceKey: instanceA,
      packageId: packageId,
      expectedSha256: expectedHash,
      expectedByteLength: Int64(payload.count), revision: revision()
    )
    XCTAssertEqual(bitFlipCheck["ok"] as? Bool, false)
    XCTAssertEqual(bitFlipCheck["reason"] as? String, "checksum-mismatch")
    XCTAssertFalse(FileManager.default.fileExists(atPath: readyFile.path))

    // Truncated file on disk -> verify fails with size-mismatch
    _ = try store.appendArchive(
      instanceKey: instanceA,
      packageId: packageId,
      base64Data: payload.base64EncodedString(),
      expectedByteLength: payload.count, revision: revision()
    )
    _ = try store.finalizeArchive(
      instanceKey: instanceA,
      packageId: packageId,
      expectedSha256: expectedHash,
      expectedByteLength: Int64(payload.count), revision: revision()
    )
    try payload.prefix(5).write(to: readyFile)

    let truncatedCheck = try store.verifyArchive(
      instanceKey: instanceA,
      packageId: packageId,
      expectedSha256: expectedHash,
      expectedByteLength: Int64(payload.count), revision: revision()
    )
    XCTAssertEqual(truncatedCheck["ok"] as? Bool, false)
    XCTAssertEqual(truncatedCheck["reason"] as? String, "size-mismatch")
  }

  func testInstanceIsolationAndDeletion() throws {
    _ = try store.putPackage(instanceKey: instanceA, packageId: packageId, recordJson: "{\"server\":\"a\"}")
    _ = try store.writeGlyph(
      instanceKey: instanceA,
      version: "glyphs-v1",
      assetKey: assetKey,
      offset: 0,
      base64Data: Data("glyph".utf8).base64EncodedString(),
      expectedByteLength: 5,
      eof: true
    )

    // Instance B sees nothing from A
    XCTAssertTrue(try store.listPackages(instanceKey: instanceB).isEmpty)
    XCTAssertEqual(
      try store.readGlyph(instanceKey: instanceB, version: "glyphs-v1", assetKey: assetKey, offset: 0)["exists"] as? Bool,
      false
    )

    // Deleting instance A removes all its archives and glyphs without touching B
    _ = try store.putPackage(instanceKey: instanceB, packageId: packageId, recordJson: "{\"server\":\"b\"}")
    _ = try store.deleteInstance(instanceKey: instanceA)
    XCTAssertTrue(try store.listPackages(instanceKey: instanceA).isEmpty)
    XCTAssertEqual(try store.listPackages(instanceKey: instanceB).count, 1)
  }

  func testMultiChunkGlyphWriteReadAndDelete() throws {
    let data = Data((0..<30_000).map { UInt8(($0 * 7) & 0xff) })
    let part1 = data.subdata(in: 0..<24_576)
    let part2 = data.subdata(in: 24_576..<30_000)

    _ = try store.writeGlyph(
      instanceKey: instanceA,
      version: "glyphs-v1",
      assetKey: assetKey,
      offset: 0,
      base64Data: part1.base64EncodedString(),
      expectedByteLength: part1.count,
      eof: false
    )
    // Not visible before eof commit
    XCTAssertEqual(
      try store.readGlyph(instanceKey: instanceA, version: "glyphs-v1", assetKey: assetKey, offset: 0)["exists"] as? Bool,
      false
    )
    _ = try store.writeGlyph(
      instanceKey: instanceA,
      version: "glyphs-v1",
      assetKey: assetKey,
      offset: Int64(part1.count),
      base64Data: part2.base64EncodedString(),
      expectedByteLength: part2.count,
      eof: true
    )

    let r1 = try store.readGlyph(instanceKey: instanceA, version: "glyphs-v1", assetKey: assetKey, offset: 0)
    XCTAssertEqual(r1["exists"] as? Bool, true)
    XCTAssertEqual(r1["eof"] as? Bool, false)
    XCTAssertEqual(r1["totalBytes"] as? Int64, 30_000)
    let r2 = try store.readGlyph(instanceKey: instanceA, version: "glyphs-v1", assetKey: assetKey, offset: 24_576)
    XCTAssertEqual(r2["eof"] as? Bool, true)
    let combined = Data(base64Encoded: r1["data"] as! String)! + Data(base64Encoded: r2["data"] as! String)!
    XCTAssertEqual(combined, data)

    _ = try store.deleteGlyph(instanceKey: instanceA, version: "glyphs-v1", assetKey: nil)
    XCTAssertEqual(
      try store.readGlyph(instanceKey: instanceA, version: "glyphs-v1", assetKey: assetKey, offset: 0)["exists"] as? Bool,
      false
    )
  }

  func testDiscoverUnparseableEntriesAndGuardBytes() throws {
    let dir = tempDir.appendingPathComponent("\(instanceA)/packages")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let ready = dir.appendingPathComponent("\(packageId).pmtiles")
    let partial = dir.appendingPathComponent("\(packageId).pmtiles.part")
    let record = dir.appendingPathComponent("\(packageId).json")
    let payload = Data([1, 2, 3])
    try payload.write(to: partial)
    let other = "omp2-" + String(repeating: "2", count: 64)
    try Data("readable".utf8).write(to: dir.appendingPathComponent("\(other).json"))
    try Data().write(to: dir.appendingPathComponent("bad.json"))
    let link = dir.appendingPathComponent("omp2-\(instanceB).pmtiles")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: partial)
    let list = try store.listPackages(instanceKey: instanceA)
    XCTAssertEqual(list.count, 2)
    XCTAssertEqual(list.first?["partialBytes"] as? Int64, 3)
    try payload.write(to: ready)
    let future = Data("{\"id\":\"\(packageId)\",\"manifest\":{\"schemaVersion\":3,\"packageId\":\"\(packageId)\"}}".utf8)
    for data in [Data(), Data([0xff]), Data(count: 65537), future] {
      try data.write(to: record)
      let entries = try store.listPackages(instanceKey: instanceA)
      XCTAssertEqual(entries.count, 2)
      XCTAssertEqual(entries.first?["readyBytes"] as? Int64, 3)
      if data != future { XCTAssertEqual(entries.first?["unreadable"] as? Bool, true) }
      XCTAssertThrowsError(try store.putPackage(instanceKey: instanceA, packageId: packageId, recordJson: "{}"))
      XCTAssertThrowsError(try store.truncateArchive(instanceKey: instanceA, packageId: packageId, size: 0))
      XCTAssertThrowsError(try store.appendArchive(instanceKey: instanceA, packageId: packageId, base64Data: "YQ==", expectedByteLength: 1))
      XCTAssertThrowsError(try store.finalizeArchive(instanceKey: instanceA, packageId: packageId, expectedSha256: sha256Hex(payload), expectedByteLength: 3))
      XCTAssertThrowsError(try store.verifyArchive(instanceKey: instanceA, packageId: packageId, expectedSha256: instanceB, expectedByteLength: 3))
      XCTAssertEqual(try Data(contentsOf: partial), payload)
      XCTAssertEqual(try Data(contentsOf: ready), payload)
      XCTAssertEqual(try Data(contentsOf: record), data)
    }
  }

  func testOverflowIsReported() throws {
    let dir = tempDir.appendingPathComponent("\(instanceA)/packages")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    for index in 0...256 {
      try Data().write(to: dir.appendingPathComponent(String(format: "omp2-%064x.json", index)))
    }
    XCTAssertThrowsError(try store.listPackages(instanceKey: instanceA))
  }

  func testRejectsTraversalIdentifiers() {
    XCTAssertThrowsError(try store.listPackages(instanceKey: "../escape")) { error in
      XCTAssertEqual(error as? ArchiveStoreError, .invalidData)
    }
    XCTAssertThrowsError(try store.getPackage(instanceKey: instanceA, packageId: "../bad")) { error in
      XCTAssertEqual(error as? ArchiveStoreError, .invalidData)
    }
    XCTAssertThrowsError(
      try store.readGlyph(instanceKey: instanceA, version: "../bad", assetKey: assetKey, offset: 0)
    ) { error in
      XCTAssertEqual(error as? ArchiveStoreError, .invalidData)
    }
  }
}
