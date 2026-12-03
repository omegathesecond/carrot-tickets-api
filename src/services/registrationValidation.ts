import { prepareRegistrations as prepare, type RegistrationForm, type RegistrationInput } from '../registration/form';
import { HttpError } from '@utils/httpError.util';
/** Server adapter keeps user input failures on the standard HTTP error channel. */
export function prepareRegistrations(form: RegistrationForm | null | undefined, lines: Array<{
    ticketTypeId: string;
    quantity: number;
}>, input?: RegistrationInput, submittedBy?: string) {
    try {
        return prepare(form, lines, input, submittedBy);
    }
    catch (error) {
        throw new HttpError(400, (error as Error).message);
    }
}
