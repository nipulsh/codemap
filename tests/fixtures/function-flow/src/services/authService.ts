import { findUserByEmail } from '../repositories/userRepository';
import { verifyPassword } from '../utils/hash';
import { createSession } from './sessionService';

export async function login(email: string, password: string) {
  const user = await findUserByEmail(email);
  verifyPassword(password, user.hash);
  return createSession(user.id);
}
