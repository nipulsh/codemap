import { AuthService } from '../services/AuthService';
import { authService } from '../services/authInstance';
import { Logger } from '../utils/Logger';

export class AuthController {
  constructor(private readonly auth: AuthService, private logger: Logger) {}

  async loginUser(email: string, password: string) {
    this.logger.info('login');
    this.validate(email);
    return this.auth.login(email, password);
  }

  validate(email: string) {
    return email.includes('@');
  }

  viaSingleton(email: string) {
    return authService.login(email, 'x');
  }

  static create() {
    return new AuthController(new AuthService(), new Logger());
  }

  handler = (email: string) => this.loginUser(email, 'x');

  callsMissing() {
    return this.notThere();
  }
}

export function route(email: string) {
  const controller: AuthController = AuthController.create();
  return controller.loginUser(email, 'pw');
}
