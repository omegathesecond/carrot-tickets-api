import { Request, Response } from 'express';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { resolveActorFromRequest } from '@utils/socialActor.util';
import { whatsHotRanking, Ranking } from '@services/whatsHotRankings.service';

export async function getWhatsHotRanking(req: Request, res: Response): Promise<any> {
  const kind = String(req.params.kind);
  if (!['posts', 'views', 'followers', 'organizers'].includes(kind)) return ApiResponseUtil.validationError(res, 'Invalid ranking');
  try {
    const actor = await resolveActorFromRequest(req);
    return ApiResponseUtil.success(res, await whatsHotRanking(kind as Ranking, actor));
  } catch (error) {
    console.error('Whats Hot rankings error:', error);
    return ApiResponseUtil.error(res, 'Failed to load rankings');
  }
}
