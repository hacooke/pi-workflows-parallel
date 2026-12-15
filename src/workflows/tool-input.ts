import { Type, type Static, type TObject, type TProperties, type TSchema } from "typebox";
import { Parse, ParseError } from "typebox/value";
import { parseJson } from "../state/json.js";

const noExtraProperties = { additionalProperties: false } as const;

const offsetSchema = Type.Integer({ minimum: 0, description: "Workflow list offset" });
const workflowSchema = Type.String({
  description: "Discovered workflow name or workflow file path; required for start and validate",
});
const inputSchema = Type.Unknown({
  description:
    "For start: the structured workflow input as a JSON object, not a quoted or JSON-encoded string; required fields come from the workflow's skill or input contract. For validate: optional structured input checked against the workflow's declared input parser. For answer: the exact checkpoint response value, or plain answer text",
});
const runIdSchema = Type.String({
  description:
    "Run id; required for restart and optional for status, pause, resume, cancel, settings, and follow-ups",
});
const requestIdSchema = Type.String({
  minLength: 1,
  description:
    "Exact durable request id from the step contract or checkpoint; required for answer, update, and submit",
});
const updateSchema = Type.Object(
  {
    type: Type.String(),
    key: Type.String(),
    data: Type.Record(Type.String(), Type.Unknown()),
  },
  noExtraProperties,
);
const outputSchema = Type.Unknown({
  description: "Step output matching the expected shape; required when action is submit",
});
export const WorkflowActionSchemas = {
  list: Type.Object(
    { action: Type.Literal("list"), offset: Type.Optional(offsetSchema) },
    noExtraProperties,
  ),
  start: Type.Object(
    {
      action: Type.Literal("start"),
      workflow: workflowSchema,
      input: Type.Optional(inputSchema),
      recovery: Type.Optional(
        Type.Boolean({
          description:
            "Set true only to continue this session's open workflow terminal handoff as recovery of the same workflow chain. An ordinary start omits it and always creates an independent root run.",
        }),
      ),
    },
    noExtraProperties,
  ),
  validate: Type.Object(
    {
      action: Type.Literal("validate"),
      workflow: workflowSchema,
      input: Type.Optional(inputSchema),
    },
    noExtraProperties,
  ),
  restart: Type.Object(
    {
      action: Type.Literal("restart"),
      runId: runIdSchema,
      expectedRevision: Type.Integer({
        minimum: 0,
        description:
          "Use runRevision from the terminal run view, not its presentation revision. Restart only when the user explicitly requests a fresh run or safe recovery is covered by existing user permission.",
      }),
    },
    noExtraProperties,
  ),
  "change-settings": Type.Object(
    {
      action: Type.Literal("change-settings"),
      runId: Type.Optional(runIdSchema),
      scopeId: Type.Optional(
        Type.String({
          description: "Settings scope id when the workflow has more than one settings scope",
        }),
      ),
      expectedChangeNumber: Type.Optional(
        Type.Integer({
          minimum: 0,
          description: "Expected current settings change number; rejects a stale change",
        }),
      ),
      patch: Type.Unknown({
        description: "RFC 6902 JSON Patch array for the selected settings scope",
      }),
    },
    noExtraProperties,
  ),
  "queue-follow-up": Type.Object(
    {
      action: Type.Literal("queue-follow-up"),
      runId: Type.Optional(runIdSchema),
      prompt: Type.String({
        minLength: 1,
        description: "Post-completion prompt to run after this workflow finishes successfully",
      }),
    },
    noExtraProperties,
  ),
  "remove-follow-up": Type.Object(
    {
      action: Type.Literal("remove-follow-up"),
      runId: Type.Optional(runIdSchema),
      followUpId: Type.String({
        description: "Exact queued follow-up id to remove before it is sent",
      }),
    },
    noExtraProperties,
  ),
  status: Type.Object(
    { action: Type.Literal("status"), runId: Type.Optional(runIdSchema) },
    noExtraProperties,
  ),
  pause: Type.Object(
    { action: Type.Literal("pause"), runId: Type.Optional(runIdSchema) },
    noExtraProperties,
  ),
  resume: Type.Object(
    { action: Type.Literal("resume"), runId: Type.Optional(runIdSchema) },
    noExtraProperties,
  ),
  cancel: Type.Object(
    { action: Type.Literal("cancel"), runId: Type.Optional(runIdSchema) },
    noExtraProperties,
  ),
  answer: Type.Object(
    {
      action: Type.Literal("answer"),
      requestId: requestIdSchema,
      input: inputSchema,
    },
    noExtraProperties,
  ),
  update: Type.Object(
    {
      action: Type.Literal("update"),
      requestId: requestIdSchema,
      update: updateSchema,
    },
    noExtraProperties,
  ),
  submit: Type.Object(
    {
      action: Type.Literal("submit"),
      requestId: requestIdSchema,
      output: outputSchema,
    },
    noExtraProperties,
  ),
} as const;

