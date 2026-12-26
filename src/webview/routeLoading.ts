export function finishesRouteRequest(type: string, scope?: string): boolean {
  return type === 'routeTrace:data' || (type === 'error' && scope === 'route-trace');
}
