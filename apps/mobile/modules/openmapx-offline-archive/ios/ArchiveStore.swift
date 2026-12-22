import CryptoKit
import Darwin
import Foundation

public enum ArchiveStoreError: String, Error {
  case archiveLimit = "archive-limit"
  case invalidData = "invalid-data"
  case notFound = "not-found"
  case checksumMismatch = "checksum-mismatch"
  case sizeMismatch = "size-mismatch"
  case quotaExceeded = "quota-exceeded"
  case ioError = "io-error"
  case unavailable = "unavailable"
}

/// Instance-scoped native store for offline PMTiles archives, package records,
/// and glyph assets under `<documents>/offline/<instance-key>/`.
public final class ArchiveStore {
  public static let chunkBytes = 24_576
  public static let maxRecords = 256
  public static let maxRecordJsonBytes = 65_536
  public static let maxArchiveBytes: Int64 = 16 * 1024 * 1024 * 1024
  public static let maxGlyphAssetBytes: Int64 = 4 * 1024 * 1024
  private static let hashBufferBytes = 65_536

  private let root: URL
  private let fm = FileManager.default
  // Expo opens a store for each call. Check revisions and mutate under one shared lock.
  private static let lock = NSRecursiveLock()

  public init(root: URL) throws {
    let canonical = root.resolvingSymlinksInPath().standardizedFileURL
    self.root = canonical
    try fm.createDirectory(at: canonical, withIntermediateDirectories: true)
    try Self.configureDirectory(canonical, fm: fm)
  }

