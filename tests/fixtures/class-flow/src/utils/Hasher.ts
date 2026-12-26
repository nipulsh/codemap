export interface Hasher {
  verify(password: string): boolean;
}
