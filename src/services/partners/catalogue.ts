import { Event } from '@models/event.model';
import { EventStatus } from '@interfaces/event.interface';
import { notEndedFilter } from '@utils/eventVisibility.util';
import { buildEventCardFields } from '@utils/eventCard.util';
import { HttpError } from '@utils/httpError.util';
import type { Design } from '@models/partnerSite.model';

export async function catalogue(ids?: string[]) {
  const rows = await Event.find({
    status: EventStatus.PUBLISHED,
    ...notEndedFilter(),
    ...(ids ? { _id: { $in: ids } } : {}),
  })
    .select(
      'name venue startTime endTime posterUrl thumbnailUrl ticketTypes currency category priceMin ticketing',
    )
    .sort({ startTime: 1, _id: 1 })
    .lean();
  const cards = rows.map((row) => {
    const card = buildEventCardFields(row);
    const available = card.ticketTypes.filter((t) => !t.isSoldOut);
    return {
      id: String(row._id),
      name: row.name,
      venue: row.venue,
      start: row.startTime,
      end: row.endTime,
      poster: card.posterUrl || card.thumbnailUrl,
      currency: card.currency,
      soldOut: card.isSoldOut,
      category: card.category,
      minimum:
        card.ticketing === 'external'
          ? card.priceMin
          : available.length
            ? Math.min(...available.map((t) => t.price))
            : null,
    };
  });
  if (!ids) return cards;
  const byId = new Map(cards.map((card) => [card.id, card]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}
export async function checkSelection(design: Design, publishing = false) {
  const ids = design.eventIds;
  if (
    publishing &&
    (!ids.length || design.translations.some((t) => !t.headline))
  )
    throw new HttpError(
      400,
      'Choose an upcoming event and add a headline for every language.',
    );
  if (
    design.translations.some((t) =>
      t.notes.some((note) => !ids.includes(note.eventId)),
    )
  )
    throw new HttpError(400, 'Only selected events can have a translation.');
  const events = ids.length ? await catalogue(ids) : [];
  if (
    publishing &&
    design.hideSoldOut &&
    events.length &&
    events.every((e) => e.soldOut)
  )
    throw new HttpError(
      400,
      'All selected events are hidden. Add an available event or show sold-out events.',
    );
  if (events.length !== ids.length)
    throw new HttpError(
      409,
      'An event is no longer available. Refresh and remove it from your selection.',
    );
}
