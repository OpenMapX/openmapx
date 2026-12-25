import { useTranslations } from "next-intl";
import { useCallback } from "react";
import type { AdminOperationContract, AdminOperationPreview } from "./adminOperationsApi";

/**
 * The data operations' texts in the app's language. What the messages do not
 * word, such as a field a newer server added, keeps the server's text.
 */
export function useOperationText() {
  const t = useTranslations("adminServices.operations");
  const operation = useCallback(
    (op: AdminOperationContract): AdminOperationContract => {
      const text = <T extends string | undefined>(key: string, own: T) =>
        t.has(`${op.id}.${key}`) ? t(`${op.id}.${key}`) : own;
      return {
        ...op,
        title: text("title", op.title),
        description: text("description", op.description),
        ...(op.confirmation && {
          confirmation: {
            title: text("confirmTitle", op.confirmation.title),
            message: text("confirmMessage", op.confirmation.message),
          },
        }),
        fields: op.fields.map((field) => ({
          ...field,
          label: text(`${field.name}Label`, field.label),
          placeholder: text(`${field.name}Placeholder`, field.placeholder),
          helpText: text(`${field.name}Help`, field.helpText),
        })),
      };
    },
    [t],
  );
  /** What the job will do with the checked input. */
  const steps = useCallback(
    (id: string, { input, preview }: AdminOperationPreview): readonly string[] =>
      t.has(`${id}.preview`)
        ? [
            t(`${id}.preview`, {
              region: String(input.region ?? "default"),
              target: String(input.target),
            }),
          ]
        : preview,
    [t],
  );
  return { operation, steps };
}
