import { downloadFile } from "@/lib/downloadFile";

export function downloadMigrationJson(value: unknown, filename: string) {
  const json = JSON.stringify(value, null, 2);
  if (new TextEncoder().encode(json).length > 1048576) throw Error("Transfer exceeds1MiB");
  void downloadFile(new Blob([json], { type: "application/json" }), filename);
}
