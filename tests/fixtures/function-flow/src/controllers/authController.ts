import { login } from '../services/authService';
import { logInfo } from '../utils/logger';

export async function authLoginUser(email: string, password: string) {
  logInfo('login attempt');
  return login(email, password);
}

export function countdown(n: number): number {
  return n <= 0 ? 0 : countdown(n - 1);
}
