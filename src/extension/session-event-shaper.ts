import type { WorkflowSessionEventType } from "../workflows/types.js";
import {
  messageRole,
  normalizeAssistantEvent,
  toolCallIdFromAssistantEvent,
  toolFinishedPayload,
  toolStartedPayload,
  turnFinishedPayload,
  type MessageEndEventLike,
  type MessageStartEventLike,
  type MessageUpdateEventLike,
  type ToolExecutionEndEventLike,
  type ToolExecutionStartEventLike,
  type TurnEndEventLike,
  type TurnStartEventLike,
} from "./session-events.js";

type TurnOwner<TScope> = { scope: TScope; turnId: string; turnIndex: number };
type MessageOwner<TScope> = TurnOwner<TScope> & { messageId: string; role: string };

/** One shaped event before the consumer adds its sequence, time, and owner. */
export type ShapedSessionEvent<TScope> = {
  scope: TScope;
  turnId: string;
  messageId?: string;
  toolCallId?: string;
  type: WorkflowSessionEventType;
  payload: Record<string, unknown>;
};

/** A message-end receipt waiting for the settled Pi entry id. */
export type PendingMessageFinished<TScope> = {
  event: ShapedSessionEvent<TScope>;
  role: string;
  message: unknown;
};

function objectKey(value: unknown): object | null {
  return typeof value === "object" && value !== null ? value : null;
}

export function stableMessageKey(value: unknown): string | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const message = value as { id?: unknown; role?: unknown; timestamp?: unknown };
  if (typeof message.id === "string" && message.id.length > 0) {
    return `id:${message.id}`;
  }
  if (
    (typeof message.timestamp === "number" || typeof message.timestamp === "string") &&
    typeof message.role === "string"
  ) {
    return `timestamp:${message.role}:${message.timestamp}`;
  }
  return null;
}

/** Role of a settled Pi entry, whether the message is nested or direct. */
export function sessionEntryRole(entry: Record<string, unknown>): string {
  return messageRole(entry.message);
}

/** Claim the matching unclaimed entry for one settled message, if any. */
export function claimRecordedEntry<
  T extends { id: string; entry: Record<string, unknown>; claimed: boolean },
>(entries: readonly T[], role: string, message: unknown): T | undefined {
  const messageKey = stableMessageKey(message);
  const entry = entries.find((candidate) => {
    if (candidate.claimed || sessionEntryRole(candidate.entry) !== role) {
      return false;
    }
    return messageKey === null || stableMessageKey(candidate.entry.message) === messageKey;
  });
  if (entry) entry.claimed = true;
  return entry;
}

/**
 * Turns public Pi hooks into the normalized temporal events shared by the origin
 * recorder and child co-agent capture. Correlation, id allocation, delta
 * filtering, and pending message-end settlement live here; persistence and
 * owner/segment rules stay with each consumer.
 */
export class SessionEventShaper<TScope> {
  private nextTurnId = 1;
  private nextMessageId = 1;
  private currentTurn: TurnOwner<TScope> | null = null;
  private currentMessage: MessageOwner<TScope> | null = null;
  private readonly pending: PendingMessageFinished<TScope>[] = [];
  private readonly messageOwners = new WeakMap<object, MessageOwner<TScope>>();
  private readonly stableMessageOwners = new Map<string, MessageOwner<TScope>>();
  private readonly toolOwners = new Map<string, MessageOwner<TScope>>();
  private readonly turnToolCallIds = new Map<string, string[]>();

  get hasActiveTurn(): boolean {
    return this.currentTurn !== null;
  }

  /**
   * Raise correlation counters past every t<N>/m<N> id already persisted, so a
   * resumed producer appending to the same journal never reuses an id.
   */
  resumeAfter(events: readonly { turnId?: string; messageId?: string }[]): void {
    for (const event of events) {
      const turn = /^t(\d+)$/.exec(event.turnId ?? "");
      if (turn !== null) {
        const value = Number(turn[1]);
        if (
          Number.isSafeInteger(value) &&
          value < Number.MAX_SAFE_INTEGER &&
          value >= this.nextTurnId
        ) {
          this.nextTurnId = value + 1;
        }
      }
      const message = /^m(\d+)$/.exec(event.messageId ?? "");
      if (message !== null) {
        const value = Number(message[1]);
        if (
          Number.isSafeInteger(value) &&
          value < Number.MAX_SAFE_INTEGER &&
          value >= this.nextMessageId
        ) {
          this.nextMessageId = value + 1;
        }
      }
    }
  }

  pendingMessageEnds(): readonly PendingMessageFinished<TScope>[] {
    return this.pending;
  }

  startTurn(scope: TScope, event: TurnStartEventLike): ShapedSessionEvent<TScope> | null {
    if (this.currentTurn !== null) return null;
    const turn: TurnOwner<TScope> = {
      scope,
      turnId: `t${this.nextTurnId}`,
      turnIndex: event.turnIndex,
    };
    this.nextTurnId += 1;
    this.currentTurn = turn;
    this.turnToolCallIds.set(turn.turnId, []);
    return {
      scope,
      turnId: turn.turnId,
      type: "turn_started",
      payload: { turnIndex: event.turnIndex },
    };
  }

