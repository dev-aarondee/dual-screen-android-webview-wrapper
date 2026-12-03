Bluetooth receipt printers on Windows:

- **The printer is remembered by its Bluetooth address, not by COM number.** When a printer is paired again, Windows often gives it a different COM port (for example COM4 instead of COM3). The app now finds the printer's current port itself, so it keeps printing.
- **Printers saved by 1.0.2 on a port Windows moved:** instead of "(UNKNOWN)", the POS says to tap Forget Printer, then Pair Printer.
- **The port is opened the way Windows POS software does it** (SerialPort), and a printer that was asleep gets one more try.
- **Faster Bluetooth printing:** the connection stays open between receipts and closes after 30 seconds without a print, so only the first one waits for the printer to connect.
- **Errors in plain words:** "didn't answer over Bluetooth", "being used by another program", or "isn't on this computer any more", instead of "(UNKNOWN)".

Install over 1.0.2; settings are kept. Pair the Bluetooth printer once more after installing.
