export function verifyPassword(password: string, hash: string): boolean {
  return hashString(password) === hash;
}

function hashString(value: string): string {
  return digest(value);
}

function digest(value: string): string {
  return encode(value);
}

function encode(value: string): string {
  return value;
}