  finishTurn(event: TurnEndEventLike): ShapedSessionEvent<TScope> | null {
    const turn = this.currentTurn;
    if (turn === null) return null;
    const message = this.ownerForMessage(event.message);
    const shaped: ShapedSessionEvent<TScope> = {
      scope: turn.scope,
      turnId: turn.turnId,
      type: "turn_finished",
      payload: turnFinishedPayload(
        event,
        message?.messageId,
        this.turnToolCallIds.get(turn.turnId) ?? [],
      ),
    };
    this.currentTurn = null;
    this.currentMessage = null;
    return shaped;
  }

  clearTurn(): void {
    this.currentTurn = null;
    this.currentMessage = null;
  }

  startMessage(event: MessageStartEventLike): ShapedSessionEvent<TScope> | null {
    const turn = this.currentTurn;
    if (turn === null) return null;
    const owner: MessageOwner<TScope> = {
      ...turn,
      messageId: `m${this.nextMessageId}`,
      role: messageRole(event.message),
    };
    this.nextMessageId += 1;
    const key = objectKey(event.message);
    if (key) {
      this.messageOwners.set(key, owner);
    }
    const stableKey = stableMessageKey(event.message);
    if (stableKey) {
      this.stableMessageOwners.set(stableKey, owner);
    }
    this.currentMessage = owner;
    return {
      scope: owner.scope,
      turnId: owner.turnId,
      messageId: owner.messageId,
      type: "message_started",
      payload: { role: owner.role },
    };
  }

  updateMessage(event: MessageUpdateEventLike): ShapedSessionEvent<TScope> | null {
    const owner = this.ownerForMessage(event.message);
    if (!owner) return null;
    const normalized = normalizeAssistantEvent(event.assistantMessageEvent);
    if (
      normalized.type === "text_delta" ||
      normalized.type === "thinking_delta" ||
      normalized.type === "toolcall_delta"
    ) {
      return null;
    }
    const toolCallId = toolCallIdFromAssistantEvent(normalized);
    if (toolCallId) {
      this.toolOwners.set(toolCallId, owner);
      const ids = this.turnToolCallIds.get(owner.turnId) ?? [];
      if (!ids.includes(toolCallId)) {
        ids.push(toolCallId);
        this.turnToolCallIds.set(owner.turnId, ids);
      }
    }
    return {
      scope: owner.scope,
      turnId: owner.turnId,
      messageId: owner.messageId,
      type: "assistant_event",
      payload: normalized as unknown as Record<string, unknown>,
    };
  }

  endMessage(event: MessageEndEventLike): PendingMessageFinished<TScope> | null {
    const owner = this.ownerForMessage(event.message);
    if (!owner) return null;
    const pending: PendingMessageFinished<TScope> = {
      event: {
        scope: owner.scope,
        turnId: owner.turnId,
        messageId: owner.messageId,
        type: "message_finished",
        payload: { role: owner.role, settled: false },
      },
      role: owner.role,
      message: event.message,
    };
    this.pending.push(pending);
    if (this.currentMessage?.messageId === owner.messageId) {
      this.currentMessage = null;
    }
    return pending;
  }

  toolStart(event: ToolExecutionStartEventLike): ShapedSessionEvent<TScope> | null {
    const owner = this.toolOwners.get(event.toolCallId) ?? this.currentMessage;
    if (!owner) return null;
    this.toolOwners.set(event.toolCallId, owner);
    return {
      scope: owner.scope,
      turnId: owner.turnId,
      messageId: owner.messageId,
      toolCallId: event.toolCallId,
      type: "tool_execution_started",
      payload: toolStartedPayload(event),
    };
  }

  toolEnd(event: ToolExecutionEndEventLike): ShapedSessionEvent<TScope> | null {
    const owner = this.toolOwners.get(event.toolCallId);
    if (!owner) return null;
    return {
      scope: owner.scope,
      turnId: owner.turnId,
      messageId: owner.messageId,
      toolCallId: event.toolCallId,
      type: "tool_execution_finished",
      payload: toolFinishedPayload(event),
    };
  }

  settlePendingMessageEnds(
    claim: (role: string, message: unknown) => string | undefined,
  ): PendingMessageFinished<TScope>[] {
    const settled = this.pending.splice(0);
    for (const pending of settled) {
      const entryId = claim(pending.role, pending.message);
      pending.event.payload.settled = entryId !== undefined;
      if (entryId === undefined) {
        delete pending.event.payload.entryId;
      } else {
        pending.event.payload.entryId = entryId;
      }
    }
    return settled;
  }

  private ownerForMessage(message: unknown): MessageOwner<TScope> | null {
    const key = objectKey(message);
    const stableKey = stableMessageKey(message);
    return (
      (key ? this.messageOwners.get(key) : undefined) ??
      (stableKey ? this.stableMessageOwners.get(stableKey) : undefined) ??
      this.currentMessage
    );
  }
}
