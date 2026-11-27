import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Response } from 'express';

/** Renders every error as RFC 9457 problem+json with a stable `code` (spec section 13). */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly log = new Logger('Error');

  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const problem = toProblem(err);
    // Deliberate 5xx answers (e.g. 507 storage_full) are not crashes; only unexpected errors get a stack trace.
    if (problem.status >= 500 && !(err instanceof HttpException)) this.log.error(err instanceof Error ? err.stack : String(err));
    // A permission or row-level-security refusal from PostgreSQL is a bug or an attack: answer 404, but log it.
    if ((err as { code?: string })?.code === '42501') this.log.error(`Database refused access: ${(err as Error).message}`);
    res.status(problem.status).type('application/problem+json').json(problem);
  }
}

interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  errors?: unknown[];
}

function toProblem(err: unknown): Problem {
  if (err instanceof HttpException) {
    const status = err.getStatus();
    const body = err.getResponse() as string | Record<string, unknown>;
    const obj = typeof body === 'string' ? { message: body } : body;
    const { message, code: _code, statusCode: _s, error: _e, ...extra } = obj;
    return {
      ...extra,
      type: 'about:blank',
      title: HttpStatus[status]?.replace(/_/g, ' ').toLowerCase() ?? 'error',
      status,
      code: (obj.code as string) ?? defaultCode(status),
      detail: Array.isArray(message) ? 'Request validation failed' : (message as string | undefined),
      ...(Array.isArray(message) ? { errors: message } : {}),
    };
  }
  const pgCode = (err as { code?: string })?.code;
  if (pgCode === '23505') return { type: 'about:blank', title: 'conflict', status: 409, code: 'already_exists', detail: 'A record with this unique value already exists' };
  if (pgCode === '23503') return { type: 'about:blank', title: 'unprocessable entity', status: 422, code: 'invalid_reference', detail: 'A referenced record does not exist' };
  if (pgCode === '42501') return { type: 'about:blank', title: 'not found', status: 404, code: 'not_found' };
  return { type: 'about:blank', title: 'internal server error', status: 500, code: 'internal_error' };
}

function defaultCode(status: number) {
  return ({ 400: 'bad_request', 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 423: 'locked', 429: 'rate_limited' } as Record<number, string>)[status] ?? 'error';
}
