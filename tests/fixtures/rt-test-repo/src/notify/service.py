import smtplib


class NotificationService:
    def __init__(self, smtp_host: str):
        self.smtp_host = smtp_host

    def send_expiring(self, order_id: str) -> None:
        print(f"notifying about expiring order {order_id}")

    def send_cancelled(self, order_id: str) -> None:
        print(f"notifying about cancelled order {order_id}")


def notify_expired_orders(service: NotificationService, ids: list[str]) -> None:
    for order_id in ids:
        service.send_expiring(order_id)
