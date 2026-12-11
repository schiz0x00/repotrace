/* eslint-disable @typescript-eslint/ban-ts-comment -- fixture mirrors parser.test.ts; its intentional type errors must not fail typecheck */
// @ts-nocheck -- fixture code mirrors parser.test.ts and is not typechecked as app code
import { Order } from './model';
import { notify } from '../notify/service';

export class OrderService {
  cancelOrder(id: string): boolean {
    const order = Order.findById(id);
    if (order.isExpired()) {
      notify.sendExpiring(id);
    }
    order.state = 'cancelled';
    return true;
  }

  listPending(): string[] {
    return Order.find({ state: 'pending' }).map((o) => o.id);
  }
}
