export class Logger {
  constructor(public name: string) {
    this.write('start');
  }

  write(message: string): string {
    return `${this.name}: ${message}`;
  }
}
