import { findAccount } from '../data/accounts';

export function login(email: string, password: string) {
  const account = findAccount(email);
  return account?.password === password ? { signedIn: true } : { signedIn: false };
}
