/**
 * Pure choice, text-input, and response contract validation shared by
 * humanDecision, humanReview, and the authoring schema checks.
 */

import type { BoundedJsonSchemaDocument } from "./bounded-json-schema.js";
import { parseHumanReviewResponse } from "./human-review-contract.js";
import type {
  HumanDecisionChoice,
  HumanDecisionChoiceMap,
  HumanDecisionResponse,
} from "./types.js";

export const HUMAN_DECISION_CHOICE_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/u;
export const HUMAN_DECISION_RESPONSE_KEYS = ["choice", "input", "review"] as const;

/** Validate the complete choice map with the human decision guards. */
export function validateHumanDecisionChoices(choices: HumanDecisionChoiceMap): void {
  const entries = Object.entries(choices);
  if (entries.length === 0) throw new Error("Human decision choices must not be empty");
  const labels = new Set<string>();
  for (const [key, definition] of entries) {
    if (!HUMAN_DECISION_CHOICE_PATTERN.test(key)) {
      throw new Error(`Human decision choice ${JSON.stringify(key)} is invalid`);
    }
    validateHumanDecisionChoice(definition, `Human decision choice ${key}`);
    if (labels.has(definition.label)) {
      throw new Error(
        `Human decision choice label ${JSON.stringify(definition.label)} is duplicated`,
      );
    }
    labels.add(definition.label);
  }
}

export function validateHumanDecisionChoice(
  value: unknown,
  label: string,
): asserts value is HumanDecisionChoice {
  const definition = requireRecord(value, label);
  requireString(definition.label, `${label} label`);
  if (definition.input === undefined) return;
  const input = requireRecord(definition.input, `${label} input`);
  if (input.kind !== "text") throw new Error(`${label} input kind must be text`);
  const name = requireString(input.name, `${label} input name`);
  if (!HUMAN_DECISION_CHOICE_PATTERN.test(name)) {
    throw new Error(`${label} input name is invalid`);
  }
  requireString(input.prompt, `${label} input prompt`);
  if (!Number.isInteger(input.minLength) || (input.minLength as number) < 0) {
    throw new Error(`${label} input minLength must be a non-negative integer`);
  }
  if (
    !Number.isInteger(input.maxLength) ||
    (input.maxLength as number) < 1 ||
    (input.maxLength as number) < (input.minLength as number)
  ) {
    throw new Error(`${label} input maxLength is invalid`);
  }
}

export type HumanReviewContractSchema = {
  responseSchema: BoundedJsonSchemaDocument;
};

/** Validate a response against the choice contract and optional review schema. */
export function validateHumanDecisionResponseForChoices(
  choices: HumanDecisionChoiceMap,
  value: unknown,
  review?: HumanReviewContractSchema,
): HumanDecisionResponse {
  const response = requireRecord(value, "Human decision response");
  rejectUnknownResponseFields(response);
  const { selected, input } = validateChoiceAndInput(choices, response);
  if (review === undefined) {
    if (response.review !== undefined) {
      throw new Error("Plain human decision response does not accept a review payload");
    }
    return { choice: selected, ...(input === undefined ? {} : { input }) };
  }
  if (response.review === undefined) {
    throw new Error("Human review decision response requires a review payload");
  }
  const reviewResult = parseHumanReviewResponse(response.review, review.responseSchema, "review");
  if (!reviewResult.ok) {
    const details = reviewResult.issues
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join("; ");
    throw new Error(`Human review decision response is invalid: ${details}`);
  }
  return {
    choice: selected,
    ...(input === undefined ? {} : { input }),
    review: reviewResult.value,
  };
}

function rejectUnknownResponseFields(response: Record<string, unknown>): void {
  for (const key of Object.keys(response)) {
    if (
      HUMAN_DECISION_RESPONSE_KEYS.includes(key as (typeof HUMAN_DECISION_RESPONSE_KEYS)[number])
    ) {
      continue;
    }
    throw new Error(
      `Human decision response has unknown field ${JSON.stringify(key)}; allowed fields are choice, input, review`,
    );
  }
}

function validateChoiceAndInput(
  choices: HumanDecisionChoiceMap,
  response: Record<string, unknown>,
): {
  selected: string;
  input?: Record<string, string>;
} {
  const selected = response.choice;
  if (typeof selected !== "string" || !Object.hasOwn(choices, selected)) {
    throw new Error(`Human decision choice ${JSON.stringify(selected)} is not available`);
  }
  const selectedChoice = choices[selected];
  if (!selectedChoice) throw new Error("Human decision choice contract is missing");
  if (selectedChoice.input === undefined) {
    if (response.input !== undefined) {
      throw new Error(`Human decision choice ${selected} does not accept input`);
    }
    return { selected };
  }
  return {
    selected,
    input: validateChoiceInput(selected, selectedChoice, response.input),
  };
}

function validateChoiceInput(
  selected: string,
  selectedChoice: HumanDecisionChoice,
  rawInput: unknown,
): Record<string, string> {
  const inputContract = selectedChoice.input;
  if (inputContract === undefined) throw new Error("Human decision choice contract is missing");
  const input = requireRecord(rawInput, `Human decision choice ${selected} input`);
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== inputContract.name) {
    throw new Error(
      `Human decision choice ${selected} input must contain only ${inputContract.name}`,
    );
  }
  const text = input[inputContract.name];
  if (typeof text !== "string") {
    throw new Error(`Human decision choice ${selected} input must be text`);
  }
  if (text.length < inputContract.minLength || text.length > inputContract.maxLength) {
    throw new Error(
      `Human decision choice ${selected} input length must be ${inputContract.minLength} through ${inputContract.maxLength}`,
    );
  }
  return { [inputContract.name]: text };
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}
