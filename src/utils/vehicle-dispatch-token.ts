import { createHmac } from 'node:crypto';

export const dispatchAudience = 'vehicle-portal-admin';

export function dispatchSigningKey(secret: string): Buffer {
  return createHmac('sha256', secret).update('gpe:vehicle-dispatch:v1').digest();
}
