/** Explicit route rules are required; unknown routes fail closed. */
export interface ViewerGrantScope {
  status: 'invited' | 'accepted' | 'rejected' | 'revoked';
  allEvents: boolean;
  eventIds: readonly string[];
  sections: readonly string[];
}

export function viewerCanRead(
  grant: ViewerGrantScope,
  method: string,
  section: string,
  eventId?: string,
): boolean {
  if (grant.status !== 'accepted' || method !== 'GET' || !grant.sections.includes(section)) return false;
  // Aggregate reads cannot be safely scoped to selected events without a
  // separately filtered query; callers must opt in only after implementing it.
  if (!eventId) return grant.allEvents;
  return grant.allEvents || grant.eventIds.includes(eventId);
}