  private static func configureDirectory(_ url: URL, fm: FileManager) throws {
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    var mutable = url
    try mutable.setResourceValues(values)
    #if os(iOS)
    try fm.setAttributes(
      [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
      ofItemAtPath: url.path
    )
    #endif
  }

  private func synced<T>(_ work: () throws -> T) throws -> T {
    Self.lock.lock()
    defer { Self.lock.unlock() }
    do {
      return try work()
    } catch let error as ArchiveStoreError {
      throw error
    } catch let error as CocoaError where error.code == .fileWriteOutOfSpace {
      throw ArchiveStoreError.quotaExceeded
    } catch let error as POSIXError where error.code == .ENOSPC {
      throw ArchiveStoreError.quotaExceeded
    } catch {
      let ns = error as NSError
      if ns.domain == NSPOSIXErrorDomain && ns.code == Int(ENOSPC) {
        throw ArchiveStoreError.quotaExceeded
      }
      throw ArchiveStoreError.ioError
    }
  }

  // MARK: - Validation

  private static func isLowerHex(_ value: String, count: Int) -> Bool {
    guard value.utf8.count == count else { return false }
    for byte in value.utf8 {
      let digit = byte >= 48 && byte <= 57
      let lowerHex = byte >= 97 && byte <= 102
      if !digit && !lowerHex { return false }
    }
    return true
  }

  private static func validateInstanceKey(_ key: String) throws {
    guard isLowerHex(key, count: 64) else { throw ArchiveStoreError.invalidData }
  }

  private static func validatePackageId(_ packageId: String) throws {
    guard packageId.hasPrefix("omp2-"),
      isLowerHex(String(packageId.dropFirst(5)), count: 64)
    else {
      throw ArchiveStoreError.invalidData
    }
  }

  private static func validateSha256(_ sha256: String) throws {
    guard isLowerHex(sha256, count: 64) else { throw ArchiveStoreError.invalidData }
  }

  private static func validateGlyphVersion(_ version: String) throws {
    let utf8 = version.utf8
    guard !utf8.isEmpty && utf8.count <= 256 else { throw ArchiveStoreError.invalidData }
    for byte in utf8 {
      let upper = byte >= 65 && byte <= 90
      let lower = byte >= 97 && byte <= 122
      let digit = byte >= 48 && byte <= 57
      let punct = byte == 45 || byte == 95
      if !upper && !lower && !digit && !punct { throw ArchiveStoreError.invalidData }
    }
  }

  private static func validateStage(_ stage: String) throws -> String {
    guard stage == "partial" || stage == "ready" else { throw ArchiveStoreError.invalidData }
    return stage
  }

  private func ensureNotSymlink(_ url: URL) throws {
    var st = stat()
    if lstat(url.path, &st) == 0 {
      if (st.st_mode & S_IFMT) == S_IFLNK {
        throw ArchiveStoreError.invalidData
      }
      let canonical = url.resolvingSymlinksInPath().standardizedFileURL.path
      if canonical != url.standardizedFileURL.path {
        throw ArchiveStoreError.invalidData
      }
      if !canonical.hasPrefix(root.path + "/") && canonical != root.path {
        throw ArchiveStoreError.invalidData
      }
    }
  }

  private func instanceDir(_ instanceKey: String, create: Bool) throws -> URL {
    try Self.validateInstanceKey(instanceKey)
    let dir = root.appendingPathComponent(instanceKey, isDirectory: true)
    try ensureNotSymlink(dir)
    if create && !fm.fileExists(atPath: dir.path) {
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      try Self.configureDirectory(dir, fm: fm)
    }
    try ensureNotSymlink(dir)
    return dir
  }

  private func packagesDir(_ instanceKey: String, create: Bool) throws -> URL {
    let base = try instanceDir(instanceKey, create: create)
    let dir = base.appendingPathComponent("packages", isDirectory: true)
    try ensureNotSymlink(dir)
    if create && !fm.fileExists(atPath: dir.path) {
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      try Self.configureDirectory(dir, fm: fm)
    }
    try ensureNotSymlink(dir)
    return dir
  }

  private func glyphsVersionDir(_ instanceKey: String, version: String, create: Bool) throws -> URL {
    try Self.validateGlyphVersion(version)
    let base = try instanceDir(instanceKey, create: create)
    let glyphs = base.appendingPathComponent("glyphs", isDirectory: true)
    try ensureNotSymlink(glyphs)
    if create && !fm.fileExists(atPath: glyphs.path) {
      try fm.createDirectory(at: glyphs, withIntermediateDirectories: true)
      try Self.configureDirectory(glyphs, fm: fm)
    }
    try ensureNotSymlink(glyphs)
    let dir = glyphs.appendingPathComponent(version, isDirectory: true)
    try ensureNotSymlink(dir)
    if create && !fm.fileExists(atPath: dir.path) {
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      try Self.configureDirectory(dir, fm: fm)
    }
    try ensureNotSymlink(dir)
    return dir
  }

  private func archiveFileURL(
    _ instanceKey: String,
    packageId: String,
    stage: String,
    createDir: Bool
  ) throws -> URL {
    try Self.validatePackageId(packageId)
    let checked = try Self.validateStage(stage)
    let dir = try packagesDir(instanceKey, create: createDir)
    let name = checked == "ready" ? "\(packageId).pmtiles" : "\(packageId).pmtiles.part"
    let url = dir.appendingPathComponent(name, isDirectory: false)
    try ensureNotSymlink(url)
    return url
  }

  private func recordFileURL(_ instanceKey: String, packageId: String, createDir: Bool) throws -> URL {
    try Self.validatePackageId(packageId)
    let dir = try packagesDir(instanceKey, create: createDir)
    let url = dir.appendingPathComponent("\(packageId).json", isDirectory: false)
    try ensureNotSymlink(url)
    return url
  }

  private func regularFileSize(_ url: URL) throws -> Int64? {
    try ensureNotSymlink(url)
    var st = stat()
    guard lstat(url.path, &st) == 0 else {
      if errno == ENOENT { return nil }
      throw ArchiveStoreError.ioError
    }
    guard (st.st_mode & S_IFMT) == S_IFREG else { throw ArchiveStoreError.invalidData }
    return Int64(st.st_size)
  }

  private func computeSha256(_ url: URL) throws -> (byteLength: Int64, sha256: String) {
    try ensureNotSymlink(url)
    guard try regularFileSize(url) != nil else { throw ArchiveStoreError.notFound }
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    var total: Int64 = 0
    while true {
      let chunk = try handle.read(upToCount: Self.hashBufferBytes) ?? Data()
      if chunk.isEmpty { break }
      total += Int64(chunk.count)
      hasher.update(data: chunk)
    }
    let digest = hasher.finalize()
    let hex = digest.map { String(format: "%02x", $0) }.joined()
    return (total, hex)
  }

  private func decodeBase64(_ input: String, expectedByteLength: Int, allowEmpty: Bool) throws -> Data {
    if expectedByteLength == 0 {
      guard allowEmpty && input.isEmpty else { throw ArchiveStoreError.invalidData }
      return Data()
    }
    guard expectedByteLength > 0 && expectedByteLength <= Self.chunkBytes else {
      throw ArchiveStoreError.invalidData
    }
    guard let data = Data(base64Encoded: input), data.count == expectedByteLength else {
      throw ArchiveStoreError.invalidData
    }
    return data
  }

  // MARK: - Package records

  private func packageIds(in dir: URL) throws -> [String] {
    guard fm.fileExists(atPath: dir.path) else { return [] }
    var ids = Set<String>()
    for url in try fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
      let name = url.lastPathComponent
      guard let suffix = [".json", ".pmtiles", ".pmtiles.part"].first(where: name.hasSuffix) else { continue }
      let id = String(name.dropLast(suffix.count))
      guard (try? Self.validatePackageId(id)) != nil, (try? regularFileSize(url)) != nil else { continue }
      ids.insert(id)
      guard ids.count <= Self.maxRecords else { throw ArchiveStoreError.archiveLimit }
    }
    return ids.sorted()
  }

