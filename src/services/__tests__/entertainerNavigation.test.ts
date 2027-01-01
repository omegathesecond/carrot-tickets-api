import { toBuyerSummary } from '@utils/buyerSummary.util';
import { authorDto } from '@services/socialAuthor.service';
import { suggestedPerson } from '@services/suggestions.service';

const artist = { _id: 'artist-id', accountRole: 'entertainer', name: 'Artist', username: null, avatarUrl: '/artist.jpg' } as any;

describe('public entertainer identity', () => {
  it('preserves the role and id in the shared buyer and suggestion serializers without a username', () => {
    expect(toBuyerSummary(artist)).toMatchObject({ id: 'artist-id', accountRole: 'entertainer', username: null });
    expect(suggestedPerson(artist)).toMatchObject({ id: 'artist-id', accountRole: 'entertainer', username: null });
  });

  it('preserves the role for social authors while keeping organizer identities separate', () => {
    const maps = { buyers: new Map([['artist-id', artist]]), vendors: new Map([['org-id', { businessName: 'Venue' }]]) };
    expect(authorDto('buyer', 'artist-id', maps)).toMatchObject({ id: 'artist-id', accountRole: 'entertainer', username: null });
    expect(authorDto('vendor', 'org-id', maps)).toMatchObject({ type: 'organizer', id: 'org-id' });
  });
});
