import { createTranslator, useLocale, useMessages } from "next-intl";
import { useMemo } from "react";

/** Stored codes and parameters can outlive their catalogue entry or its placeholders. */
export function useStoredTranslation() {
  const locale = useLocale();
  const messages = useMessages();
  return useMemo(
    () =>
      createTranslator({
        locale,
        messages,
        onError: () => undefined,
        getMessageFallback: () => "",
      }),
    [locale, messages],
  );
}
