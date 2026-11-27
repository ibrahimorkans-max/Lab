import { Tx } from '../db/db.service';

export interface PatientLike {
  given_name: string;
  family_name?: string | null;
  birth_date?: string | null;
  phone?: string | null;
  identifiers?: { type: string; value: string }[];
}

export interface DuplicateCandidate {
  id: string;
  mrn: string;
  given_name: string;
  family_name: string | null;
  birth_date: string | null;
  phone: string | null;
  reason: 'same_identifier' | 'same_phone_name_dob';
}

/** Name similarity (pg_trgm) at or above which a same-phone, same-DOB record counts as a likely duplicate. */
export const NAME_SIMILARITY = 0.5;

/**
 * Likely duplicates (PAT-004): the same identifier, or the same phone with a
 * similar name and the same date of birth. Used before saving (a warning the
 * receptionist can override) and in the cloud after sync (a review case, PAT-005).
 */
export async function findDuplicates(tx: Tx, p: PatientLike, excludeId?: string): Promise<DuplicateCandidate[]> {
  const fullName = `${p.given_name} ${p.family_name ?? ''}`.trim().toLowerCase();
  const { rows } = await tx.query(
    `select id, mrn, given_name, family_name, to_char(birth_date, 'YYYY-MM-DD') as birth_date, phone,
            case when $2::jsonb <> '[]'::jsonb and exists (
                   select 1 from jsonb_array_elements($2::jsonb) want
                    where p.identifiers @> jsonb_build_array(jsonb_build_object('type', want->>'type', 'value', want->>'value')))
                 then 'same_identifier' else 'same_phone_name_dob' end as reason
       from patient p
      where merged_into is null and ($1::uuid is null or id <> $1)
        and (
          ($2::jsonb <> '[]'::jsonb and exists (
             select 1 from jsonb_array_elements($2::jsonb) want
              where p.identifiers @> jsonb_build_array(jsonb_build_object('type', want->>'type', 'value', want->>'value'))))
          or ($3::text is not null and p.phone = $3 and p.birth_date = $4::date
              and similarity(lower(p.given_name || ' ' || coalesce(p.family_name, '')), $5) >= $6)
        )
      limit 10`,
    [excludeId ?? null, JSON.stringify(p.identifiers ?? []), p.phone || null, p.birth_date || null, fullName, NAME_SIMILARITY],
  );
  return rows;
}
