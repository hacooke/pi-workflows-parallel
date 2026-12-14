/** Shared protected human gate choices for scoped-change workflows. */

import { choice, defineHumanChoices, textInput } from "../../workflows/human-decision.js";

export const scopedPlanChoices = defineHumanChoices({
  continue: choice({ label: "Continue with this plan" }),
  replan: choice({
    label: "Replan",
    input: textInput({
      name: "instructions",
      prompt: "What should the plan change?",
      minLength: 1,
      maxLength: 4_000,
    }),
  }),
  stop: choice({ label: "Stop without implementing" }),
});

export const scopedReviewChoices = defineHumanChoices({
  accept: choice({ label: "Accept the reviewed change" }),
  changes: choice({
    label: "Request changes",
    input: textInput({
      name: "instructions",
      prompt: "What should change?",
      minLength: 1,
      maxLength: 4_000,
    }),
  }),
  stop: choice({ label: "Stop without keeping more work" }),
});

export type ScopedPlanChoice = keyof typeof scopedPlanChoices;
export type ScopedReviewChoice = keyof typeof scopedReviewChoices;
