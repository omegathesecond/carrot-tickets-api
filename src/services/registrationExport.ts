import type { TicketRegistration } from '../registration/form';

export type ExportRegistration = TicketRegistration | null | undefined;

/** Keep each saved label/version attached to its own answer column. */
export function registrationColumns(registrations: Iterable<ExportRegistration>) {
    const columns = new Map<string, string>();
    const key = (id: string, label: string) => JSON.stringify([id, label]);
    for (const registration of registrations) {
        for (const field of registration?.form.fields ?? []) {
            if (!['info', 'heading'].includes(field.type))
                columns.set(key(field.id, field.label), `${field.label} [${field.id}]`);
        }
    }
    return {
        headers: [...columns.values()],
        values(registration: ExportRegistration): unknown[] {
            const values = new Map(registration?.form.fields.map(field =>
                [key(field.id, field.label), registration.answers[field.id] ?? '']) ?? []);
            return Array.from(columns.keys(), column => values.get(column) ?? '');
        },
    };
}
