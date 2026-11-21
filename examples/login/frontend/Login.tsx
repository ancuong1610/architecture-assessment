import { login } from '../backend/auth';

export async function submitLogin(email: string, password: string) {
  return login(email.trim(), password);
}
