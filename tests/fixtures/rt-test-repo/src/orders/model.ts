export interface Order {
  id: string;
  state: string;
  expiresAt: Date | null;
}

export class OrderRepository {
  private static orders: Order[] = [];

  static findById(id: string): Order | undefined {
    return OrderRepository.orders.find((o) => o.id === id);
  }

  static find(filter: { state: string }): Order[] {
    return OrderRepository.orders.filter((o) => o.state === filter.state);
  }

  static save(order: Order): void {
    OrderRepository.orders.push(order);
  }
}
