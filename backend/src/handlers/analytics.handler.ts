import { Request, Response, NextFunction } from 'express';
import * as analyticsService from '../services/analytics.service';

export async function portfolioHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const [metrics, healthOverview, phaseDistribution] = await Promise.all([
      analyticsService.getPortfolioMetrics(req.user!.organizationId),
      analyticsService.getHealthOverview(req.user!.organizationId),
      analyticsService.getPhaseDistribution(req.user!.organizationId),
    ]);
    res.json({ success: true, data: { metrics, healthDistribution: healthOverview, phaseDistribution } });
  } catch (err) { next(err); }
}

export async function projectAnalyticsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await analyticsService.getProjectAnalytics(req.params.id);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function teamHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await analyticsService.getTeamUtilization(req.user!.organizationId);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function velocityHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const weeks = parseInt(req.query.weeks as string) || 8;
    const data = await analyticsService.getVelocityData(req.user!.organizationId, weeks);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function blockerHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await analyticsService.getBlockerAging(req.user!.organizationId);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function taskDistributionHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await analyticsService.getTaskDistribution(req.user!.organizationId);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function pmDashboardHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await analyticsService.getPMDashboard(req.user!.organizationId);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function resourceAllocationHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await analyticsService.getResourceAllocation(req.user!.organizationId);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function portfolioGridHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await analyticsService.getProductHealthGrid(req.user!.organizationId);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function activeStreamHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await analyticsService.getActiveSprintStream(req.user!.organizationId);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function capacitySnapshotHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await analyticsService.getCapacitySnapshot(req.user!.organizationId);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function attentionHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await analyticsService.getAttentionItems(req.user!.organizationId);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}
