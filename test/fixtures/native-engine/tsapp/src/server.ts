import { listOrders } from './orders';

const app: any = { get(path: string, handler: unknown) {} };

app.get('/orders', listOrders);

export function run() {
  return app;
}
