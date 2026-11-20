/**
 * Minimal co-agent workflow that spawns one co-agent and has it complete a task.
 * 
 * This workflow demonstrates the co-agent node type by:
 * 1. Spawning a single co-agent with a skill
 * 2. The co-agent runs its task and reports progress via workflow_status
 * 3. The workflow completes when the co-agent reports "completed"
 */

import { coAgent, compute, defineWorkflow } from "../workflows/definition.js";
import type { WorkflowNodeContext } from "../workflows/types.js";

export type CoAgentMinimalInput = {
  task: string;
  projectCwd: string;
  skillPath?: string;
};

export type CoAgentMinimalResult = {
  status: string;
  message: string;
};

function parseInput(value: unknown): CoAgentMinimalInput {
  const input = value as Record<string, unknown>;
  if (typeof input.task !== "string" || input.task.trim().length === 0) {
    throw new Error("co-agent-minimal input requires a non-empty 'task' string");
  }
  if (typeof input.projectCwd !== "string" || input.projectCwd.trim().length === 0) {
    throw new Error("co-agent-minimal input requires a non-empty 'projectCwd' string");
  }
  return {
    task: input.task,
    projectCwd: input.projectCwd,
    skillPath: typeof input.skillPath === "string" ? input.skillPath : "/home/harry/.agents/skills/coder/SKILL.md",
  };
}

export const coAgentMinimalWorkflow = defineWorkflow({
  source: import.meta.url,
  contractId: "pi-workflows.co-agent-minimal.v1",
  name: "co-agent-minimal",
  input: parseInput,
  title: "Minimal Co-Agent Test",
  startAt: "run-co-agent",
  maxSteps: 2,
  exits: {
    completed: {
      from: "finish",
      validate: (value: unknown): CoAgentMinimalResult => value as CoAgentMinimalResult,
    },
  },
  nodes: {
    "run-co-agent": coAgent({
      role: "tester",
      skillPath: "/home/harry/.agents/skills/coder/SKILL.md",
      prompt: (context: WorkflowNodeContext) => [
        "You are a co-agent test worker.",
        `Task: ${(context.input as CoAgentMinimalInput).task}`,
        "Use the workflow_status tool to report progress.",
        "When done, report state='completed' with a summary message.",
      ].join("\n"),
      projectCwd: "/home/harry/dev/pi-workflows",
      allowedTools: ["read", "write", "edit", "bash"],
      paneRetention: "on-success",
      blockedRecovery: "manual",
    }),
    finish: compute({
      run: (context: WorkflowNodeContext) => {
        const input = context.input as CoAgentMinimalInput;
        const outputs = context.outputs as Record<string, unknown>;
        const result = outputs["run-co-agent"] as { status?: string; message?: string } | undefined;
        return {
          status: result?.status ?? "completed",
          message: result?.message ?? `Co-agent completed task: ${input.task}`,
        } satisfies CoAgentMinimalResult;
      },
    }),
  },
  edges: [{ from: "run-co-agent", to: "finish" }],
});

export default coAgentMinimalWorkflow;