const WorkflowSubmissionActionSchemas = {
  update: WorkflowActionSchemas.update,
  submit: WorkflowActionSchemas.submit,
} as const;

type SchemaValue<Schemas extends Record<string, TSchema>> = Schemas[keyof Schemas];

export type WorkflowToolInput = Static<SchemaValue<typeof WorkflowActionSchemas>>;
export type WorkflowSubmissionInput = Static<SchemaValue<typeof WorkflowSubmissionActionSchemas>>;

export const WorkflowToolParameters = providerObjectSchema(Object.values(WorkflowActionSchemas));
export const WorkflowSubmissionToolParameters = providerObjectSchema(
  Object.values(WorkflowSubmissionActionSchemas),
);

type ToolInputParser<Output> = (value: unknown) => Output;

const workflowInputParsers = {
  list: (value) => parseToolInput(WorkflowActionSchemas.list, value, "workflow"),
  start: (value) => parseToolInput(WorkflowActionSchemas.start, value, "workflow"),
  validate: (value) => parseToolInput(WorkflowActionSchemas.validate, value, "workflow"),
  restart: (value) => parseToolInput(WorkflowActionSchemas.restart, value, "workflow"),
  "change-settings": (value) =>
    parseToolInput(WorkflowActionSchemas["change-settings"], value, "workflow"),
  "queue-follow-up": (value) =>
    parseToolInput(WorkflowActionSchemas["queue-follow-up"], value, "workflow"),
  "remove-follow-up": (value) =>
    parseToolInput(WorkflowActionSchemas["remove-follow-up"], value, "workflow"),
  status: (value) => parseToolInput(WorkflowActionSchemas.status, value, "workflow"),
  pause: (value) => parseToolInput(WorkflowActionSchemas.pause, value, "workflow"),
  resume: (value) => parseToolInput(WorkflowActionSchemas.resume, value, "workflow"),
  cancel: (value) => parseToolInput(WorkflowActionSchemas.cancel, value, "workflow"),
  answer: (value) => parseToolInput(WorkflowActionSchemas.answer, value, "workflow"),
  update: (value) => parseToolInput(WorkflowActionSchemas.update, value, "workflow"),
  submit: (value) => parseToolInput(WorkflowActionSchemas.submit, value, "workflow"),
} satisfies Record<keyof typeof WorkflowActionSchemas, ToolInputParser<WorkflowToolInput>>;

const workflowSubmissionInputParsers = {
  update: (value) =>
    parseToolInput(WorkflowSubmissionActionSchemas.update, value, "workflow submission"),
  submit: (value) =>
    parseToolInput(WorkflowSubmissionActionSchemas.submit, value, "workflow submission"),
} satisfies Record<
  keyof typeof WorkflowSubmissionActionSchemas,
  ToolInputParser<WorkflowSubmissionInput>
>;

export function parseWorkflowToolInput(value: unknown): WorkflowToolInput {
  return parseSelectedAction<WorkflowToolInput>(workflowInputParsers, value, "workflow");
}

export function parseWorkflowSubmissionInput(value: unknown): WorkflowSubmissionInput {
  return parseSelectedAction<WorkflowSubmissionInput>(
    workflowSubmissionInputParsers,
    value,
    "workflow submission",
  );
}

function providerObjectSchema(variants: readonly TObject[]): TObject {
  const actions: string[] = [];
  const properties: TProperties = {};

  for (const variant of variants) {
    const action = variant.properties.action;
    if (!isRecord(action) || typeof action.const !== "string") {
      throw new Error("Workflow action schema must have a string action literal.");
    }
    actions.push(action.const);

    for (const [name, schema] of Object.entries(variant.properties)) {
      if (name === "action") continue;
      const optionalSchema = Type.Optional(schema);
      const current = properties[name];
      if (current !== undefined && JSON.stringify(current) !== JSON.stringify(optionalSchema)) {
        throw new Error(`Workflow property ${JSON.stringify(name)} has incompatible schemas.`);
      }
      properties[name] = optionalSchema;
    }
  }

  return Type.Object(
    {
      action: Type.String({ enum: actions }),
      ...properties,
    },
    noExtraProperties,
  );
}

