declare const jwt: { sign(payload: string): string };

export function signToken(userId: string): string {
  return jwt.sign(userId);
}
