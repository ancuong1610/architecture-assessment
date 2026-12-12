import { repo } from './repo';

export function listOrders() {
  return repo.findAll();
}
