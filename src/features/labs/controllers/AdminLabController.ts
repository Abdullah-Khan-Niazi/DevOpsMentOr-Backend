import type { Request, Response } from 'express';
import { sendSuccess } from '../../../shared/utils';
import { HTTP_STATUS } from '../../../shared/constants';
import { adminLabService, type AdminActor } from '../services/AdminLabService';

function actorFrom(req: Request): AdminActor {
  return {
    userId: Number(req.user?.sub),
    ipAddress: req.ip ?? null,
    userAgent: req.headers['user-agent'] ?? null,
  };
}

/** `?confirm=1` was sent (parsed by `confirmQuerySchema`). */
function confirmed(req: Request): boolean {
  return req.query.confirm === (true as unknown as string);
}

/** F6 §08 admin surface (LAB-16..LAB-22), gated at the router layer. */
export class AdminLabController {
  /** List all labs for admin console */
  async listLabs(_req: Request, res: Response): Promise<Response> {
    const labs = await adminLabService.listLabsAdmin();
    return sendSuccess(res, { labs }, 'Labs retrieved successfully.');
  }

  /** Live editor validation; invalid input is reported in the body, never as 422. */
  async validateSpec(req: Request, res: Response): Promise<Response> {
    const result = adminLabService.validateSpec(req.body.spec);
    return sendSuccess(res, result, 'Spec validated.');
  }

  async getLab(req: Request, res: Response): Promise<Response> {
    const lab = await adminLabService.getLab(Number(req.params.labId));
    return sendSuccess(res, { lab }, 'Lab retrieved successfully.');
  }

  async saveSpec(req: Request, res: Response): Promise<Response> {
    const result = await adminLabService.saveSpec(
      actorFrom(req),
      Number(req.params.labId),
      req.body.spec,
      confirmed(req),
    );
    return sendSuccess(res, result, 'Lab spec saved successfully.');
  }

  async deleteLab(req: Request, res: Response): Promise<Response> {
    const result = await adminLabService.deleteLab(actorFrom(req), Number(req.params.labId));
    return sendSuccess(res, result, 'Lab deleted successfully.');
  }

  /** `POST /admin/labs/:labId/test-run` */
  async testRun(req: Request, res: Response): Promise<Response> {
    const result = await adminLabService.testRun(actorFrom(req), Number(req.params.labId), req.body);
    return sendSuccess(res, result, 'Step tested.');
  }

  async duplicateLab(req: Request, res: Response): Promise<Response> {
    const lab = await adminLabService.duplicateLab(actorFrom(req), Number(req.params.labId));
    return sendSuccess(res, { lab }, 'Lab duplicated successfully.', HTTP_STATUS.CREATED);
  }

  async exportLab(req: Request, res: Response): Promise<Response> {
    const result = await adminLabService.exportLab(Number(req.params.labId));
    return sendSuccess(res, result, 'Lab exported successfully.');
  }

  /** List all tracks for admin console */
  async listTracks(_req: Request, res: Response): Promise<Response> {
    const tracks = await adminLabService.listTracksAdmin();
    return sendSuccess(res, { tracks }, 'Tracks retrieved successfully.');
  }

  async getTrack(req: Request, res: Response): Promise<Response> {
    const track = await adminLabService.getTrack(Number(req.params.trackId));
    return sendSuccess(res, { track }, 'Track retrieved successfully.');
  }

  async attachTrackContent(req: Request, res: Response): Promise<Response> {
    const track = await adminLabService.attachTrackContent(
      actorFrom(req),
      Number(req.params.trackId),
      req.body,
    );
    return sendSuccess(res, { track }, 'Course added to the track.', HTTP_STATUS.CREATED);
  }

  async updateTrackContent(req: Request, res: Response): Promise<Response> {
    const track = await adminLabService.updateTrackContent(
      actorFrom(req),
      Number(req.params.trackId),
      Number(req.params.courseId),
      req.body,
    );
    return sendSuccess(res, { track }, 'Track content updated.');
  }

  async detachTrackContent(req: Request, res: Response): Promise<Response> {
    const track = await adminLabService.detachTrackContent(
      actorFrom(req),
      Number(req.params.trackId),
      Number(req.params.courseId),
    );
    return sendSuccess(res, { track }, 'Course removed from the track.');
  }

  async reorderTrackContent(req: Request, res: Response): Promise<Response> {
    const track = await adminLabService.reorderTrackContent(
      actorFrom(req),
      Number(req.params.trackId),
      req.body.courseIds,
    );
    return sendSuccess(res, { track }, 'Track content reordered.');
  }

  /** LAB-16 */
  async createLab(req: Request, res: Response): Promise<Response> {
    const lab = await adminLabService.createLab(actorFrom(req), req.body);
    return sendSuccess(res, { lab }, 'Lab created successfully.', HTTP_STATUS.CREATED);
  }

  /** LAB-17 */
  async updateLab(req: Request, res: Response): Promise<Response> {
    const result = await adminLabService.updateLab(
      actorFrom(req),
      Number(req.params.labId),
      req.body,
      confirmed(req),
    );
    return sendSuccess(res, result, 'Lab updated successfully.');
  }

  /** LAB-18 */
  async publishLab(req: Request, res: Response): Promise<Response> {
    const result = await adminLabService.publishLab(
      actorFrom(req),
      Number(req.params.labId),
      req.body.isActive,
    );
    return sendSuccess(res, result, result.isActive ? 'Lab published.' : 'Lab unpublished.');
  }

  /** LAB-19 */
  async createTrack(req: Request, res: Response): Promise<Response> {
    const track = await adminLabService.createTrack(actorFrom(req), req.body);
    return sendSuccess(res, { track }, 'Track created successfully.', HTTP_STATUS.CREATED);
  }

  /** LAB-20 */
  async updateTrack(req: Request, res: Response): Promise<Response> {
    const track = await adminLabService.updateTrack(
      actorFrom(req),
      Number(req.params.trackId),
      req.body,
    );
    return sendSuccess(res, { track }, 'Track updated successfully.');
  }

  /** LAB-21 */
  async listInstances(req: Request, res: Response): Promise<Response> {
    const result = await adminLabService.listInstancesAdmin(
      Number(req.query.page ?? 1),
      Number(req.query.pageSize ?? 20),
      { status: req.query.status as never, search: req.query.search as string | undefined },
    );
    return sendSuccess(res, result, 'Lab instances retrieved successfully.');
  }

  /** LAB-22 */
  async terminateInstance(req: Request, res: Response): Promise<Response> {
    const result = await adminLabService.terminateInstanceAdmin(
      actorFrom(req),
      Number(req.params.instanceId),
      req.body.reason,
    );
    return sendSuccess(res, result, 'Lab instance terminated successfully.');
  }
}

export const adminLabController = new AdminLabController();