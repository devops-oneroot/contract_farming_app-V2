import { useCallback, useState } from 'react';

type Check = string | null | undefined | false;

/**
 * Per-field error messages for a form, shown in red under each field.
 *
 *   const { errors, check, clear } = useFieldErrors<'name' | 'mobile'>();
 *   // on submit:
 *   if (!check({ name: nameError(name), mobile: mobileError(mobile) })) return;
 *   // under the field:
 *   <FieldError message={errors.name} />
 *   // in its onChange:
 *   clear('name');
 *
 * `check` replaces every message at once, so a field fixed since the last
 * submit loses its message, and returns true when nothing is wrong.
 */
export function useFieldErrors<K extends string>() {
  const [errors, setErrors] = useState<Partial<Record<K, string>>>({});

  const check = useCallback((checks: Partial<Record<K, Check>>) => {
    const next: Partial<Record<K, string>> = {};
    for (const key of Object.keys(checks) as K[]) {
      const msg = checks[key];
      if (typeof msg === 'string' && msg) next[key] = msg;
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  }, []);

  /** Drop one field's message - call from that field's onChange. */
  const clear = useCallback(
    (key: K) => setErrors((e) => (e[key] ? { ...e, [key]: undefined } : e)),
    []
  );

  /** Set one field's message directly, e.g. from a server reply about that field. */
  const set = useCallback((key: K, msg: string | null) => setErrors((e) => ({ ...e, [key]: msg ?? undefined })), []);

  return { errors, check, clear, set, setErrors };
}
