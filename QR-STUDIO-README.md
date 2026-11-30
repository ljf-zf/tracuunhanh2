# QR Studio A6

QR Studio is served at `/qr-studio.html`. It scans QR from camera or image, lets the user edit exact text, generates a high-resolution A6 raster (839x1183 px at 203 DPI), and sends it to the existing Windows Print Agent through the Cloudflare PrintBroker.

## Requirements
- Cloudflare Worker secrets: existing `PRINT_AGENT_TOKEN` and `PRINT_WEB_PIN`.
- Windows Print Agent updated with QR message support.
- Windows printer driver configured with A6 stock (105x148 mm); the agent selects the A6 form by name or dimensions.
- Phone and Windows PC need Internet access; PC and Agent only need to be on during store work.

Open `/qr-studio.html` on the phone. Print PIN is requested on first print per tab and held only in sessionStorage.

The Agent reports that Windows Print Spooler accepted the job; it cannot verify that paper physically exited the printer.
