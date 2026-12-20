const cache = new Map<string, string>();
const config = { get: (k: string, d?: unknown) => d };
const app = { get: (k: string) => k };

export function lookups() {
  cache.get('/users');
  config.get('/path', () => 1);
  app.get('settings');
  const options = { post: (p: string, h: () => void) => h() };
  options.post('/not-a-route', () => 1);
}

export function fnWithParam(app: { get(k: string): string }) {
  return app.get('key');
}
