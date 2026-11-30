# inviettelpost

Trang web tối giản để quét mã QR, chỉnh sửa nội dung đã đọc và in mã QR ra giấy A6.

## Chức năng
1. **Quét QR** bằng camera sau của điện thoại.
2. **Chỉnh sửa nội dung** trong ô văn bản sau khi quét.
3. **In** một mã QR khổ A6 (105 × 148 mm), 203 DPI, qua Windows Print Agent hiện có.

## Yêu cầu vận hành
- Cloudflare Worker phải có các secrets hiện hữu: `PRINT_AGENT_TOKEN` và `PRINT_WEB_PIN`.
- Windows Print Agent cần chạy phiên bản từ nhánh này (Agent 2.3.0 trở lên).
- Driver máy in Windows phải có khổ giấy A6 (105 × 148 mm).
- Điện thoại truy cập trang bằng HTTPS và cho phép quyền camera.
- Máy tính cửa hàng phải bật và Print Agent phải kết nối Internet.

Mở `/qr-studio.html` trên điện thoại. Lần in đầu tiên trong mỗi tab sẽ yêu cầu PIN; PIN chỉ được giữ trong `sessionStorage` của tab đó.

## Giới hạn xác nhận
Phản hồi thành công có nghĩa Windows Print Spooler đã nhận lệnh in. Print Agent không thể xác nhận giấy đã thực sự ra khỏi máy in. Hệ thống không tự động gửi lại lệnh khi timeout để tránh in trùng.