  /// A private revision binds the shell's validation to these three files.
  /// Only metadata and bounded record bytes are read here, never a PMTiles payload.
  private func inspect(_ dir: URL, _ id: String) throws -> [String: Any] {
    try Self.validatePackageId(id)
    var damaged = false
    var identity = ""
    func measure(_ suffix: String) -> Int64? {
      let url = dir.appendingPathComponent(id + suffix)
      var st = stat()
      if lstat(url.path, &st) != 0 {
        if errno != ENOENT { damaged = true }
        identity += "|-"
        return nil
      }
      identity += "|\(st.st_ino):\(st.st_size):\(st.st_mtimespec.tv_sec):\(st.st_mtimespec.tv_nsec)"
      guard (st.st_mode & S_IFMT) == S_IFREG else { damaged = true; return nil }
      return st.st_size
    }
    let size = measure(".json")
    let ready = measure(".pmtiles")
    let partial = measure(".pmtiles.part")
    var text: String?
    if let size {
      if size > 0 && size <= Int64(Self.maxRecordJsonBytes),
        let data = try? Data(contentsOf: dir.appendingPathComponent(id + ".json")),
        data.count == size {
        text = String(data: data, encoding: .utf8)
      }
      if text == nil { damaged = true }
    }
    func bounded(_ count: Int64?) -> Any {
      guard let count else { return NSNull() }
      guard count <= Self.maxArchiveBytes else { damaged = true; return NSNull() }
      return count
    }
    var result: [String: Any] = [
      "recordJson": text as Any? ?? NSNull(),
      "readyBytes": bounded(ready),
      "partialBytes": bounded(partial),
    ]
    if damaged { result["unreadable"] = true }
    if damaged || size != nil || ready != nil || partial != nil {
      let digest = SHA256.hash(data: Data((identity + "|" + (text ?? "")).utf8))
      result["revision"] = digest.map { String(format: "%02x", $0) }.joined()
    }
    return result
  }

  public func listPackages(instanceKey: String) throws -> [[String: Any]] {
    try synced {
      let dir = try packagesDir(instanceKey, create: false)
      return try packageIds(in: dir).map { id in
        var item = try inspect(dir, id)
        item.removeValue(forKey: "revision")
        item["packageId"] = id
        return item
      }
    }
  }

  public func getPackage(instanceKey: String, packageId: String) throws -> [String: Any] {
    try synced { try inspect(packagesDir(instanceKey, create: false), packageId) }
  }

  private func requireRevision(_ key: String, _ id: String, _ revision: String?,
                               creating: Bool = false, deleting: Bool = false) throws {
    let dir = try packagesDir(key, create: false)
    let entry = try inspect(dir, id)
    guard let current = entry["revision"] as? String else {
      guard creating && revision == nil else { throw ArchiveStoreError.invalidData }
      guard try packageIds(in: dir).count < Self.maxRecords else { throw ArchiveStoreError.archiveLimit }
      return
    }
    guard revision == current else { throw ArchiveStoreError.invalidData }
    if deleting { return }
    guard entry["unreadable"] == nil, let text = entry["recordJson"] as? String,
      let record = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
      record["id"] as? String == id, let manifest = record["manifest"] as? [String: Any],
      manifest["packageId"] as? String == id, manifest["schemaVersion"] as? Int == 2
    else { throw ArchiveStoreError.invalidData }
  }

