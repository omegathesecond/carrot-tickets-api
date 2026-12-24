import { NAME_CHANGE_COOLDOWN_MS,IBuyer } from '@models/buyer.model';

/** Human-readable form of the message the spec requires verbatim:
 *  "You can change your profile name again on [date]." */
export function formatNameChangeDate(date: Date): string {
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

/** When a buyer may next change `name`, or null if unrestricted right now. */
export function nameChangeLockedUntil(buyer: IBuyer): Date | null {
  if (!buyer.nameChangedAt) return null;
  const unlocksAt = new Date(buyer.nameChangedAt.getTime() + NAME_CHANGE_COOLDOWN_MS);
  return unlocksAt.getTime() > Date.now() ? unlocksAt : null;
}
