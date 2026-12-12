import Foundation

enum IntakeFailure: String, Error { case unsupported, tooLarge = "too-large", tooMany = "too-many", inboxFull = "inbox-full", unreadable, expired, unavailable, invalidData = "invalid-data" }
enum IntakePolicy {
  static let fileBytes = 5 * 1024 * 1024, textBytes = 8192, textLength = 4096, chunkBytes = 24576
  static let inboxBytes = 20 * 1024 * 1024, contentItems = 8, errorItems = 2
  static let ttlMs: Int64 = 86400000, copyTimeoutMs: Int64 = 10000
  static func name(_ raw: String) -> String {
    let leaf = raw.replacingOccurrences(of: "\\", with: "/").components(separatedBy: "/").last ?? ""
    let clean = String(leaf.unicodeScalars.filter {
      $0.value >= 32 && $0.value != 0xFEFF && !(0x7F...0x9F).contains($0.value) &&
        !(0x2028...0x202E).contains($0.value) && !(0x2066...0x2069).contains($0.value)
    })
    // Never truncate into an apparent geographic extension (e.g. .gpx.exe).
    let display = clean.trimmingCharacters(in: .whitespacesAndNewlines)
    return display.utf16.count <= 128 ? display : ""
  }
  static func format(_ name: String) throws -> String {
    let ext = (name as NSString).pathExtension.lowercased()
    guard ["gpx", "geojson", "kml"].contains(ext) else { throw IntakeFailure.unsupported }; return ext
  }
  // Only the canonical lowercase UUIDv4 strings created by the inbox address files.
  static func validID(_ id: String) -> Bool {
    id.utf8.count == 36 && id.range(
      of: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
      options: .regularExpression
    ) != nil
  }
  static func canonical(_ url: URL) -> URL { url.standardizedFileURL.resolvingSymlinksInPath().standardizedFileURL }
}
