import type { NextFunction, Response } from 'express';
import jwt from 'jsonwebtoken';
import { authenticateToken } from './auth.middleware';
import { User } from '@/models/user.model';
import { UserDevice } from '@/models/user-device.model';
import { AuthRequest, UserRole } from '@/types';
import { dispatchAudience, dispatchSigningKey } from '@/utils/vehicle-dispatch-token';

// Reject dispatcher credentials before routing, including routes without a role middleware.
export function restrictDispatchScope(req: AuthRequest, res: Response, next: NextFunction) {
  const token = req.get('authorization')?.split(' ')[1];
  if (token && !req.path.startsWith('/vehicle-portal-admin/') &&
      jwt.decode(token, { complete: true })?.header.kid === dispatchAudience) {
    res.sendStatus(403);
    return;
  }
  next();
}

export async function authenticateVehicleAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  const token = req.get('authorization')?.split(' ')[1];
  if (!token || jwt.decode(token, { complete: true })?.header.kid !== dispatchAudience) {
    return authenticateToken(req, res, next);
  }
  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error('Missing signing key');
    const claims = jwt.verify(token, dispatchSigningKey(secret), {
      algorithms: ['HS256'],
      audience: dispatchAudience,
    });
    if (typeof claims === 'string' || claims.role !== UserRole.VEHICLE_DISPATCH ||
        typeof claims.deviceId !== 'string' || claims.deviceId !== req.get('x-device-id')) {
      res.sendStatus(403);
      return;
    }
    const [account, device] = await Promise.all([
      User.exists({ _id: claims.userId, role: UserRole.VEHICLE_DISPATCH }),
      UserDevice.exists({ userId: claims.userId, deviceId: claims.deviceId, forceLogout: false }),
    ]);
    if (!account || !device) {
      res.sendStatus(403);
      return;
    }
    req.user = { userId: claims.userId, username: claims.username, role: UserRole.VEHICLE_DISPATCH };
  } catch {
    res.sendStatus(401);
    return;
  }
  next();
}
