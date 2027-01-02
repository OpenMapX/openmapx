import { isDeepStrictEqual } from "node:util";

/** Every operation this host calls. A document that adds or drops one needs a review. */
const OPERATIONS = [
  "applyChange",
  "beginLogin",
  "checkRelease",
  "completeLogin",
  "denyFeeds",
  "exportConfiguration",
  "getAttempt",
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

/** The names of the answers the document describes inline, because requests take the same shape closed. */
const NAMES = {
  Configuration: "exportConfiguration",
  Rollback: "getRollback",
};

/** The names for what stands in a path, by the operation and parameter that describe it. */
const PATH_PARTS = {
  FeedId: ["getFeed", "id"],
  AccountId: ["setCredentials", "account"],
  PreviewDigest: ["getDecision", "preview"],
  AttemptKey: ["getAttempt", "key"],
};

/**
 * The lists in answers that say what became of a decision. Nobody may guess at
 * these: an answer with another value is not read, and the page says that the
 * outcome is unknown. A list in a request is always closed.
 */
const CLOSED = ["Attempt.state", "Decision.outcome"];

const JSON_TYPE = "application/json";
const REFERENCE = "#/components/schemas/";

const isObject = (value) => value !== null && typeof value === "object";

/** The shapes a request can have: a document says by `anyOf` where there is more than one. */
const formsOf = (schema) => schema.anyOf ?? [schema];

/** Whether a request's every object refuses what it does not know, as the publisher declares it. */
function assertClosed(schema, where) {
  if (!isObject(schema)) return;
  if (schema.$ref) throw new Error(`The administration request ${where} shares ${schema.$ref}`);
  if (schema.properties && schema.additionalProperties !== false)
    throw new Error(`The administration request ${where} accepts unknown fields`);
  if (schema.propertyNames?.enum)
    throw new Error(`The administration request ${where} lists the names it takes`);
  for (const [key, value] of Object.entries(schema)) assertClosed(value, `${where}.${key}`);
}

/**
 * Opens every list of values in an answer, and notes the ones that stay closed.
 * The publisher may add a value at any time, and an answer with a closed list
 * would be refused as a whole. The page words the values it knows and has a
 * general text for any other.
 */
function openLists(schema, where, closed) {
  if (!isObject(schema)) return;
  if (schema.enum && CLOSED.includes(where)) closed.add(where);
  else delete schema.enum;
  const { properties = {}, ...rest } = schema;
  for (const [name, value] of Object.entries(properties))
    openLists(value, `${where}.${name}`, closed);
  for (const value of Object.values(rest)) openLists(value, where, closed);
}

/** An answer may gain fields anywhere, whatever a request with the same shape refuses. */
function openAnswer(schema) {
  if (!isObject(schema)) return;
  if (schema.properties && schema.additionalProperties === false)
    delete schema.additionalProperties;
  for (const value of Object.values(schema)) openAnswer(value);
}

/** What the host's own route takes: the same without who acts, whom the session names. */
function withoutActor(schema) {
  const forms = formsOf(schema).map(({ properties, required, ...form }) => {
    const { actor: _, ...rest } = properties;
    return { ...form, properties: rest, required: required.filter((name) => name !== "actor") };
  });
  return schema.anyOf ? { ...schema, anyOf: forms } : forms[0];
}

/**
 * The publisher's document with a name for each answer and request, so that
 * one shape is generated once. Each request with an actor gets a second shape
 * without it, for the host's own route. Nothing else changes here but what an
 * answer may gain: fields, and values of the lists that are opened.
 */
export function buildContract(document) {
  const source = structuredClone(document);
  const { schemas } = source.components;
  const operations = new Map(
    Object.values(source.paths).flatMap((item) =>
      Object.values(item).map((operation) => [operation.operationId, operation]),
    ),
  );
  const found = [...operations.keys()].sort();
  if (!isDeepStrictEqual(found, OPERATIONS))
    throw new Error(`The administration document has other operations: ${found.join(", ")}`);

  const answers = [...operations.values()].map(
    ({ responses }) => responses[200].content[JSON_TYPE],
  );
  const closed = new Set();
  for (const [name, schema] of [
    ...Object.entries(schemas),
    ...answers.map((answer) => ["", answer.schema]),
  ]) {
    openLists(schema, name, closed);
    openAnswer(schema);
  }
  for (const list of CLOSED)
    if (!closed.has(list)) throw new Error(`The administration document lists no ${list}`);
  for (const [name, id] of Object.entries(NAMES)) {
    const { schema } = operations.get(id).responses[200].content[JSON_TYPE];
    schemas[name] = schema;
    for (const answer of answers)
      if (isDeepStrictEqual(answer.schema, schema)) answer.schema = { $ref: REFERENCE + name };
  }
  for (const [name, [id, part]] of Object.entries(PATH_PARTS))
    schemas[name] = operations.get(id).parameters.find((given) => given.name === part).schema;
  for (const [id, operation] of operations) {
    // The transport names the instance on every request.
    operation.parameters = operation.parameters?.filter(
      ({ $ref }) => $ref !== "#/components/parameters/instance",
    );
    const body = operation.requestBody?.content?.[JSON_TYPE];
    if (!body) continue;
    const name = `${id[0].toUpperCase()}${id.slice(1)}`;
    assertClosed(body.schema, `${name}Request`);
    schemas[`${name}Request`] = body.schema;
    if (formsOf(body.schema).every(({ properties }) => properties.actor))
      schemas[`${name}Body`] = withoutActor(structuredClone(body.schema));
    body.schema = { $ref: `${REFERENCE}${name}Request` };
  }
  return source;
}

/**
 * Takes the patterns that the names in an open object have to match out of a
 * shape, in the order the generator writes those objects. It knows no such rule
 * and would leave it out without a word, so the client checks it by what is found here.
 */
export function takeKeyPatterns(schema, found = []) {
  if (!isObject(schema) || schema.$ref) return found;
  if (schema.propertyNames) {
    // A list of names stands in answers alone, where a name may be added to it.
    const { type, pattern, enum: _, description: __, ...rest } = schema.propertyNames;
    if (type !== "string" || Object.keys(rest).length > 0)
      throw new Error(
        "The administration document restricts names in a way the client cannot check",
      );
    found.push(pattern ?? null);
    delete schema.propertyNames;
  }
  for (const value of Object.values(schema)) takeKeyPatterns(value, found);
  return found;
}
