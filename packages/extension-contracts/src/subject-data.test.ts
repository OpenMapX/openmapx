import { describe, expect, it } from "vitest";
import { integrationSubjectDataSchema } from "./integration";
import { serviceSubjectDataSchema } from "./service";

const valid = {
  storesPersonalData: true,
  strategy: "collector",
  registrationIds: ["profile"],
  operatorInstructions: null,
};

describe.each([
  ["service", serviceSubjectDataSchema],
  ["integration", integrationSubjectDataSchema],
] as const)("%s subject data", (owner, schema) => {
  it("preserves field-specific diagnostics", () => {
    for (const [patch, path] of [
      [{ strategy: "not_personal" }, "strategy"],
      [{ registrationIds: [] }, "registrationIds"],
      [{ strategy: "operator_task" }, "operatorInstructions"],
      [{ storesPersonalData: false }, "registrationIds"],
    ] as const) {
      const result = schema.safeParse({ ...valid, ...patch });
      expect(result.error?.issues.map((issue) => issue.path)).toEqual([[path]]);
      if ("storesPersonalData" in patch) expect(result.error?.issues[0]?.message).toContain(owner);
    }
    expect(schema.parse(valid)).toEqual(valid);
  });
});

it("reserves inline registrations for personal integrations", () => {
  const value = { ...valid, registrations: [{ id: "profile" }] };
  expect(integrationSubjectDataSchema.safeParse(value).success).toBe(true);
  expect(serviceSubjectDataSchema.safeParse(value).success).toBe(false);
  expect(
    integrationSubjectDataSchema
      .safeParse({
        ...value,
        registrationIds: [],
        storesPersonalData: false,
        strategy: "not_personal",
      })
      .error?.issues.map((i) => i.path),
  ).toEqual([["registrations"]]);
});
