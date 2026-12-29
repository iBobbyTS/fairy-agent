export function isJsonContentType(value: string | null | undefined) {
  return value?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}
