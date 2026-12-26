import { UserRepository } from '../repositories/UserRepository';
import type { Hasher } from '../utils/Hasher';
import MailService from './MailService';

export class AuthService {
  private repo = new UserRepository();
  private hasher!: Hasher;

  async login(email: string, password: string) {
    const user = await this.repo.findByEmail(email);
    this.hasher.verify(password);
    return this.issueToken(user.id);
  }

  private issueToken(id: string) {
    const mailer = new MailService();
    mailer.send(id);
    return `t-${id}`;
  }
}
