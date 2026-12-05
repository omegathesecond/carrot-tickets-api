import { validateViewerScope } from '../organizerViewerScope';

const event = '0123456789abcdef01234567';
describe('viewer scope validation', () => {
  it('accepts explicit events or all events with allowed sections', () => {
    expect(() => validateViewerScope({ allEvents: false, eventIds: [event], sections: ['events'] })).not.toThrow();
    expect(() => validateViewerScope({ allEvents: true, eventIds: [], sections: ['financial'] })).not.toThrow();
  });
  it.each([
    { allEvents: false, eventIds: [], sections: ['events'] },
    { allEvents: true, eventIds: [event], sections: ['events'] },
    { allEvents: false, eventIds: [event, event.toUpperCase()], sections: ['events'] },
    { allEvents: false, eventIds: ['invalid'], sections: ['events'] },
    { allEvents: true, eventIds: [], sections: ['settings'] },
    { allEvents: true, eventIds: [], sections: [] },
  ])('rejects invalid scope %#', scope => expect(() => validateViewerScope(scope)).toThrow());
});
