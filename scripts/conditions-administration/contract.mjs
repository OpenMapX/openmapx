import { isDeepStrictEqual } from "node:util";

/** Every operation this host calls. A document that adds or drops one needs a review. */
const OPERATIONS = [
  "applyChange",
  "beginLogin",
  "checkRelease",
  "completeLogin",
  "denyFeeds",
  "exportConfiguration",
  "getCosts",
  "getDecision",
  "getFeed",
  "getPreset",
  "getRollback",
  "getStatus",
  "importLogin",
  "importRelease",
  "listAccounts",
  "listDecisions",
  "listFeeds",
  "pauseFeeds",
  "previewChange",
  "repairInstance",
  "resumeFeeds",
  "revokeCredentials",
  "setCredentials",
];

/** The names shared answers and parts of them get, by the place they are first found. */
const NAMES = {
  Decision: ["getDecision"],
  Intake: ["checkRelease"],
  InstanceStatus: ["getStatus"],
  FeedDetail: ["getFeed"],
  Configuration: ["exportConfiguration"],
  Costs: ["getCosts"],
  ChangePreview: ["previewChange"],
  Denial: ["denyFeeds"],
  LoginStart: ["beginLogin"],
  Rollback: ["getRollback"],
  FeedView: ["listFeeds", "items"],
  Account: ["listAccounts", "items"],
  CapacityPreview: ["previewChange", "properties", "capacity"],
};

const JSON_TYPE = "application/json";

/** Whether a request's every object refuses what it does not know, as the publisher declares it. */
function assertClosed(schema, where) {
  if (!schema || typeof schema !== "object") return;
  if (schema.properties && schema.additionalProperties !== false)
    throw new Error(`The administration request ${where} accepts unknown fields`);
  for (const [key, value] of Object.entries(schema)) assertClosed(value, `${where}.${key}`);
}

/**
 * Opens the codes an answer explains in words beside them. The publisher may
 * add one at any time, and an answer with a closed list of them would be
 * refused as a whole. Its text says what an unknown code means.
 */
function openCodes(schema) {
  if (!schema || typeof schema !== "object") return;
  const { properties } = schema;
  if (properties?.message?.type === "string" || properties?.what?.type === "string")
    for (const property of Object.values(properties))
      if (property.type === "string") delete property.enum;
  for (const value of Object.values(schema)) openCodes(value);
}

/**
 * The publisher's document with a name for each answer and request, so that
 * one shape is generated once. The document describes them inline, and nothing
 * about them changes here but the codes that are opened.
 */
export function buildContract(document) {
  const source = structuredClone(document);
  const operations = new Map(
    Object.values(source.paths).flatMap((item) =>
      Object.values(item).map((operation) => [operation.operationId, operation]),
    ),
  );
  const found = [...operations.keys()].sort();
  if (!isDeepStrictEqual(found, OPERATIONS))
    throw new Error(`The administration document has other operations: ${found.join(", ")}`);

  const answerOf = (id) => operations.get(id).responses[200].content[JSON_TYPE];
  for (const id of operations.keys()) openCodes(answerOf(id).schema);
  const named = Object.entries(NAMES).map(([name, [id, ...path]]) => {
    const schema = path.reduce((value, key) => value?.[key], answerOf(id).schema);
    if (!schema) throw new Error(`The administration document has no ${name}`);
    return [name, structuredClone(schema)];
  });
  // A named shape is replaced wherever it appears, in another one too.
  const replace = (value, self) => {
    if (!value || typeof value !== "object") return value;
    for (const [name, schema] of named)
      if (name !== self && isDeepStrictEqual(value, schema))
        return { $ref: `#/components/schemas/${name}` };
    return Array.isArray(value)
      ? value.map((entry) => replace(entry))
      : Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, replace(entry)]));
  };
  const schemas = Object.fromEntries(named.map(([name, schema]) => [name, replace(schema, name)]));
  for (const [id, operation] of operations) {
    // The transport names the instance on every request.
    operation.parameters = operation.parameters?.filter(
      ({ $ref }) => $ref !== "#/components/parameters/instance",
    );
    const answer = answerOf(id);
    answer.schema = replace(answer.schema);
    const body = operation.requestBody?.content?.[JSON_TYPE];
    if (!body) continue;
    const name = `${id[0].toUpperCase()}${id.slice(1)}Request`;
    assertClosed(body.schema, name);
    schemas[name] = body.schema;
    body.schema = { $ref: `#/components/schemas/${name}` };
  }
  source.components.schemas = { ...source.components.schemas, ...schemas };
  return source;
}
