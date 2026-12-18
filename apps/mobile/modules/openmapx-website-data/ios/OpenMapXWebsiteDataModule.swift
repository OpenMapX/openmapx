import ExpoModulesCore
import Foundation
import WebKit

public final class OpenMapXWebsiteDataModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OpenMapXWebsiteData")
    AsyncFunction("removeAsync") { (origin: String, promise: Promise) in
      guard let host = URL(string: origin)?.host?.lowercased(), !host.isEmpty else {
        return promise.reject("ERR_ORIGIN", "Invalid server address")
      }
      Self.remove(host: host, promise: promise)
    }.runOnQueue(.main)

    #if DEBUG
    AsyncFunction("clearAllAsync") { (promise: Promise) in
      Self.remove(host: nil, promise: promise)
    }.runOnQueue(.main)
    #endif
  }

  private static func remove(host: String?, promise: Promise) {
    // WebKit can group records by registrable domain. Match whole labels only.
    func matches(_ name: String) -> Bool {
      guard let host else { return true }
      let domain = name.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
      return host == domain || host.hasSuffix("." + domain)
    }

    // sharedCookiesEnabled can copy these cookies back into a new WebView.
    let cookies = HTTPCookieStorage.shared
    for cookie in cookies.cookies ?? [] where matches(cookie.domain) {
      cookies.deleteCookie(cookie)
    }
    let store = WKWebsiteDataStore.default()
    let types = WKWebsiteDataStore.allWebsiteDataTypes()
    store.fetchDataRecords(ofTypes: types) { records in
      let targets = records.filter { matches($0.displayName) }
      store.removeData(ofTypes: types, for: targets) {
        // WebKit's completion handler has no error argument.
        store.fetchDataRecords(ofTypes: types) { remaining in
          if remaining.contains(where: { matches($0.displayName) }) {
            promise.reject("ERR_WEBSITE_DATA", "Website data remains")
          } else {
            promise.resolve(nil)
          }
        }
      }
    }
  }
}
