export type RouterKey = any;
export type RouterProvider = string;

export const NO_PROVIDER_KEYS_MESSAGE = 'No provider keys';
export const NO_PROVIDER_KEYS_CODE = 'NO_PROVIDER_KEYS';

export function addRouterKey(_key: string) {}
export function removeRouterKey(_key: string) {}
export function routerKeyStatus() {
  return [];
}
export function routerKeyCounts() {
  return { total: 0 };
}
export function isRouterKeyVisibleTo(_key: string, _user: string) {
  return true;
}
export function listRouterKeys() {
  return [];
}
export function getRouterApiKey(..._args: any[]): string {
  return '';
}
