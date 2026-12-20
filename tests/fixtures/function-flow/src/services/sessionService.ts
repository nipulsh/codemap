import { saveSession } from '../repositories/sessionRepository';
import { signToken } from '../utils/token';

export function createSession(userId: string) {
  const token = signToken(userId);
  saveSession(userId, token);
  return token;
}
