import { useTranslations } from "next-intl";

/**
 * The address a person can be reached at, or null. OpenStreetMap and Mapillary
 * hand out no address, so accounts from their sign-in store one that ends in
 * the reserved `.invalid`.
 */
export function reachableEmail(email: string): string | null {
  return email.endsWith(".invalid") ? null : email;
}

/**
 * Writes an account's address for people, who should not see such a placeholder.
 * Administrators pass the user ID, which then tells accounts with the same name apart.
 */
export function useEmailText(): (email: string, userId?: string) => string {
  const t = useTranslations("account");
  return (email, userId) =>
    reachableEmail(email) ??
    (userId ? t("noEmailAddressUserId", { id: userId }) : t("noEmailAddress"));
}
