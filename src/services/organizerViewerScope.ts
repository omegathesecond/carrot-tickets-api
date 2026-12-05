/** Sections that an organizer can explicitly grant to a dashboard viewer. */
export const VIEWER_SECTIONS = ['dashboard', 'reports', 'events', 'applications', 'attendance', 'ticket_sales', 'financial'] as const;
export type ViewerSection = typeof VIEWER_SECTIONS[number];

export function validateViewerScope(input: { allEvents: unknown; eventIds: unknown; sections: unknown }): asserts input is {
  allEvents: boolean; eventIds: string[]; sections: ViewerSection[];
} {
  if (typeof input.allEvents !== 'boolean' || !Array.isArray(input.eventIds) || !Array.isArray(input.sections)) {
    throw new Error('Invalid viewer scope');
  }
  if (input.eventIds.some(id => typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id)) ||
      new Set(input.eventIds.map(id => id.toLowerCase())).size !== input.eventIds.length ||
      (input.allEvents ? input.eventIds.length !== 0 : input.eventIds.length === 0)) {
    throw new Error('Select events or grant access to all events');
  }
  if (!input.sections.length || input.sections.some(section => !VIEWER_SECTIONS.includes(section as ViewerSection)) ||
      new Set(input.sections).size !== input.sections.length) {
    throw new Error('Invalid viewer sections');
  }
}
