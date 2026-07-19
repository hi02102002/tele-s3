export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const priority: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

export class Logger {
  constructor(private readonly level: LogLevel = 'info') {}

  debug(message: string, fields: Record<string, unknown> = {}): void {
    this.write('debug', message, fields)
  }

  info(message: string, fields: Record<string, unknown> = {}): void {
    this.write('info', message, fields)
  }

  warn(message: string, fields: Record<string, unknown> = {}): void {
    this.write('warn', message, fields)
  }

  error(message: string, fields: Record<string, unknown> = {}): void {
    this.write('error', message, fields)
  }

  private write(level: LogLevel, message: string, fields: Record<string, unknown>): void {
    if (priority[level] < priority[this.level]) {
      return
    }

    const entry = JSON.stringify({
      time: new Date().toISOString(),
      level,
      message,
      ...fields,
    })

    if (level === 'error') {
      console.error(entry)
    } else if (level === 'warn') {
      console.warn(entry)
    } else {
      console.log(entry)
    }
  }
}
