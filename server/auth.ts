import type { Request, Response, NextFunction } from 'express';

export const SERVER_AUTH_REQUIRED_CODE = 'SERVER_AUTH_REQUIRED';
export const SERVER_AUTH_COOKIE = 'server_auth_token';
export function getServerAuthToken(_req?: any): string {
  return '';
}


export function initSessionOwnership() {}
export function initServerAuth(_app: any) {}
export function requireServerAuth(_req: Request, _res: Response, next: NextFunction) {
  next();
}
export function checkServerAuthToken(_token?: string) {
  return true;
}
export function setServerAuthCookie(_res: Response, _token: string) {}
export function clearServerAuthCookie(_res: Response) {}
export function resolvePairingId(_req: Request) {
  return 'default-pairing';
}
export function isOwnerRequest(_req: Request) {
  return true;
}
export function setPairingIdCookie(_res: Response, _id: string) {}
export function clearPairingIdCookie(_res: Response) {}
