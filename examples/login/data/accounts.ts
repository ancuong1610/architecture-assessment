// Synthetic sample data for the map demo.
const demoAccount = { email: 'demo@example.test', password: 'sample' };

export function findAccount(email: string) {
  return demoAccount.email === email ? demoAccount : undefined;
}