/**
 * Structured (untyped) tool parameters. Some tool transports deliver these as
 * raw JSON text instead of a parsed value, and one workflow runner crash per
 * start is too late to learn about it. A transport-encoded structured value
 * always serializes as JSON text that starts with `{` or `[`, so only such
 * text is parsed; every other string is a genuine literal and passes through
 * untouched. Scalars stay literal because a transport-encoded scalar such as
 * `123` is indistinguishable from the literal text, and the runner's own
 * validation still rejects a value whose shape the workflow cannot accept.
 *
 * Models sometimes wrap the value twice (a JSON text of a JSON text), so a
 * quote-leading JSON string is unwrapped as well. Only a chain that ends in an
 * object or array counts as a transport-encoded field: a quoted scalar such as
 * `"hello"` is ordinary free text, and rewriting it would change what the
 * `answer` and command paths store for the same text.
 */
const structuredFieldsByAction: Readonly<Record<string, readonly string[]>> = {
  start: ["input"],
  validate: ["input"],
  answer: ["input"],
  submit: ["output"],
  update: ["update"],
  "change-settings": ["patch"],
};

const MAX_STRUCTURED_UNWRAP_PASSES = 8;

function unwrapStructuredField(field: string, raw: unknown, action: string): unknown {
  let current = raw;
  for (let pass = 0; pass < MAX_STRUCTURED_UNWRAP_PASSES; pass += 1) {
    if (typeof current !== "string") return current;
    const trimmed = current.trim();
    const looksStructured =
      trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"');
    if (!looksStructured) break;
    let parsed: unknown;
    try {
      parsed = parseJson(trimmed);
    } catch {
      // Text that merely looks like JSON is a literal string; the runner's
      // input validation reports it if the shape cannot be accepted.
      break;
    }
    if (typeof parsed !== "string") {
      // Only a structured value is a transport-encoded field; a quoted scalar
      // stays literal so free text keeps its exact characters.
      return typeof parsed === "object" && parsed !== null ? parsed : raw;
    }
    current = parsed;
  }
  if (action === "answer" && field === "input") {
    // Free-text answers are legitimate: the command path wraps text that is
    // not JSON in { answer: text }, and the tool path behaves the same. The
    // original text is wrapped, not an unwrapped remnant of it.
    return { answer: raw };
  }
  // Text that merely looks like JSON is a literal string; the runner's input
  // validation reports it if the shape cannot be accepted.
  return raw;
}

function coerceStructuredFields(
  action: string,
  value: Record<string, unknown>,
  _label: string,
): Record<string, unknown> {
  const fields = structuredFieldsByAction[action];
  if (fields === undefined) return value;
  const coerced = { ...value };
  for (const field of fields) {
    // Keep absent fields absent: adding an explicit undefined would satisfy
    // the permissive Unknown schema and skip required-field validation.
    if (!Object.hasOwn(value, field)) continue;
    coerced[field] = unwrapStructuredField(field, coerced[field], action);
  }
  return coerced;
}

function parseSelectedAction<Output>(
  parsers: Readonly<Record<string, ToolInputParser<Output>>>,
  value: unknown,
  label: string,
): Output {
  if (!isRecord(value) || typeof value.action !== "string") throw unknownAction(label);
  const parser = parsers[value.action];
  if (parser === undefined) throw unknownAction(label);
  return parser(coerceStructuredFields(value.action, value, label));
}

function unknownAction(label: string): Error {
  return new Error(`Invalid ${label} tool input: action is missing or unknown.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseToolInput<const Schema extends TSchema>(
  schema: Schema,
  value: unknown,
  label: string,
): Static<Schema> {
  try {
    return Parse(schema, value);
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    const details = error.cause.errors
      .slice(0, 3)
      .map(({ instancePath, message }) => {
        const field = instancePath.replace(/^\//u, "").replaceAll("/", ".");
        const clearMessage = message === "must be integer" ? "must be an integer" : message;
        return `${field ? `${field} ` : ""}${clearMessage}`;
      })
      .join("; ");
    throw new Error(`Invalid ${label} tool input: ${details}`, { cause: error });
  }
}
