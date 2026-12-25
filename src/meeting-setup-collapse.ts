/** When the meeting page folds its source / engine block into one line so the transcript gets the room. */
export interface MeetingSetupChoice {
  /** The meeting the person made the choice in; it does not carry over to the next one. */
  sessionId: string | null;
  expanded: boolean;
}

/** A meeting that is still connecting (or fails to start) keeps the settings open. */
export function isMeetingSetupCollapsible(sessionState: string): boolean {
  return sessionState === 'streaming' || sessionState === 'paused';
}

export function isMeetingSetupCollapsed(
  meeting: { sessionState: string; activeSessionId: string | null },
  choice: MeetingSetupChoice | null,
): boolean {
  if (!isMeetingSetupCollapsible(meeting.sessionState)) return false;
  return !(choice && choice.sessionId === meeting.activeSessionId && choice.expanded);
}
