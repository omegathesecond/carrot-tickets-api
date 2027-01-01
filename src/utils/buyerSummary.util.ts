import { IBuyer } from '@models/buyer.model';

/** The one public shape for "a person" in lists. NEVER includes the phone. */
export interface BuyerSummary {
  id: string;
  accountRole?: 'user' | 'entertainer';
  username: string | null;
  name: string | null;
  avatarUrl: string | null;
}

export function toBuyerSummary(buyer: IBuyer): BuyerSummary {
  return {
    id: String(buyer._id),
    accountRole: buyer.accountRole,
    username: buyer.username ?? null,
    name: buyer.name ?? null,
    avatarUrl: buyer.avatarUrl ?? null,
  };
}
