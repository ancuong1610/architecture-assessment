import { login } from './auth';

// A reviewer can inspect this example assertion. The map does not execute it.
export function checkUnknownAccount() {
  if (login('unknown@example.test', 'sample').signedIn) {
    throw new Error('Unknown accounts must be rejected');
  }
}
