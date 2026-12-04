import { buyerTicketOr } from '@utils/ticketHolder.util';
import { Event } from '@models/event.model';
import { Ticket } from '@models/ticket.model';
import { TicketStatus, TicketPdfStatus } from '@interfaces/ticket.interface';
import { HttpError } from '@utils/httpError.util';
import { HEX24 } from '@utils/controllerHelpers.util';
import { assertCarrotTicketing } from '@utils/ticketingGuard.util';
import { ExportService } from '@services/export.service';
import { emptyForm, validateForm, validateAnswers, type RegistrationForm, type Answers } from '../registration/form';
export class RegistrationService {
    static async event(eventId: string, vendorId: string, isAdmin = false) {
        if (!HEX24.test(eventId))
            throw new HttpError(400, 'Invalid event ID');
        const event = await Event.findOne({ _id: eventId, ...(!isAdmin ? { vendorId } : {}) });
        if (!event)
            throw new HttpError(404, 'Event not found');
        assertCarrotTicketing(event);
        return event;
    }
    static async save(eventId: string, vendorId: string, form: RegistrationForm, isAdmin = false) {
        try {
            validateForm(form);
        }
        catch (e) {
            throw new HttpError(400, (e as Error).message);
        }
        const event = await this.event(eventId, vendorId, isAdmin);
        if (form.ticketTypeIds.some(id => !event.ticketTypes.some(t => String(t._id) === id)))
            throw new HttpError(400, 'Choose ticket types from this event');
        const previous = event.registrationForm;
        if ((previous?.version ?? 0) !== form.version)
            throw new HttpError(409, 'The form changed. Reload before saving.');
        const next = { ...form, version: form.version + 1 };
        const updated = await Event.findOneAndUpdate({ _id: event._id,
            ...(previous ? { 'registrationForm.version': previous.version } : { registrationForm: { $exists: false } }) }, { $set: { registrationForm: next } }, { new: true });
        if (!updated)
            throw new HttpError(409, 'The form changed. Reload before saving.');
        return next;
    }
    static buyerScope(buyer: {
        _id?: unknown;
        phone?: string;
        email?: string;
    }) {
        if (!buyer._id)
            throw new HttpError(401, 'Please sign in to complete registration');
        return { $or: [{ buyerId: buyer._id }, { buyerId: { $exists: false }, $or: buyerTicketOr(buyer) }] };
    }
    static async ticket(ticketId: string, buyer: {
        _id?: unknown;
        phone?: string;
        email?: string;
    }) {
        const ticket = await Ticket.findOne({ ticketId, ...this.buyerScope(buyer), status: { $in: [TicketStatus.SOLD, TicketStatus.CHECKED_IN] } });
        if (!ticket?.registration)
            throw new HttpError(404, 'Registration not found');
        return ticket;
    }
    static async submit(ticketId: string, buyer: {
        _id?: unknown;
        phone?: string;
        email?: string;
    }, answers: Answers, version: number) {
        const ticket = await this.ticket(ticketId, buyer);
        const snapshot = ticket.registration!;
        if (snapshot.form.version !== version)
            throw new HttpError(409, 'Reload this registration before submitting');
        if (snapshot.submittedAt)
            throw new HttpError(409, 'Registration has already been submitted');
        let clean: Answers;
        try {
            clean = validateAnswers(snapshot.form, answers);
        }
        catch (e) {
            throw new HttpError(400, (e as Error).message);
        }
        const nameField = snapshot.form.attendeeNameFieldId;
        const attendeeName = nameField && typeof clean[nameField] === 'string' ? String(clean[nameField]) : undefined;
        const nameChanged = attendeeName !== undefined && attendeeName !== ticket.customerName;
        const updated = await Ticket.findOneAndUpdate({ _id: ticket._id, ...this.buyerScope(buyer), status: { $in: [TicketStatus.SOLD, TicketStatus.CHECKED_IN] }, 'registration.submittedAt': { $exists: false } }, { $set: { 'registration.answers': clean, 'registration.submittedAt': new Date().toISOString(), 'registration.submittedBy': String(buyer._id), ...(nameChanged ? { customerName: attendeeName, pdfStatus: TicketPdfStatus.PENDING } : {}) }, ...(nameChanged ? { $unset: { pdfUrl: 1, pdfRequestedAt: 1 } } : {}) }, { new: true });
        if (!updated)
            throw new HttpError(409, 'Registration has changed. Reload to see its status.');
        return updated.registration;
    }
    static async records(eventId: string, vendorId: string, isAdmin: boolean, page: number) {
        const event = await this.event(eventId, vendorId, isAdmin);
        const filter = { eventId, registration: { $exists: true } };
        const [tickets, total] = await Promise.all([
            Ticket.find(filter).select('ticketId ticketType status registration').sort({ _id: 1 }).skip((page - 1) * 50).limit(50).lean(),
            Ticket.countDocuments(filter),
        ]);
        // Group operational totals across every submission, including earlier form versions.
        const summary = await Ticket.aggregate([{ $match: { eventId: event._id, 'registration.submittedAt': { $exists: true }, status: { $in: [TicketStatus.SOLD, TicketStatus.CHECKED_IN] } } },
            { $project: { answers: { $objectToArray: '$registration.answers' } } }, { $unwind: '$answers' },
            { $group: { _id: { field: '$answers.k', value: '$answers.v' }, count: { $sum: 1 } } }]);
        return { form: event.registrationForm ?? emptyForm(), tickets, total, page, summary };
    }
    static async export(eventId: string, vendorId: string, isAdmin: boolean) {
        await this.event(eventId, vendorId, isAdmin);
        const tickets = await Ticket.find({ eventId, registration: { $exists: true } }).select('ticketId ticketType status registration saleId').populate('saleId', 'saleId paymentMethod paymentStatus').sort({ _id: 1 }).lean();
        // One row per attendee; keep changed labels from earlier form versions as distinct columns.
        const columns = new Map<string, string>();
        for (const ticket of tickets)
            for (const field of ticket.registration!.form.fields.filter(f => !['info', 'heading'].includes(f.type)))
                columns.set(JSON.stringify([field.id, field.label]), `${field.label} [${field.id}]`);
        const rows: unknown[][] = [['Ticket', 'Ticket type', 'Ticket status', 'Sale reference', 'Payment method', 'Payment status', 'Registration status', 'Form version', 'Submitted at', 'Submitted by', ...columns.values()]];
        for (const ticket of tickets) {
            const registration = ticket.registration!;
            const sale = ticket.saleId as unknown as {
                saleId?: string;
                paymentMethod?: string;
                paymentStatus?: string;
            } | null;
            const values = new Map(registration.form.fields.map(field => [JSON.stringify([field.id, field.label]), registration.answers[field.id] ?? '']));
            rows.push([ticket.ticketId, ticket.ticketType, ticket.status, sale?.saleId ?? '', sale?.paymentMethod ?? '', sale?.paymentStatus ?? '', registration.submittedAt ? 'Complete' : 'Incomplete', registration.form.version, registration.submittedAt ?? '', registration.submittedBy ?? '', ...Array.from(columns.keys(), key => values.get(key) ?? '')]);
        }
        return { csv: ExportService.arrayToCSV(rows) };
    }
}
