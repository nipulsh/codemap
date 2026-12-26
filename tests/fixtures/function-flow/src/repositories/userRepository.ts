export async function findUserByEmail(email: string) {
  return runQuery(email);
}

function runQuery(sql: string) {
  return { id: sql, hash: sql };
}
