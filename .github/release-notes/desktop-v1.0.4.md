Faster Bluetooth receipts and cash drawer on Windows:

- **The printer stays connected while the store is open.** 1.0.3 closed the Bluetooth link 30 seconds after a print, so almost every sale, cash in or cash out waited 3 to 10 seconds to connect again. It now stays open for 15 minutes after the last print.
- **The POS connects the printer ahead of time.** When Checkout, Cash In or Cash Out opens, the printer is connected in the background, so the drawer and receipt go out at once.
- **No more port search before each print.** The app remembers which COM port reached the printer and only looks again if a print there fails.

Install over 1.0.3; settings and the paired printer are kept.