  public func putPackage(instanceKey: String, packageId: String, recordJson: String, revision: String? = nil) throws -> [String: Any] {
    try synced {
      try requireRevision(instanceKey, packageId, revision, creating: true)
      let data = Data(recordJson.utf8)
      guard !data.isEmpty && data.count <= Self.maxRecordJsonBytes else {
        throw ArchiveStoreError.invalidData
      }
      let url = try recordFileURL(instanceKey, packageId: packageId, createDir: true)
      try data.write(to: url, options: .atomic)
      return ["ok": true]
    }
  }

  public func deletePackage(instanceKey: String, packageId: String, revision: String? = nil) throws -> [String: Any] {
    try synced {
      try requireRevision(instanceKey, packageId, revision, deleting: true)
      try Self.validatePackageId(packageId)
      let dir = try packagesDir(instanceKey, create: false)
      guard fm.fileExists(atPath: dir.path) else { return ["ok": true] }
      let files = ["\(packageId).pmtiles.part", "\(packageId).pmtiles", "\(packageId).json"]
        .map { dir.appendingPathComponent($0) }
      let selected = try files.filter { try regularFileSize($0) != nil }
      for url in selected { try fm.removeItem(at: url) }
      return ["ok": true]
    }
  }

  // MARK: - Archive file operations

  public func statArchive(instanceKey: String, packageId: String, stage: String) throws -> [String: Any] {
    try synced {
      let url = try archiveFileURL(instanceKey, packageId: packageId, stage: stage, createDir: false)
      guard let size = try regularFileSize(url) else {
        return ["exists": false, "byteLength": Int64(0)]
      }
      return ["exists": true, "byteLength": size]
    }
  }

  public func readArchive(
    instanceKey: String,
    packageId: String,
    stage: String,
    offset: Int64,
    length: Int, revision: String? = nil) throws -> [String: Any] {
    try synced {
      try requireRevision(instanceKey, packageId, revision)
      guard offset >= 0 && offset <= Self.maxArchiveBytes,
        length >= 1 && length <= Self.chunkBytes
      else {
        throw ArchiveStoreError.invalidData
      }
      let checked = try Self.validateStage(stage)
      let url = try archiveFileURL(instanceKey, packageId: packageId, stage: checked, createDir: false)
      guard let fileSize = try regularFileSize(url) else {
        if checked == "ready" { throw ArchiveStoreError.notFound }
        return ["offset": offset, "data": "", "byteLength": 0, "eof": true]
      }
      if offset >= fileSize {
        return ["offset": offset, "data": "", "byteLength": 0, "eof": true]
      }
      let count = Int(min(Int64(length), fileSize - offset))
      let handle = try FileHandle(forReadingFrom: url)
      defer { try? handle.close() }
      try handle.seek(toOffset: UInt64(offset))
      let data = try handle.read(upToCount: count) ?? Data()
      guard data.count == count else { throw ArchiveStoreError.ioError }
      return [
        "offset": offset,
        "data": data.base64EncodedString(),
        "byteLength": count,
        "eof": offset + Int64(count) >= fileSize,
      ]
    }
  }

  public func appendArchive(
    instanceKey: String,
    packageId: String,
    base64Data: String,
    expectedByteLength: Int, revision: String? = nil) throws -> [String: Any] {
    try synced {
      try requireRevision(instanceKey, packageId, revision)
      let bytes = try decodeBase64(base64Data, expectedByteLength: expectedByteLength, allowEmpty: false)
      let url = try archiveFileURL(instanceKey, packageId: packageId, stage: "partial", createDir: true)
      if !fm.fileExists(atPath: url.path) {
        guard fm.createFile(atPath: url.path, contents: nil) else { throw ArchiveStoreError.ioError }
      }
      guard let currentSize = try regularFileSize(url) else { throw ArchiveStoreError.ioError }
      let nextSize = currentSize + Int64(bytes.count)
      guard nextSize <= Self.maxArchiveBytes else { throw ArchiveStoreError.quotaExceeded }
      let handle = try FileHandle(forWritingTo: url)
      defer { try? handle.close() }
      try handle.seekToEnd()
      try handle.write(contentsOf: bytes)
      return ["byteLength": nextSize]
    }
  }

