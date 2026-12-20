export class UserRepository {
  async findByEmail(email: string) {
    return this.query(email);
  }

  private query(sql: string) {
    return { id: sql };
  }
}
