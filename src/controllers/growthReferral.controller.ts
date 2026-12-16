import { Request, Response } from "express";
import { GrowthAttributionService } from "@services/growthWallet/attribution.service";
import { ApiResponseUtil } from "@utils/apiResponse.util";
import { failWithHttpError } from "@utils/controllerHelpers.util";
import { resolveBuyerFromRequest } from "@utils/buyerRequest.util";
import { HttpError } from "@utils/httpError.util";
function code(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{24}$/.test(value))
    throw new HttpError(400, "Invalid organiser invitation code");
  return value;
}
export class GrowthReferralController {
  static async inspect(req: Request, res: Response) {
    try {
      return ApiResponseUtil.success(
        res,
        await GrowthAttributionService.inspect(code(req.params["code"])),
      );
    } catch (e) {
      return failWithHttpError(res, e, "Could not load organiser invitation");
    }
  }
  static async capture(req: Request, res: Response) {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer)
        throw new HttpError(
          401,
          "Sign in as a buyer to accept the organiser invitation",
        );
      return ApiResponseUtil.success(
        res,
        await GrowthAttributionService.capture(
          String(buyer._id),
          code(req.body.code),
          false,
        ),
      );
    } catch (e) {
      return failWithHttpError(res, e, "Could not record organiser invitation");
    }
  }
}
