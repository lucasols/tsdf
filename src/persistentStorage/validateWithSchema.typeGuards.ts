import type { PersistentStorageSchema } from './types';
import { parseWithSchema } from './validateWithSchema';

export function isValidForSchema<T>(
  schema: PersistentStorageSchema<T>,
  data: unknown,
): data is T {
  return parseWithSchema(schema, data).ok;
}

// The schema each stored value was validated with, by the value the
// validation returned, see `validateOnceWithSchema`
const schemaByValidatedValue = new WeakMap<object, unknown>();

/** Records that `value` is what validating with `schema` returned */
export function rememberValidatedValue<T>(
  value: T,
  schema: PersistentStorageSchema<T>,
): void {
  if (typeof value === 'object' && value !== null) {
    schemaByValidatedValue.set(value, schema);
  }
}

/** Whether `value` is what validating with `schema` returned */
export function wasValidatedWith<T>(
  value: unknown,
  schema: PersistentStorageSchema<T>,
): value is T {
  return (
    typeof value === 'object' &&
    value !== null &&
    schemaByValidatedValue.get(value) === schema
  );
}
