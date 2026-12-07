import { viewerCanRead, ViewerGrantScope } from '../organizerViewerPolicy';

describe('organizer viewer policy', () => {
  const scoped: ViewerGrantScope = { status: 'accepted', allEvents: false, eventIds: ['event-a'], sections: ['attendance'] };
  it('allows only a granted section and event', () => {
    expect(viewerCanRead(scoped, 'GET', 'attendance', 'event-a')).toBe(true);
    expect(viewerCanRead(scoped, 'GET', 'attendance', 'event-b')).toBe(false);
    expect(viewerCanRead(scoped, 'GET', 'sales', 'event-a')).toBe(false);
    expect(viewerCanRead(scoped, 'GET', 'attendance')).toBe(false);
  });
  it('denies mutations and unaccepted or revoked grants', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
      expect(viewerCanRead(scoped, method, 'attendance', 'event-a')).toBe(false);
    for (const status of ['invited', 'revoked'] as const)
      expect(viewerCanRead({ ...scoped, status }, 'GET', 'attendance', 'event-a')).toBe(false);
  });
  it('allows aggregate reads only for all-event grants', () => {
    expect(viewerCanRead({ ...scoped, allEvents: true }, 'GET', 'attendance')).toBe(true);
  });
});
