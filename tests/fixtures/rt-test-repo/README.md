# Order service

Sample order management service used as the Repotrace test fixture.

Orders are stored in memory by `OrderRepository`. `OrderService.cancelOrder`
cancels an order and notifies the customer through the notification service
in `src/notify/service.py`, which sends expiring and cancelled notifications
over SMTP.

See `docs/FLOWS.md` for the expiry and cancellation flows.
