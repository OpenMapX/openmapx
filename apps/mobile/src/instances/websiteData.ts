import { requireNativeModule } from "expo";

interface WebsiteData {
  removeAsync(origin: string): Promise<void>;
  clearAllAsync(): Promise<void>;
}

export async function clearWebsiteData(origin: string | null): Promise<void> {
  const data = requireNativeModule<WebsiteData>("OpenMapXWebsiteData");
  if (origin !== null) return data.removeAsync(origin);
  if (!__DEV__) throw new Error("Debug builds only");
  return data.clearAllAsync();
}
