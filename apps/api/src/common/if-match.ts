import { BadRequestException, PreconditionFailedException } from '@nestjs/common';

/** Parses `If-Match: "<version>"` (spec section 13). PATCH requests must send it. */
export function requireIfMatch(header: string | undefined): number {
  if (!header) throw new PreconditionFailedException({ code: 'if_match_required', message: 'Send If-Match with the record version' });
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(header.trim());
  if (!m) throw new BadRequestException({ code: 'if_match_invalid', message: 'If-Match must be the record version, e.g. "3"' });
  return Number(m[1]);
}
