export function saveSession(userId: string, token: string) {
  writeRow(userId, token);
}

function writeRow(a: string, b: string) {
  return a + b;
}
