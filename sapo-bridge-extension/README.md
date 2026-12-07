# Sapo Print Bridge Extension

## Cài trên Edge
1. Mở `edge://extensions`.
2. Bật **Developer mode**.
3. Chọn **Load unpacked** và chọn nguyên thư mục `sapo-bridge-extension`.
4. Bấm biểu tượng extension, nhập Worker URL, Secret `SAPO_BRIDGE_TOKEN` và `SAPO_SYNC_SECRET` tương ứng với hai Secret trên Cloudflare.
5. Cấp quyền kết nối Worker.
6. Tải lại tab Sapo. Bridge sẽ tự bắt token mới và đồng bộ lên KV; thao tác này giúp giảm lỗi tra cứu 503 do token cũ/hết hạn.
6. Tải lại tab `market-place.sapoapps.vn` đang đăng nhập Sapo.

Extension chỉ theo dõi response notification Socket.IO polling của Sapo và chỉ chuyển sự kiện `PRINT_ORDER` có `status=SUCCESS`, kèm URL PDF thuộc `https://social.dktcdn.net/shopee/.../prints_orders/*.pdf`. Có thể tự đồng bộ Authorization/X-Market-Token và tham số danh sách đơn lên Worker khi bạn nhập đúng `SAPO_SYNC_SECRET` trong popup. Token không được lưu vào kho extension; extension chỉ gửi thẳng tới endpoint đồng bộ HTTPS của Worker. Cookie và mật khẩu Sapo không được đọc hoặc gửi đi.

## Cách hoạt động
Khi người dùng thao tác In vận đơn trên Sapo, extension nhận event chứa `order_id`, `sapo_order_code` và `data_to_print`, sau đó gửi metadata tới Worker bằng `SAPO_BRIDGE_TOKEN`. Worker lưu ánh xạ ngắn hạn trong Durable Object. Từ web tra cứu, nút **In vận đơn Sapo** yêu cầu Worker lấy PDF gốc và chuyển cho Windows Print Agent.