  public func truncateArchive(instanceKey: String, packageId: String, size: Int64, revision: String? = nil) throws -> [String: Any] {
    try synced {
      try requireRevision(instanceKey, packageId, revision)
      guard size >= 0 && size <= Self.maxArchiveBytes else { throw ArchiveStoreError.invalidData }
      let url = try archiveFileURL(instanceKey, packageId: packageId, stage: "partial", createDir: true)
      if !fm.fileExists(atPath: url.path) {
        guard fm.createFile(atPath: url.path, contents: nil) else { throw ArchiveStoreError.ioError }
      }
      guard let currentSize = try regularFileSize(url) else { throw ArchiveStoreError.ioError }
      let target = min(size, currentSize)
      let handle = try FileHandle(forWritingTo: url)
      defer { try? handle.close() }
      try handle.truncate(atOffset: UInt64(target))
      try handle.synchronize()
      return ["byteLength": target]
    }
  }

  public func finalizeArchive(
    instanceKey: String,
    packageId: String,
    expectedSha256: String,
    expectedByteLength: Int64, revision: String? = nil) throws -> [String: Any] {
    try synced {
      try requireRevision(instanceKey, packageId, revision)
      try Self.validateSha256(expectedSha256)
      guard expectedByteLength >= 1 && expectedByteLength <= Self.maxArchiveBytes else {
        throw ArchiveStoreError.invalidData
      }
      let partURL = try archiveFileURL(instanceKey, packageId: packageId, stage: "partial", createDir: false)
      let readyURL = try archiveFileURL(instanceKey, packageId: packageId, stage: "ready", createDir: false)
      let computed = try computeSha256(partURL)
      if computed.byteLength != expectedByteLength {
        try? fm.removeItem(at: partURL)
        throw ArchiveStoreError.sizeMismatch
      }
      if computed.sha256 != expectedSha256 {
        try? fm.removeItem(at: partURL)
        throw ArchiveStoreError.checksumMismatch
      }
      let handle = try FileHandle(forUpdating: partURL)
      defer { try? handle.close() }
      try handle.synchronize()
      guard Darwin.rename(partURL.path, readyURL.path) == 0 else {
        throw ArchiveStoreError.ioError
      }
      return ["byteLength": computed.byteLength, "sha256": computed.sha256]
    }
  }

  public func verifyArchive(
    instanceKey: String,
    packageId: String,
    expectedSha256: String,
    expectedByteLength: Int64, revision: String? = nil) throws -> [String: Any] {
    try synced {
      try requireRevision(instanceKey, packageId, revision)
      try Self.validateSha256(expectedSha256)
      guard expectedByteLength >= 1 && expectedByteLength <= Self.maxArchiveBytes else {
        throw ArchiveStoreError.invalidData
      }
      let readyURL = try archiveFileURL(instanceKey, packageId: packageId, stage: "ready", createDir: false)
      guard let currentSize = try regularFileSize(readyURL) else {
        return ["ok": false, "byteLength": Int64(0), "reason": "missing"]
      }
      if currentSize != expectedByteLength {
        try? fm.removeItem(at: readyURL)
        return ["ok": false, "byteLength": currentSize, "reason": "size-mismatch"]
      }
      let computed = try computeSha256(readyURL)
      if computed.byteLength != expectedByteLength {
        try? fm.removeItem(at: readyURL)
        return ["ok": false, "byteLength": computed.byteLength, "reason": "size-mismatch"]
      }
      if computed.sha256 != expectedSha256 {
        try? fm.removeItem(at: readyURL)
        return ["ok": false, "byteLength": computed.byteLength, "reason": "checksum-mismatch"]
      }
      return ["ok": true, "byteLength": computed.byteLength]
    }
  }

