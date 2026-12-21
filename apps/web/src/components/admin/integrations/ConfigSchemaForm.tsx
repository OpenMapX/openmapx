"use client";

import type {
  AdminIntegrationResolvedConfig,
  ConfigurationOwnership,
} from "@openmapx/core/api-contracts";
import { ORCHESTRATOR_BY_DOMAIN } from "@openmapx/integration-framework";
import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useIntegrationAdmin } from "@/lib/admin/integrationAdmin";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { SchemaConfigForm } from "../shared/SchemaConfigForm";
import { declaresProviderOrder } from "./ProviderOrderEditor";

const toggleOnly = ["enabled"] as const;
const toggleAndOrder = ["enabled", "providerOrder"] as const;

// Bulk and detail reconcile the same draft. Only a registered orchestrator
// with an order setting delegates that field to the dedicated editor.
export function integrationConfigEditors(
  integrationId: string,
  schema: Record<string, unknown> | undefined,
) {
  const orderedDomains = declaresProviderOrder(schema)
    ? Object.entries(ORCHESTRATOR_BY_DOMAIN).flatMap(([domain, owner]) =>
        owner === integrationId ? [domain] : [],
      )
    : [];
  return { orderedDomains, excludeKeys: orderedDomains.length ? toggleAndOrder : toggleOnly };
}

interface ConfigSchemaFormProps {
  integrationId: string;
  /** The manifest configSchema object. */
  schema: Record<string, unknown> | undefined;
  /** Resolved config values with source annotations. */
  resolvedConfig: AdminIntegrationResolvedConfig;
  ownership?: Record<string, ConfigurationOwnership>;
  /** Called after a successful save + reload. */
  onSaved?: () => void;
}

/**
 * Integration config tab — a thin wrapper over the shared {@link SchemaConfigForm}.
 * Integration-specific bits: the save is a `PATCH …/config` that reloads the
 * integration, and the `enabled` flag is owned by a dedicated toggle elsewhere
 * so it's excluded here. Secrets are never shown — they live on the Credentials
 * tab.
 */
export function ConfigSchemaForm({
  integrationId,
  schema,
  resolvedConfig,
  ownership,
  onSaved,
}: ConfigSchemaFormProps) {
  const t = useTranslations("adminIntegrations");
  const admin = useIntegrationAdmin();
  const owner = useAdminMutationOwner(admin.client, integrationId);
  const { excludeKeys } = integrationConfigEditors(integrationId, schema);

  const saveMutation = useMutation({
    retry: false,
    mutationKey: ["integration-config", admin.apiUrl, integrationId],
    mutationFn: async (updates: Record<string, unknown>) => {
      await admin.patchConfig(integrationId, updates);
      void admin.refresh();
      if (owner.active) onSaved?.();
    },
  });

  return (
    <SchemaConfigForm
      resumeHref={
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(integrationId)
          ? `/admin/integrations/${integrationId}?tab=configuration`
          : undefined
      }
      draftId={JSON.stringify([admin.apiUrl, "integration", integrationId])}
      key={JSON.stringify([admin.apiUrl, integrationId])}
      schema={schema}
      resolvedConfig={resolvedConfig}
      ownership={ownership}
      excludeKeys={excludeKeys}
      onSave={async (diff) => {
        await saveMutation.mutateAsync(diff);
      }}
      emptyMessage={t("noEditableConfigurationFieldsOnly")}
    />
  );
}
