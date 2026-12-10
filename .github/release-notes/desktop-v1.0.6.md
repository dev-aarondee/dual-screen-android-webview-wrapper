Finds the store server by itself and recovers a black cashier screen (Chill-Out, 9 Dec):

- **Black or stuck cashier screen:** if a store page doesn't finish loading within 25 seconds, or finishes with nothing on it, the app checks the store server and reloads the page from it. No more Save & reload by hand.
- **Store PC got a new address:** the app searches this computer's network for the store server, saves the new address and opens the same page there.
- **https:// store address:** switches to the plain http:// address on the same port, so a certificate the computer doesn't trust can't black out the screen.
- **Screen URLs → Find store server on this network:** fills in the store server's address. Click Save & reload.
- If no store server answers, the screen says to check that the store PC is on, and keeps retrying.
- Keeps the 1.0.5 zoom setting.

Install over 1.0.5; settings and the paired printer are kept.