  public func estimateStorage(instanceKey: String) throws -> [String: Any] {
    try synced {
      let dir = try instanceDir(instanceKey, create: false)
      var usage: Int64 = 0
      if fm.fileExists(atPath: dir.path),
        let enumerator = fm.enumerator(
          at: dir,
          includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey],
          options: []
        )
      {
        for case let fileURL as URL in enumerator {
          let values = try? fileURL.resourceValues(
            forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]
          )
          if values?.isSymbolicLink == true { continue }
          if values?.isRegularFile == true, let fileSize = values?.fileSize {
            usage += Int64(fileSize)
          }
        }
      }
      var response: [String: Any] = ["usage": usage]
      if let values = try? root.resourceValues(
        forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey]
      ) {
        if let important = values.volumeAvailableCapacityForImportantUsage, important >= 0 {
          response["available"] = important
        } else if let standard = values.volumeAvailableCapacity, standard >= 0 {
          response["available"] = Int64(standard)
        }
      }
      return response
    }
  }

  // MARK: - Glyph assets

  public func readGlyph(
    instanceKey: String,
    version: String,
    assetKey: String,
    offset: Int64
  ) throws -> [String: Any] {
    try synced {
      try Self.validateSha256(assetKey)
      guard offset >= 0 && offset <= Self.maxGlyphAssetBytes else {
        throw ArchiveStoreError.invalidData
      }
      let dir = try glyphsVersionDir(instanceKey, version: version, create: false)
      let url = dir.appendingPathComponent(assetKey, isDirectory: false)
      guard let totalBytes = try regularFileSize(url), totalBytes <= Self.maxGlyphAssetBytes else {
        return [
          "exists": false,
          "offset": offset,
          "data": "",
          "byteLength": 0,
          "totalBytes": Int64(0),
          "eof": true,
        ]
      }
      if offset >= totalBytes {
        return [
          "exists": true,
          "offset": offset,
          "data": "",
          "byteLength": 0,
          "totalBytes": totalBytes,
          "eof": true,
        ]
      }
      let count = Int(min(Int64(Self.chunkBytes), totalBytes - offset))
      let handle = try FileHandle(forReadingFrom: url)
      defer { try? handle.close() }
      try handle.seek(toOffset: UInt64(offset))
      let data = try handle.read(upToCount: count) ?? Data()
      guard data.count == count else { throw ArchiveStoreError.ioError }
      return [
        "exists": true,
        "offset": offset,
        "data": data.base64EncodedString(),
        "byteLength": count,
        "totalBytes": totalBytes,
        "eof": offset + Int64(count) >= totalBytes,
      ]
    }
  }

  public func writeGlyph(
    instanceKey: String,
    version: String,
    assetKey: String,
    offset: Int64,
    base64Data: String,
    expectedByteLength: Int,
    eof: Bool
  ) throws -> [String: Any] {
    try synced {
      try Self.validateSha256(assetKey)
      guard offset >= 0, offset + Int64(expectedByteLength) <= Self.maxGlyphAssetBytes else {
        throw ArchiveStoreError.invalidData
      }
      let bytes = try decodeBase64(base64Data, expectedByteLength: expectedByteLength, allowEmpty: offset == 0 && eof)
      let dir = try glyphsVersionDir(instanceKey, version: version, create: true)
      let partURL = dir.appendingPathComponent("\(assetKey).part", isDirectory: false)
      let finalURL = dir.appendingPathComponent(assetKey, isDirectory: false)
      try ensureNotSymlink(partURL)
      try ensureNotSymlink(finalURL)
      if offset == 0 {
        try bytes.write(to: partURL, options: .atomic)
      } else {
        guard let currentSize = try regularFileSize(partURL), currentSize == offset else {
          throw ArchiveStoreError.invalidData
        }
        let handle = try FileHandle(forWritingTo: partURL)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: bytes)
      }
      if eof {
        guard Darwin.rename(partURL.path, finalURL.path) == 0 else {
          throw ArchiveStoreError.ioError
        }
      }
      return ["ok": true]
    }
  }

  public func deleteGlyph(instanceKey: String, version: String, assetKey: String?) throws -> [String: Any] {
    try synced {
      let dir = try glyphsVersionDir(instanceKey, version: version, create: false)
      guard fm.fileExists(atPath: dir.path) else { return ["ok": true] }
      if let assetKey {
        try Self.validateSha256(assetKey)
        for name in [assetKey, "\(assetKey).part"] {
          let url = dir.appendingPathComponent(name, isDirectory: false)
          try ensureNotSymlink(url)
          if fm.fileExists(atPath: url.path) {
            try fm.removeItem(at: url)
          }
        }
      } else {
        try fm.removeItem(at: dir)
      }
      return ["ok": true]
    }
  }

  // MARK: - Instance cleanup

  public func deleteInstance(instanceKey: String) throws -> [String: Any] {
    try synced {
      let dir = try instanceDir(instanceKey, create: false)
      if fm.fileExists(atPath: dir.path) {
        try fm.removeItem(at: dir)
      }
      return ["ok": true]
    }
  }
}
