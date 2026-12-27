/** What to do about a failed download, by the code that was recorded for it. */
export function offlineFailureText(code: string, t: (key: string) => string): string {
  switch (code) {
    case "QUOTA":
    case "OFFLINE_ASSETS_QUOTA":
      return t("offlineFailedDeviceFull");
    case "ARCHIVE_LIMIT":
      return t("offlineFailedAreaLimit");
    case "CAPACITY":
    case "PRINCIPAL_QUOTA":
      return t("offlineFailedServerFull");
    case "PREPARE_RATE_LIMITED":
    case "HTTP_429":
      return t("offlineFailedTooOften");
    case "INVALID_REQUEST":
      return t("offlineFailedArea");
    case "HTTP_401":
      return t("offlineFailedSignedOut");
    case "EXPIRED":
    case "HTTP_404":
      return t("offlineFailedExpired");
    case "ARCHIVE_MISSING":
    case "ARCHIVE_CORRUPT":
      return t("offlineFailedStored");
    case "OFFLINE_ASSETS_UNAVAILABLE":
      return t("offlineFailedMapFiles");
    case "STORAGE_UNAVAILABLE":
      return t("offlineFailedStorage");
    case "GENERATION_FAILED":
    case "SOURCE_UNAVAILABLE":
    case "PREPARE_QUOTA_UNAVAILABLE":
    case "INVALID_RESPONSE":
      return t("offlineFailedServer");
    default:
      return t(/^HTTP_5\d\d$/.test(code) ? "offlineFailedServer" : "offlineFailed");
  }
}
