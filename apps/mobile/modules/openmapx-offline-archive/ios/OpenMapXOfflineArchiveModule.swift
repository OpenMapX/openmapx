import ExpoModulesCore
import Foundation

public final class OpenMapXOfflineArchiveModule: Module {
  private static func openStore() throws -> ArchiveStore {
    guard let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
    else {
      throw ArchiveStoreError.unavailable
    }
    return try ArchiveStore(root: documents.appendingPathComponent("offline", isDirectory: true))
  }

  private static func exactInt64(_ value: Double) throws -> Int64 {
    guard value.isFinite, value >= 0, value.rounded() == value,
      value <= Double(ArchiveStore.maxArchiveBytes)
    else {
      throw ArchiveStoreError.invalidData
    }
    return Int64(value)
  }

  private func run(_ work: (ArchiveStore) throws -> [String: Any]) -> [String: Any] {
    do {
      return try work(Self.openStore())
    } catch let error as ArchiveStoreError {
      return ["errorCode": error.rawValue]
    } catch {
      return ["errorCode": ArchiveStoreError.unavailable.rawValue]
    }
  }

  public func definition() -> ModuleDefinition {
    Name("OpenMapXOfflineArchive")

    AsyncFunction("isAvailableAsync") {
      (try? Self.openStore()) != nil
    }

    AsyncFunction("listPackagesAsync") { (instanceKey: String) in
      self.run { ["records": try $0.listPackages(instanceKey: instanceKey)] }
    }

    AsyncFunction("getPackageAsync") { (instanceKey: String, packageId: String) in
      self.run { try $0.getPackage(instanceKey: instanceKey, packageId: packageId) }
    }

    AsyncFunction("putPackageAsync") { (instanceKey: String, packageId: String, recordJson: String, revision: String?) in
      self.run { try $0.putPackage(instanceKey: instanceKey, packageId: packageId, recordJson: recordJson, revision: revision) }
    }

    AsyncFunction("deletePackageAsync") { (instanceKey: String, packageId: String, revision: String?) in
      self.run { try $0.deletePackage(instanceKey: instanceKey, packageId: packageId, revision: revision) }
    }

    AsyncFunction("statArchiveAsync") { (instanceKey: String, packageId: String, stage: String) in
      self.run { try $0.statArchive(instanceKey: instanceKey, packageId: packageId, stage: stage) }
    }

    AsyncFunction("readArchiveAsync") {
      (instanceKey: String, packageId: String, stage: String, offset: Double, length: Int, revision: String?) in
      self.run {
        try $0.readArchive(
          instanceKey: instanceKey,
          packageId: packageId,
          stage: stage,
          offset: Self.exactInt64(offset),
          length: length, revision: revision
        )
      }
    }

    AsyncFunction("appendArchiveAsync") {
      (instanceKey: String, packageId: String, base64Data: String, expectedByteLength: Int, revision: String?) in
      self.run {
        try $0.appendArchive(
          instanceKey: instanceKey,
          packageId: packageId,
          base64Data: base64Data,
          expectedByteLength: expectedByteLength, revision: revision
        )
      }
    }

    AsyncFunction("truncateArchiveAsync") {
      (instanceKey: String, packageId: String, size: Double, revision: String?) in
      self.run {
        try $0.truncateArchive(
          instanceKey: instanceKey,
          packageId: packageId,
          size: Self.exactInt64(size), revision: revision
        )
      }
    }

    AsyncFunction("finalizeArchiveAsync") {
      (instanceKey: String, packageId: String, expectedSha256: String, expectedByteLength: Double, revision: String?) in
      self.run {
        try $0.finalizeArchive(
          instanceKey: instanceKey,
          packageId: packageId,
          expectedSha256: expectedSha256,
          expectedByteLength: Self.exactInt64(expectedByteLength), revision: revision
        )
      }
    }

    AsyncFunction("verifyArchiveAsync") {
      (instanceKey: String, packageId: String, expectedSha256: String, expectedByteLength: Double, revision: String?) in
      self.run {
        try $0.verifyArchive(
          instanceKey: instanceKey,
          packageId: packageId,
          expectedSha256: expectedSha256,
          expectedByteLength: Self.exactInt64(expectedByteLength), revision: revision
        )
      }
    }

    AsyncFunction("estimateStorageAsync") { (instanceKey: String) in
      self.run { try $0.estimateStorage(instanceKey: instanceKey) }
    }

    AsyncFunction("readGlyphAsync") {
      (instanceKey: String, version: String, assetKey: String, offset: Double) in
      self.run {
        try $0.readGlyph(
          instanceKey: instanceKey,
          version: version,
          assetKey: assetKey,
          offset: Self.exactInt64(offset)
        )
      }
    }

    AsyncFunction("writeGlyphAsync") {
      (
        instanceKey: String,
        version: String,
        assetKey: String,
        offset: Double,
        base64Data: String,
        expectedByteLength: Int,
        eof: Bool
      ) in
      self.run {
        try $0.writeGlyph(
          instanceKey: instanceKey,
          version: version,
          assetKey: assetKey,
          offset: Self.exactInt64(offset),
          base64Data: base64Data,
          expectedByteLength: expectedByteLength,
          eof: eof
        )
      }
    }

    AsyncFunction("deleteGlyphAsync") { (instanceKey: String, version: String, assetKey: String?) in
      self.run { try $0.deleteGlyph(instanceKey: instanceKey, version: version, assetKey: assetKey) }
    }

    AsyncFunction("deleteInstanceAsync") { (instanceKey: String) in
      self.run { try $0.deleteInstance(instanceKey: instanceKey) }
    }
  }
}
