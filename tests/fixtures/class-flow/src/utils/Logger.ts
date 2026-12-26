export class Logger {
  info(message: string) {
    this.write(message);
  }

  private write(message: string) {
    return message;
  }
}
