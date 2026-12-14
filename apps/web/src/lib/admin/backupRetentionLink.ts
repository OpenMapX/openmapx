export const BACKUP_RETENTION_HREF = "/admin/system/backups#backup-retention";

/** Leave the header in place and scroll the Admin content area to the policy. */
export function focusBackupRetention() {
  const age = document.getElementById("backup-retention");
  if (!age || age.getAttribute("aria-busy") === "true") return;
  age.scrollIntoView?.({ block: "nearest" });
  age.focus({ preventScroll: true });
}
