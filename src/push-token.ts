// Push token rules shared by the create API and the Uptime Kuma importer.
//
// Uptime Kuma issues alphanumeric tokens: 10 characters in 1.23.16 and 32 in
// 2.2.0. Canary generates 32 URL-safe characters. Accepting 10 to 32 letters,
// digits, `_` and `-` keeps every one of those and still leaves at least
// about 59 bits for a random token.

export const PUSH_TOKEN_MIN_LENGTH = 10;
export const PUSH_TOKEN_MAX_LENGTH = 32;

const PUSH_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isValidPushToken(value: string): boolean {
  return (
    value.length >= PUSH_TOKEN_MIN_LENGTH &&
    value.length <= PUSH_TOKEN_MAX_LENGTH &&
    PUSH_TOKEN_PATTERN.test(value)
  );
}
