# Hướng dẫn cài Sapo Direct Print Agent 2.3.2

Agent nhận lệnh in qua Cloudflare Print Broker, in bill Sapo, vận đơn PDF gốc và QR 75 × 100 mm. Cần Node.js 22 trở lên. Agent không giữ hàng đợi in khi máy tính mất kết nối.

## 1. Cấu hình Cloudflare

Giữ nguyên các Secret hiện có:
- `PRINT_AGENT_TOKEN`: token riêng cho Print Agent.
- `SAPO_BRIDGE_TOKEN`: token riêng cho Sapo Print Bridge.
- `SAPO_SYNC_SECRET`: secret đồng bộ phiên Sapo.

QR print endpoint không còn yêu cầu `PRINT_WEB_PIN`. Không đưa Secret lên GitHub hoặc gửi qua chat.

## 2. Cài trên Windows

1. Cài Node.js 22 trở lên (máy đang có Node.js 26.13.1 là đạt yêu cầu).
2. Giải nén gói Agent và giữ nguyên thư mục `print-agent`.
3. Chạy `setup.ps1` bằng PowerShell. Nhập Worker URL, `PRINT_AGENT_TOKEN`, tên máy in.
4. Setup sẽ ghi `config.json` tại đúng thư mục Agent và tự cài đủ `ws`, `@napi-rs/canvas`, `pdfjs-dist`.
5. Chạy `run-agent.bat`. Nếu thiếu thư viện, batch tự cài bổ sung trước khi khởi chạy.
6. Dùng `start-agent-hidden.vbs` nếu muốn chạy ẩn.

Nếu Agent chạy lỗi, xem `agent.log` và `agent-setup.log` trong cùng thư mục.

## 3. In vận đơn Sapo gốc

- Trên Edge của máy cửa hàng, mở Sapo đã đăng nhập và giữ Sapo Print Bridge đang kết nối.
- Khi tra cứu, Agent tự chuẩn bị trước PDF của tối đa hai đơn đầu tiên đang hiển thị/gần vùng xem. Khi bấm `In bill`, hệ thống dùng PDF đã chuẩn bị nếu còn cache.
- PDF được truyền từ Worker tới Agent bằng WebSocket nhị phân, không còn Base64 trung gian.
- Agent vẫn kiểm tra chữ ký PDF, kích thước file, render nội dung nhãn và căn vừa khổ 75 × 100 mm trước khi gửi Windows Print Spooler.

## 4. In QR

- Khổ nhãn: 75 × 100 mm.
- QR: 35 mm, mã đơn nằm phía dưới.
- Đảm bảo driver Xprinter có khổ media 75 × 100 mm và Agent đang kết nối.

## 5. Tự khởi động

Dùng Windows Startup hoặc Task Scheduler để gọi `start-agent-hidden.vbs`. Chỉ giữ một cơ chế tự khởi chạy duy nhất để tránh tạo nhiều kết nối Agent trùng nhau.
