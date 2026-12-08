/** Explicit route rules are required; unknown routes fail closed. */
export interface ViewerGrantScope {
  status: 'invited' | 'accepted' | 'rejected' | 'revoked';
  allEvents: boolean;
  eventIds: readonly string[];
  sections: readonly string[];
  expiresAt?: Date;
}

export function viewerCanRead(
  grant: ViewerGrantScope,
  method: string,
  section: string,
  eventId?: string,
): boolean {
  if (grant.status !== 'accepted' || (grant.expiresAt && grant.expiresAt.getTime() <= Date.now()) || method !== 'GET' || !grant.sections.includes(section)) return false;
  // Aggregate reads cannot be safely scoped to selected events without a
  // separately filtered query; callers must opt in only after implementing it.
  if (!eventId) return grant.allEvents;
  return grant.allEvents || grant.eventIds.includes(eventId);
}

/** Apply on every grant lookup; absence of an expiry means no time limit. */
export function liveViewerGrant(now = new Date()) {
  return { $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: now } }] };
}
