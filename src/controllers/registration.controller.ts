import { Request, Response } from 'express';
import Joi from 'joi';
import { RegistrationService } from '@services/registration.service';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { failWithHttpError, requireRouteParam } from '@utils/controllerHelpers.util';
import { resolvePlanParticipant } from '@utils/planParticipant.util';
import { emptyForm, type RegistrationForm } from '../registration/form';
export class RegistrationController {
    static organizer(action: 'get' | 'save' | 'records' | 'export') {
        return async (req: Request, res: Response) => {
            try {
                const user = (req as any).ticketsUser;
                if (!user?.vendorId)
                    return ApiResponseUtil.unauthorized(res, 'Authentication required');
                const id = requireRouteParam(req, 'eventId'), vendorId = String(user.vendorId), admin = user.isSuperAdmin === true;
                if (action === 'save') {
                    // Allow only the public form contract, never update arbitrary event properties.
                    const { error, value } = Joi.object({ attendeeNameFieldId: Joi.string().max(64).optional(), attendeePhoneFieldId: Joi.string().max(64).optional(), enabled: Joi.boolean().required(), version: Joi.number().integer().min(0).required(), title: Joi.string().max(200).required(), description: Joi.string().max(10000).allow('').required(), timing: Joi.string().valid('before_payment', 'after_purchase').required(), ticketTypeIds: Joi.array().items(Joi.string().hex().length(24)).max(100).required(), fields: Joi.array().max(50).items(Joi.object({ id: Joi.string().required(), type: Joi.string().required(), label: Joi.string().required(), required: Joi.boolean().required(), description: Joi.string().allow('').max(20000), options: Joi.array().items(Joi.string()).max(100), min: Joi.number(), max: Joi.number(), showWhen: Joi.object({ fieldId: Joi.string().required(), operator: Joi.string().valid('equals', 'less_than').required(), value: Joi.alternatives().try(Joi.string(), Joi.number(), Joi.boolean()).required() }) })).required() }).validate(req.body, { convert: false });
                    if (error)
                        return ApiResponseUtil.badRequest(res, error.message);
                    return ApiResponseUtil.success(res, await RegistrationService.save(id, vendorId, value as RegistrationForm, admin));
                }
                if (action === 'get')
                    return ApiResponseUtil.success(res, { form: (await RegistrationService.event(id, vendorId, admin)).registrationForm ?? emptyForm() });
                if (action === 'export')
                    return ApiResponseUtil.success(res, await RegistrationService.export(id, vendorId, admin));
                const { error, value } = Joi.object({ page: Joi.number().integer().min(1).max(100000).default(1) }).validate(req.query);
                if (error)
                    return ApiResponseUtil.badRequest(res, error.message);
                return ApiResponseUtil.success(res, await RegistrationService.records(id, vendorId, admin, value.page));
            }
            catch (error) {
                return failWithHttpError(res, error, 'Could not load or save event registration');
            }
        };
    }
    static buyer(action: 'get' | 'submit') {
        return async (req: Request, res: Response) => {
            try {
                const buyer = await resolvePlanParticipant(req);
                if (!buyer)
                    return ApiResponseUtil.unauthorized(res, 'Please sign in to complete registration');
                const id = requireRouteParam(req, 'ticketId');
                if (action === 'get')
                    return ApiResponseUtil.success(res, (await RegistrationService.ticket(id, buyer)).registration);
                const { error, value } = Joi.object({ version: Joi.number().integer().min(1).required(), answers: Joi.object().max(50).required() }).validate(req.body, { convert: false });
                if (error)
                    return ApiResponseUtil.badRequest(res, error.message);
                return ApiResponseUtil.success(res, await RegistrationService.submit(id, buyer, value.answers, value.version));
            }
            catch (error) {
                return failWithHttpError(res, error, 'Could not load or save your registration');
            }
        };
    }
}
